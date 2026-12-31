import type { PoolClient } from "pg";
import type { ProductData } from "../contracts/product";
import { requiredMigrations, rowCoverage } from "../repositories/rowCoverage";
import { defaultData } from "../services/productDefaults";
import { checkDeliveryOnBoot } from "../repositories/courseDeliveryBoot";
import { appendStudentAccessAudit, hasStudentAccess, unimportedStudentAudit } from "../repositories/studentAccessRows";
import type { query } from "../services/persistence/db";
import { writeFile } from "node:fs/promises";
import { applyDataMigrations, applyOrmMigrationsWithPlan, assertCloudDataConfirm, shouldPersistDataMigrationsOnBoot } from "../services/dataMigrations";
import { exportCatalogueSlice } from "../services/catalogueMigrations";
import { persistDataMigrations, readProductAggregate } from "../services/productStore";
import { dataS3Prefix, persistenceEnabled } from "../services/persistence/config";
import { ensureSchema, getPool, schemaIsCurrent } from "../services/persistence/db";
import { s3Put } from "../services/persistence/s3";
import { ormFromProductData, PRODUCT_TABLES } from "../services/migrationOrm";
import { assertVerificationOrder, ensureOrmRuntime, executeOrmPlan, hydrateOrmFromSql, persistProductSnapshot, publishProductRows, serializeProductBase } from "../services/ormRuntime";

function wants(flag: string) {
  return process.argv.includes(flag);
}

// Only DEV/SIT boot, under the same exclusive product barrier and file lock.
// An old writer, a missing migration, an overriding document or unfinished
// import leaves the complete hydration and recovery path responsible.
async function currentBoot(db: PoolClient) {
  // 042/044 treat committed account edits and session tombstones as live
  // authority. Never clear them or republish a stale base on a no-op boot.
  const { rows: [current] } = await db.query<Pick<ProductData, "notificationTemplates">>(`
    SELECT ARRAY(SELECT payload FROM orm_rows WHERE table_name='notificationTemplates') AS "notificationTemplates"
    FROM product_row_state WHERE ${rowCoverage([...PRODUCT_TABLES, "adminCatalogueSnapshot", "featureAccess", "ormExtras"])}
      AND notice_rows AND registration_rows AND reset_rows AND conversation_rows
      AND auth_ready AND auth_reset_ready AND provider_identities_ready`, [requiredMigrations]);
  if (!current) return;

  // Even with every migration recorded, a new template or missing email
  // defaults can still require a write. Use the real planner on the only
  // collection it examines after the ledger is complete.
  const projection = { ...defaultData(), dataMigrations: requiredMigrations, ...current };
  const { report, plan } = await applyOrmMigrationsWithPlan(
    ormFromProductData(projection), undefined, { store: "sql", dryRun: true }, projection);
  if (plan.productTouched || plan.sql.length || plan.objects.length) return;

  // Historical arrays own their prefix; row-only additions follow in position
  // and byte order. A changed position alone does not invalidate 034. Compare
  // each prefix once in PostgreSQL without moving learner data to the process.
  const order = await db.query(`WITH base AS MATERIALIZED (
    SELECT ARRAY(SELECT item->>'id' FROM json_array_elements(doc.entitlements) item) AS grants,
      ARRAY(SELECT item->>'id' FROM json_array_elements(doc."studyRecords") item) AS records
    FROM app_files f CROSS JOIN LATERAL json_to_record(f.content::json) AS doc(
      version json, users json, courses json, sessions json, plans json, entitlements json, "studyRecords" json,
      "ormExtras" json, "featureAccess" json, "studentAdminEvents" json)
    WHERE f.path='learning_guide/product.json' AND doc.version::text='1'
      AND json_typeof(doc.users)='array' AND json_typeof(doc.courses)='array'
      AND json_typeof(doc.sessions)='array' AND json_typeof(doc.plans)='array'
      AND json_typeof(doc.entitlements)='array' AND json_typeof(doc."studyRecords")='array'
      AND doc."ormExtras"#>'{tables,notificationTemplates}' IS NULL
      AND NOT EXISTS (SELECT FROM student_access_state WHERE doc."featureAccess" IS NOT NULL
        OR doc."studentAdminEvents" IS NOT NULL OR EXISTS (SELECT FROM orm_rows WHERE table_name='studentAdminEvents'))
  ) SELECT CASE WHEN NOT EXISTS (SELECT FROM orm_rows WHERE table_name='entitlements' AND study_position IS NULL)
      AND grants=ARRAY(SELECT id FROM orm_rows WHERE table_name='entitlements'
        ORDER BY study_position NULLS LAST, id COLLATE "C" LIMIT cardinality(base.grants))
    THEN checkpoint_study_order(records) END AS history FROM base`);
  const history = order.rows[0]?.history;
  if (history) return { ...report, storage: "postgresql", persisted: history.appended > 0, productTouched: false,
    current: true, history };
}

async function applyCloud(persist: boolean, initialize: boolean) {
  const pool = getPool();
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await db.query("SELECT pg_advisory_xact_lock(719301, 1)");
    await ensureOrmRuntime(db);
    const result = await db.query("SELECT storage FROM app_files WHERE path = $1 FOR UPDATE", ["learning_guide/product.json"]);
    const row = result.rows[0];
    if (row ? row.storage !== "db" : !initialize) {
      throw new Error("Expected an existing database catalogue; no data was changed.");
    }
    if (persist) await assertVerificationOrder(db);
    if (initialize && row) {
      const current = await currentBoot(db);
      if (current) {
        await db.query("COMMIT");
        return current;
      }
    }
    // The normal first-write reader rejects orphaned product and auth rows.
    const data = row ? JSON.parse((await db.query(
      "SELECT content FROM app_files WHERE path=$1", ["learning_guide/product.json"])).rows[0].content)
      : await readProductAggregate({ read: (text, values) => db.query(text, values) });
    if (!data || !Array.isArray(data.courses) || !Array.isArray(data.users)) throw new Error("Unexpected product aggregate.");
    await hydrateOrmFromSql(data, db);
    const { report, plan } = await applyOrmMigrationsWithPlan(
      ormFromProductData(data),
      undefined,
      { store: "sql", dryRun: !persist },
      data,
      { s3Prefix: dataS3Prefix() },
    );
    if (!persist) {
      await db.query("ROLLBACK");
      return { ...report, storage: "postgresql", persisted: false, productTouched: plan.productTouched };
    }
    await executeOrmPlan(plan, db, s3Put);
    // Boot can run before 064. After activation do not publish a second
    // writable copy of access grants or old audit events.
    const read: typeof query = (sql, args) => db.query(sql, args);
    const { rows: [schema] } = await db.query("SELECT to_regclass('student_access_state') IS NOT NULL AS available");
    if (schema?.available && await hasStudentAccess(read)) {
      await appendStudentAccessAudit(read, await unimportedStudentAudit(read, data.studentAdminEvents ?? []));
      delete data.featureAccess;
      delete data.studentAdminEvents;
    }
    const complete = await persistProductSnapshot(data, db);
    const content = serializeProductBase(data, complete);
    if (row) {
      await db.query("UPDATE app_files SET content=$1, byte_size=$2, updated_at=NOW() WHERE path=$3",
        [content, Buffer.byteLength(content), "learning_guide/product.json"]);
    } else {
      await db.query(`INSERT INTO app_files(path, storage, content, byte_size, content_type)
        VALUES ($1, 'db', $2, $3, 'application/json')`,
        ["learning_guide/product.json", content, Buffer.byteLength(content)]);
    }
    // Boot migrations can run before the application bootstraps schema 034.
    if (complete && (await db.query("SELECT EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('product_row_state') AND attname='notice_rows' AND NOT attisdropped) AS ready")).rows[0].ready) {
      await publishProductRows(data, db);
    }
    await db.query("COMMIT");
    return { ...report, storage: "postgresql", persisted: true, productTouched: plan.productTouched };
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

import { quoteDeltaLab } from "../repositories/quoteDeltaRepository";

async function main() {
  if (quoteDeltaLab()) throw new Error("Maintenance is disabled on the isolated Quote fixture.");
  const exportPath = process.argv.find((item, index, all) => all[index - 1] === "--export");
  const persist = wants("--apply");
  const boot = wants("--boot");
  const cloud = wants("--cloud") || (boot && persistenceEnabled());

  if (exportPath) {
    const data = await readProductAggregate();
    await applyDataMigrations(data);
    await writeFile(exportPath, `${JSON.stringify(exportCatalogueSlice(data), null, 2)}\n`);
    console.log(JSON.stringify({ exported: exportPath, courses: data.courses.map((course) => course.id) }));
    return;
  }

  if (cloud) {
    if (!boot) assertCloudDataConfirm();
    try {
      if (boot && persist) {
        const apply = shouldPersistDataMigrationsOnBoot();
        // DEV/SIT already bootstrap the schema on first use. Complete it
        // before admitting traffic. Elsewhere, only probe existing schema.
        if (apply) await ensureSchema();
        if (!await schemaIsCurrent()) throw new Error("Portal schema is not ready for this build");
        await checkDeliveryOnBoot(getPool());
        if (!apply) {
          console.log(JSON.stringify({ skipped: true, reason: "boot persist is DEV/SIT only",
            environment: process.env.APP_ENV || null }));
          return;
        }
      }
      console.log(JSON.stringify(await applyCloud(persist, boot && persist)));
    } finally {
      await getPool().end();
    }
    return;
  }

  if (persist) {
    console.log(JSON.stringify({ ...(await persistDataMigrations()), persisted: true, storage: "local" }));
    return;
  }

  const data = structuredClone(await readProductAggregate());
  const report = await applyDataMigrations(data, undefined, { dryRun: true });
  console.log(JSON.stringify({ ...report, persisted: false, storage: "local" }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
