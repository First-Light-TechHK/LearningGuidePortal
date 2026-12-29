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
import { ormFromProductData } from "../services/migrationOrm";
import { assertVerificationOrder, ensureOrmRuntime, executeOrmPlan, hydrateOrmFromSql, persistProductSnapshot, publishProductRows, serializeProductBase } from "../services/ormRuntime";

function wants(flag: string) {
  return process.argv.includes(flag);
}

async function applyCloud(persist: boolean, initialize: boolean) {
  const pool = getPool();
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await db.query("SELECT pg_advisory_xact_lock(719301, 1)");
    await ensureOrmRuntime(db);
    const result = await db.query("SELECT storage, content FROM app_files WHERE path = $1 FOR UPDATE", ["learning_guide/product.json"]);
    const row = result.rows[0];
    if (row ? row.storage !== "db" : !initialize) {
      throw new Error("Expected an existing database catalogue; no data was changed.");
    }
    // The normal first-write reader rejects orphaned product and auth rows.
    const data = row ? JSON.parse(row.content)
      : await readProductAggregate({ read: (text, values) => db.query(text, values) });
    if (!data || !Array.isArray(data.courses) || !Array.isArray(data.users)) throw new Error("Unexpected product aggregate.");
    if (persist) await assertVerificationOrder(db);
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

async function main() {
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
