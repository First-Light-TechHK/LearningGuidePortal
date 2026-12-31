import { assertVerificationOrder } from "@/services/ormRuntime";
import { isDeepStrictEqual } from "node:util";
import type { PoolClient } from "pg";
import type { ProductData } from "@/contracts/product";
import { PRODUCT_DOCS, PRODUCT_TABLES, type Identified, type OrmExtras } from "@/services/migrationOrm";
import { persistenceEnabled } from "@/services/persistence/config";
import { getPool } from "@/services/persistence/db";
import {
  AUTH_PRODUCT_TABLES, ProductSnapshotPrerequisite, readStoredProduct,
} from "./productRepository";
import { exclusiveProductTransaction, validRowKey } from "./productRowTransaction";
import { pendingQuotes, quoteDeltaLab } from "./quoteDeltaRepository";
import { importStudentAccess } from "./studentAccessRows";
import { writeProductSnapshot } from "./productTransactionRepository";

const destinationTables = ["app_files", "orm_rows", "product_row_state", "data_migrations",
  "product_payment_keys", ...AUTH_PRODUCT_TABLES, "avatar_upload_intents",
  "student_access_state", "student_access_globals", "student_access_user_versions", "student_access_overrides",
  "student_access_audit", "lesson_bookmark_slots", "study_record_keys", "study_order_batches"];

const productOrmNames = [...PRODUCT_TABLES, ...PRODUCT_DOCS.map(name => "doc:" + name), "doc:studyGroupMoves", "doc:adminCatalogueSnapshot"];
type SnapshotData = ProductData & { notificationJobState?: unknown; ormExtras?: OrmExtras };
type ExtraRow = { table_name: string; id: string; payload: Identified };

export class ProductSnapshotScopeError extends Error {
  constructor() {
    super("Logical product backup cannot restore account avatars, ORM files or unsupported ORM data. Use a full PostgreSQL backup and preserve the referenced objects.");
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isIdentifiedCollection(rows: unknown): rows is Identified[] {
  return Array.isArray(rows) &&
    rows.every(row => isObject(row) && typeof row.id === "string" && validRowKey(row.id)) &&
    new Set(rows.map(row => row.id)).size === rows.length;
}

// These are logical product records, not a copy of all database or object storage.
function validate(data: SnapshotData) {
  if (data?.version !== 1) throw new Error("Invalid product version");
  // Old aggregates predate optional notification tables and the daily clock.
  data.notificationLog ??= [];
  data.notificationTemplates ??= [];
  data.notificationBroadcasts ??= [];
  data.notificationJobState ??= {};
  data.studentAdminEvents ??= [];
  for (const key of PRODUCT_TABLES) {
    if (!isIdentifiedCollection(data[key])) throw new Error("Incomplete or ambiguous product collection");
  }
  // The account pointer requires both the VFS index and the referenced object.
  if (data.users.some(user => user.avatarPath)) throw new ProductSnapshotScopeError();
  const extras = data.ormExtras === undefined ? { tables: {}, files: {} } : data.ormExtras;
  if (!isObject(extras) || Object.keys(extras).some(key => key !== "tables" && key !== "files") ||
      !isObject(extras.tables) || !isObject(extras.files) || Object.keys(extras.files).length) {
    throw new ProductSnapshotScopeError();
  }
  for (const [name, rows] of Object.entries(extras.tables)) {
    if (!/^[A-Za-z0-9_]+$/.test(name) || name === "_data_migrations" ||
        productOrmNames.includes(name) || !isIdentifiedCollection(rows)) {
      throw new ProductSnapshotScopeError();
    }
  }
  data.ormExtras = extras;
  return { data, extraTables: Object.entries(extras.tables) };
}


export async function exportProductSnapshot() {
  if (!persistenceEnabled()) throw new Error("PostgreSQL persistence required");
  const client = await getPool().connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // DB-backed ORM files and S3-backed ORM files both need storage restoration.
    // Files unrelated to this logical product snapshot are outside its scope.
    const unsupported = await client.query(`
      SELECT 1 FROM app_files WHERE starts_with(path, 'learning_guide/orm/')
      UNION ALL
      SELECT 1 FROM orm_rows
        WHERE table_name <> ALL($1::text[])
          AND (table_name LIKE 'doc:%' OR payload->'id' IS DISTINCT FROM to_jsonb(id))
      LIMIT 1`, [productOrmNames]);
    if (unsupported.rows.length) throw new ProductSnapshotScopeError();
    const { rows: [schema] } = await client.query("SELECT to_regclass('avatar_upload_intents') IS NOT NULL AS uploads");
    if (schema?.uploads && (await client.query("SELECT 1 FROM avatar_upload_intents LIMIT 1")).rowCount) {
      throw new ProductSnapshotScopeError();
    }
    await assertVerificationOrder(client);
    const { data } = validate(await readStoredProduct((text, values) => client.query(text, values), true));
    await client.query("COMMIT");
    return data;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

async function restoreExtras(client: PoolClient, tables: [string, Identified[]][]) {
  const expected = new Map<string, Identified>();
  const rowKey = (table: string, id: string) => JSON.stringify([table, id]);
  for (const [name, rows] of tables) {
    for (const row of rows) expected.set(rowKey(name, row.id), row);
    for (let offset = 0; offset < rows.length; offset += 1000) {
      const batch = rows.slice(offset, offset + 1000);
      await client.query(`
        INSERT INTO orm_rows (table_name, id, payload)
        SELECT $1, item.id, item.payload
        FROM unnest($2::text[], $3::jsonb[]) AS item(id, payload)`,
      [name, batch.map(row => row.id), batch.map(row => JSON.stringify(row))]);
    }
  }
  // Read the actual rows without merging a copy of them from product.json.
  const result = await client.query<ExtraRow>(`
    SELECT table_name, id, payload FROM orm_rows WHERE table_name <> ALL($1::text[])`,
  [productOrmNames]);
  if (result.rows.length !== expected.size ||
      result.rows.some(row => !isDeepStrictEqual(row.payload, expected.get(rowKey(row.table_name, row.id))))) {
    throw new ProductSnapshotPrerequisite("Restore readback mismatch. Changes rolled back.");
  }
}

export async function restoreProductSnapshot(snapshot: ProductData) {
  const { data, extraTables } = validate(snapshot);
  if (!persistenceEnabled()) throw new Error("PostgreSQL persistence required");
  await exclusiveProductTransaction(async client => {
    // Migration 009 belongs to deployment, not automatic schema bootstrap.
    const keys = await client.query("SELECT to_regclass('product_payment_keys') AS table_name");
    if (!keys.rows[0]?.table_name) throw new ProductSnapshotPrerequisite("Apply migration 009 to the empty destination.");
    // Keep even bootstrap tools that do not use the advisory lock from
    // populating a checked-empty destination before the restore commits.
    await client.query(`LOCK TABLE ${destinationTables.join(", ")} IN SHARE ROW EXCLUSIVE MODE`);
    if (quoteDeltaLab()) {
      await client.query("LOCK TABLE product_quote_state, product_quote_deltas IN SHARE ROW EXCLUSIVE MODE");
      const state = await pendingQuotes((sql, args) => client.query(sql, args));
      if (state.published !== "0") throw new ProductSnapshotPrerequisite("Product destination is not empty.");
    }
    const nonempty = destinationTables.map(table => `SELECT 1 FROM ${table}`).join(" UNION ALL ");
    const result = await client.query(`${nonempty} LIMIT 1`);
    if (result.rows.length) throw new ProductSnapshotPrerequisite("Product destination is not empty.");
    // An activated export includes canonical access state. Publish the
    // marker and its history in the same transaction as the restored product.
    if (data.featureAccess) {
      await importStudentAccess((sql, args) => client.query(sql, args), data);
      const snapshot = { ...data };
      delete snapshot.studentAdminEvents;
      await writeProductSnapshot(client, snapshot);
    } else {
      await writeProductSnapshot(client, data);
    }
    await restoreExtras(client, extraTables);
    const restored = await readStoredProduct((text, values) => client.query(text, values), true);
    if (!isDeepStrictEqual(restored, data)) throw new ProductSnapshotPrerequisite("Restore readback mismatch. Changes rolled back.");
    return true;
  });
}
