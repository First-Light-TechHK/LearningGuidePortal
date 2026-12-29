import path from "node:path";
import { PRODUCT_DOCS, PRODUCT_TABLES, type Identified, type MigrationOrm } from "./migrationOrm";
import { withLegacySessionRegion } from "./sessionRegionCompatibility";

export type OrmOp =
  | { kind: "table"; action: "insert" | "update" | "upsert"; table: string; id: string; row: Identified }
  | { kind: "doc"; action: "set" | "patch"; name: string; value: unknown }
  | { kind: "file"; action: "write"; path: string; text: string; contentType: string };

export type CompiledSql = { text: string; values: unknown[] };

export type CompiledObject = {
  relativePath: string;
  key: string;
  body: Buffer;
  contentType: string;
};

export type OrmPlan = {
  sql: CompiledSql[];
  objects: CompiledObject[];
  productTouched: boolean;
};

export type SqlClient = {
  query: (text: string, values?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type ObjectPut = (relativePath: string, body: Buffer, contentType: string) => Promise<string>;

const FILE_ROOT = "learning_guide/orm";
const BINARY_EXT = new Set([".pdf", ".doc", ".docx", ".png", ".jpg", ".jpeg", ".gif", ".zip", ".bin"]);
const TEXT_DB_MAX_BYTES = 512 * 1024;

export const ORM_RUNTIME_DDL = `
CREATE TABLE IF NOT EXISTS data_migrations (
  id TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS orm_rows (
  table_name TEXT NOT NULL,
  id TEXT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  study_position BIGINT,
  PRIMARY KEY (table_name, id)
);
-- Even an ALTER with IF NOT EXISTS locks out readers until migration commit.
-- Only attempt it on databases still using the original 010 table layout.
DO $upgrade$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='orm_rows'::regclass
      AND attname='study_position' AND NOT attisdropped) THEN
    ALTER TABLE orm_rows ADD COLUMN IF NOT EXISTS study_position BIGINT;
  END IF;
END
$upgrade$;
`;

function guessContentType(filePath: string) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") return "application/json";
  if (ext === ".md") return "text/markdown";
  if (ext === ".txt") return "text/plain";
  if (ext === ".html") return "text/html";
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "text/plain; charset=utf-8";
}

function shouldUseS3(relativePath: string, bytes: Buffer) {
  const ext = path.extname(relativePath).toLowerCase();
  return BINARY_EXT.has(ext) || bytes.byteLength > TEXT_DB_MAX_BYTES;
}

function appFilePath(ormPath: string) {
  return `${FILE_ROOT}/${ormPath.replace(/^\/+/, "")}`;
}

export function recordOrm(base: MigrationOrm): { orm: MigrationOrm; ops: OrmOp[] } {
  const ops: OrmOp[] = [];
  const tables = new Map<string, unknown>();
  const docs = new Map<string, unknown>();
  const orm: MigrationOrm = {
    table<T extends Identified>(name: string) {
      const cached = tables.get(name);
      if (cached) return cached as ReturnType<typeof base.table<T>>;
      const inner = base.table<T>(name);
      const wrapped = {
        all: () => inner.all(),
        findById: (id: string) => inner.findById(id),
        find: (predicate: (row: T) => boolean) => inner.find(predicate),
        insert(row: T) {
          const result = inner.insert(row);
          ops.push({ kind: "table", action: "insert", table: name, id: row.id, row: result });
          return result;
        },
        update(id: string, patch: Partial<T>) {
          const result = inner.update(id, patch);
          ops.push({ kind: "table", action: "update", table: name, id, row: result });
          return result;
        },
        upsert(row: T) {
          const action = inner.upsert(row);
          ops.push({ kind: "table", action: "upsert", table: name, id: row.id, row: inner.findById(row.id) || row });
          return action;
        },
      };
      tables.set(name, wrapped as never);
      return wrapped;
    },
    doc<T>(name: string) {
      const cached = docs.get(name);
      if (cached) return cached as ReturnType<typeof base.doc<T>>;
      const inner = base.doc<T>(name);
      const wrapped = {
        get: () => inner.get(),
        set(value: T) {
          inner.set(value);
          ops.push({ kind: "doc", action: "set", name, value });
        },
        patch(partial: Partial<T>) {
          const next = inner.patch(partial);
          ops.push({ kind: "doc", action: "patch", name, value: next });
          return next;
        },
      };
      docs.set(name, wrapped as never);
      return wrapped;
    },
    files: {
      readText: (filePath) => base.files.readText(filePath),
      readJson: (filePath) => base.files.readJson(filePath),
      writeText(filePath, text) {
        base.files.writeText(filePath, text);
        ops.push({ kind: "file", action: "write", path: filePath, text, contentType: guessContentType(filePath) });
      },
      writeJson(filePath, value) {
        const text = JSON.stringify(value);
        base.files.writeJson(filePath, value);
        ops.push({ kind: "file", action: "write", path: filePath, text, contentType: "application/json" });
      },
      exists: (filePath) => base.files.exists(filePath),
      changed: () => base.files.changed(),
      list: () => base.files.list(),
    },
    extraTables: () => base.extraTables(),
    snapshot: (name) => base.snapshot(name),
  };
  return { orm, ops };
}

export function compileOrmOps(ops: OrmOp[], options: { s3Prefix?: string } = {}): OrmPlan {
  const prefix = (options.s3Prefix || "learning-guide/dev").replace(/^\/+|\/+$/g, "");
  const sql: CompiledSql[] = [];
  const objects: CompiledObject[] = [];
  let productTouched = false;

  for (const op of ops) {
    if (op.kind === "table") {
      if (op.table === "_data_migrations") {
        sql.push({
          text: "INSERT INTO data_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING",
          values: [op.id],
        });
        continue;
      }
      if ((PRODUCT_TABLES as readonly string[]).includes(op.table)) {
        productTouched = true;
        sql.push({
          text: "INSERT INTO orm_rows (table_name, id, payload, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (table_name, id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
          values: [op.table, op.id, JSON.stringify(op.row)],
        });
        continue;
      }
      sql.push({
        text: "INSERT INTO orm_rows (table_name, id, payload, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (table_name, id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
        values: [op.table, op.id, JSON.stringify(op.row)],
      });
      continue;
    }
    if (op.kind === "doc") {
      if ((PRODUCT_DOCS as readonly string[]).includes(op.name)) {
        productTouched = true;
        sql.push({
          text: "INSERT INTO orm_rows (table_name, id, payload, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (table_name, id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
          values: [`doc:${op.name}`, op.name, JSON.stringify(op.value)],
        });
        continue;
      }
      sql.push({
        text: "INSERT INTO orm_rows (table_name, id, payload, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (table_name, id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
        values: [`doc:${op.name}`, op.name, JSON.stringify(op.value)],
      });
      continue;
    }
    const relativePath = appFilePath(op.path);
    const body = Buffer.from(op.text, "utf8");
    if (shouldUseS3(relativePath, body)) {
      const key = `${prefix}/${relativePath}`;
      objects.push({ relativePath, key, body, contentType: op.contentType });
      sql.push({
        text: "INSERT INTO app_files (path, storage, content, s3_key, byte_size, content_type, updated_at) VALUES ($1, 's3', NULL, $2, $3, $4, NOW()) ON CONFLICT (path) DO UPDATE SET storage = 's3', content = NULL, s3_key = EXCLUDED.s3_key, byte_size = EXCLUDED.byte_size, content_type = EXCLUDED.content_type, updated_at = NOW()",
        values: [relativePath, key, body.byteLength, op.contentType],
      });
    } else {
      sql.push({
        text: "INSERT INTO app_files (path, storage, content, s3_key, byte_size, content_type, updated_at) VALUES ($1, 'db', $2, NULL, $3, $4, NOW()) ON CONFLICT (path) DO UPDATE SET storage = 'db', content = EXCLUDED.content, s3_key = NULL, byte_size = EXCLUDED.byte_size, content_type = EXCLUDED.content_type, updated_at = NOW()",
        values: [relativePath, op.text, body.byteLength, op.contentType],
      });
    }
  }

  return { sql, objects, productTouched };
}

export async function ensureOrmRuntime(db: SqlClient) {
  await db.query(ORM_RUNTIME_DDL);
}

export async function hydrateOrmFromSql(data: Record<string, unknown>, db: SqlClient) {
  const extras = (data.ormExtras as { tables?: Record<string, Identified[]>; files?: Record<string, string> }) || { tables: {}, files: {} };
  extras.tables ||= {};
  extras.files ||= {};
  data.ormExtras = extras;

  const ledger = await db.query("SELECT id FROM data_migrations");
  const ids = [...((data.dataMigrations as string[]) || []), ...ledger.rows.map((row) => String(row.id))];
  data.dataMigrations = [...new Set(ids)];
  data.catalogueMigrations = [...new Set([...((data.catalogueMigrations as string[]) || []), ...ids])];

  // Backups and historical callers can open a pre-042 schema read-only.
  // Never merge an old version of a changed account over its current value.
  const { rows: [schema] } = await db.query(`SELECT
    to_regclass('auth_overlay') IS NOT NULL AS auth_overlay,
    to_regclass('auth_provider_overlay') IS NOT NULL AS provider_overlay,
    to_regclass('study_order_batches') IS NOT NULL AS study_order,
    EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('orm_rows')
      AND attname='study_position' AND NOT attisdropped) AS has_positions`);
  const position = schema?.has_positions ? ", study_position" : "";
  const rows = await db.query(schema?.auth_overlay
    ? `SELECT table_name, id, payload, study_position FROM orm_rows r
       WHERE NOT EXISTS (SELECT FROM auth_changes c WHERE c.table_name=r.table_name AND c.id=r.id)
       ${schema.provider_overlay ? "AND NOT EXISTS (SELECT FROM auth_provider_overlay p WHERE p.table_name=r.table_name AND p.id=r.id)" : ""}
       UNION ALL SELECT table_name, id, payload, study_position FROM auth_overlay
       ${schema.provider_overlay ? "UNION ALL SELECT table_name, id, payload, study_position FROM auth_provider_overlay" : ""}`
    : `SELECT table_name, id, payload${position} FROM orm_rows`);
  const documents = new Map<string, unknown>();
  const revoked = new Set<string>();
  const appended = new Map<string, { start: number; positions: Map<string, bigint> }>();
  const indexes = new Map<string, Map<string, number>>();
  const ambiguousSessions = new Set<string>();
  const at = Date.now();
  const mergeRow = (tableName: string, list: Identified[], payload: Identified) => {
    let index = indexes.get(tableName);
    if (!index) {
      index = new Map();
      list.forEach((item, position) => {
        if (!index!.has(item.id)) index!.set(item.id, position);
        else if (tableName === "sessions") ambiguousSessions.add(item.id);
      });
      indexes.set(tableName, index);
    }
    const position = index.get(payload.id);
    if (position === undefined) { index.set(payload.id, list.length); list.push(payload); }
    else if (tableName === "sessions" && !ambiguousSessions.has(payload.id)) {
      list[position] = withLegacySessionRegion(payload, list[position], at);
    } else list[position] = payload;
  };
  for (const row of rows.rows) {
    const tableName = String(row.table_name);
    const payload = (typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as Identified;
    if (tableName === "sessions" && row.id === payload.id && "rowRevoked" in payload && payload.rowRevoked === true) {
      const session = payload as Record<string, unknown>;
      if (session.tokenHash === "" && session.userId === "" && session.expiresAt === "1970-01-01T00:00:00.000Z") {
        revoked.add(payload.id);
        continue;
      }
    }
    if (tableName === "sessions" && row.id !== payload.id) ambiguousSessions.add(payload.id);
    if (tableName.startsWith("doc:")) {
      documents.set(tableName.slice(4), payload);
      continue;
    }
    if ((PRODUCT_TABLES as readonly string[]).includes(tableName)) {
      const list = Array.isArray(data[tableName]) ? data[tableName] as Identified[] : [];
      const before = list.length;
      mergeRow(tableName, list, payload);
      // Pre-034 stores use their original append order.
      if (schema?.has_positions && (orderedCollections.has(tableName) || tableName === "sessions") && list.length > before) {
        const tail = appended.get(tableName) ?? { start: before, positions: new Map<string, bigint>() };
        if (row.study_position != null) tail.positions.set(payload.id, BigInt(String(row.study_position)));
        appended.set(tableName, tail);
      }
      data[tableName] = list;
      continue;
    }
    const list: Identified[] = extras.tables[tableName] || [];
    mergeRow(tableName, list, payload);
    extras.tables[tableName] = list;
  }

  // Restore the exact extension the last boot would have written into
  // product.json. New first lessons can have lower positions than that prefix.
  if (schema?.study_order && !documents.has("studyRecords")) {
    const { rows: [batch] } = await db.query("SELECT saved_study_order() AS ids");
    const saved = batch.ids as string[];
    if (saved.length) {
      const tail = appended.get("studyRecords");
      const items = data.studyRecords as Identified[];
      const index = indexes.get("studyRecords");
      const seen = new Set(saved);
      if (!tail || !index || seen.size !== saved.length) throw new Error("Invalid saved study order");
      const prefix = saved.map(id => {
        const pos = index.get(id);
        if (pos === undefined || pos < tail.start) throw new Error("Missing saved study record");
        return items[pos];
      });
      data.studyRecords = items.slice(0, tail.start).concat(prefix, items.slice(tail.start).filter(row => !seen.has(row.id)));
      tail.start += saved.length;
    }
  }

  // Keep the base array intact. Physical row order is not insertion order,
  // especially after VACUUM or a later update of an earlier event.
  for (const [table, { start, positions }] of appended) {
    if (!Array.isArray(data[table])) continue;
    const items = data[table] as Identified[];
    const tail = items.slice(start).sort((a, b) => {
      const left = positions.get(a.id), right = positions.get(b.id);
      // Preserve relative order for ties and unpositioned legacy sessions.
      if (table === "sessions") {
        if (left === right) return 0;
        if (left === undefined) return -1;
        if (right === undefined) return 1;
      }
      if (left === right) return Buffer.compare(Buffer.from(String(a.id)), Buffer.from(String(b.id)));
      if (left === undefined) return 1;
      if (right === undefined) return -1;
      return left < right ? -1 : 1;
    });
    // Notices and email link attempts use negative positions to prepend to the file.
    const split = (noticeCollections.has(table) || linkCollections.has(table)) ? tail.findIndex(item => (positions.get(item.id) ?? BigInt(0)) >= BigInt(0)) : 0;
    const prefix = split === -1 ? tail.length : split;
    data[table] = tail.slice(0, prefix).concat(items.slice(0, start), tail.slice(prefix));
  }
  for (const table of noticeCollections) {
    const list = data[table];
    if (Array.isArray(list)) data[table] = list.filter(item => item?.noticePurged !== true);
  }

  // A document replaces the whole collection, regardless of query order.
  // Applying it mid-merge invalidates indexes built for the previous array.
  for (const [name, value] of documents) {
    // A null move projection certifies absence. Keep optional keys absent on
    // backup and restore, distinct from a present, empty move ledger.
    if (name === "studyGroupMoves" && value === null && !(name in data)) continue;
    data[name] = value;
  }
  // A session revoked in the overlay must never reappear from either source.
  if (revoked.size && Array.isArray(data.sessions)) data.sessions = data.sessions.filter(s => !revoked.has(s.id));

  const files = await db.query("SELECT path, storage, content FROM app_files WHERE path LIKE $1 AND storage = 'db'", [`${FILE_ROOT}/%`]);
  for (const file of files.rows) {
    const relative = String(file.path).slice(FILE_ROOT.length + 1);
    extras.files[relative] = String(file.content || "");
  }
}

// Only ordinary snapshot rows use updated_at as a content-change timestamp.
// Keep billing, orders, documents and new domains on the existing write policy.
const skipUnchangedRows = new Set<typeof PRODUCT_TABLES[number]>([
  "users", "sessions", "accounts", "verificationTokens", "passwordResetTokens", "emailBindingTokens",
  "courses", "entitlements", "studyRecords", "studyEvents", "conversations",
  "notifications", "notificationTemplates", "notificationBroadcasts", "notificationLog", "studentAdminEvents",
]);

// Preserve the legacy array order of both learning history and access grants.
// A single ordinal column is scoped by table_name, not globally unique.
const noticeCollections = new Set(["notifications", "notificationLog"]);
const linkCollections = new Set(["verificationTokens", "passwordResetTokens"]);
const orderedCollections = new Set(["users", ...linkCollections, "courses", "entitlements", "studyRecords", "studyEvents", "subscriptions", "orders", "plans", "studentAdminEvents", ...noticeCollections]);
const indexedCollections = new Set(["users", "sessions", ...orderedCollections]);
// A malformed optional send log must only disable scheduler projections.
indexedCollections.delete("notificationLog");
// Older product snapshots may omit the optional Backoffice audit trail.
indexedCollections.delete("studentAdminEvents");
for (const table of linkCollections) indexedCollections.delete(table);

async function stableSnapshotPositions(
  db: SqlClient, table: "studyRecords" | "entitlements", records: readonly Identified[],
) {
  const { rows } = await db.query(`
    SELECT id, study_position::text AS position FROM orm_rows
    WHERE table_name=$1 AND study_position IS NOT NULL`, [table]);
  const saved = new Map<string, bigint>();
  for (const row of rows) saved.set(row.id as string, BigInt(row.position as string));
  const first = records.findIndex(record => saved.has(record.id));
  let prior = first < 0 ? BigInt(0) : saved.get(records[first].id)! - BigInt(first + 1);
  const values: string[] = [];
  let previousId: string | undefined;
  for (const record of records) {
    const next = saved.get(record.id) ?? (prior + BigInt(1));
    // Only a real reorder (or an insertion with no gap) needs new ordinals.
    const orderedTie = next === prior && previousId !== undefined
      && Buffer.compare(Buffer.from(previousId), Buffer.from(record.id)) < 0;
    if (next < prior || (next === prior && !orderedTie) || next < BigInt("-9223372036854775808") || next > BigInt("9223372036854775807")) return undefined;
    values.push(String(next));
    prior = next;
    previousId = record.id;
  }
  return values;
}

export async function assertVerificationOrder(db: SqlClient) {
  const { rows: [schema] } = await db.query(
    `SELECT to_regprocedure('auth_has_verification_position_conflicts()') IS NOT NULL AS helper,
      to_regclass('auth_overlay') IS NOT NULL AS overlay,
      EXISTS (SELECT FROM pg_attribute WHERE attrelid=to_regclass('orm_rows')
        AND attname='study_position' AND NOT attisdropped) AS positions`);
  if (!schema?.positions) return;

  // An explicit verification document already has its own array order.
  // Older schemas without the helper can still use compatibility writes when their
  // effective row positions are unambiguous.
  const legacy = "SELECT payload,study_position FROM orm_rows WHERE table_name='verificationTokens'";
  const attempts = schema.overlay ? `${legacy}
    AND NOT EXISTS (SELECT FROM auth_changes c WHERE c.table_name=orm_rows.table_name AND c.id=orm_rows.id)
    UNION ALL SELECT payload,study_position FROM auth_overlay WHERE table_name='verificationTokens'` : legacy;
  const conflict = schema.helper ? "auth_has_verification_position_conflicts()" : `EXISTS (
    SELECT FROM (${attempts}) attempts WHERE study_position IS NOT NULL
    GROUP BY payload->>'userId', study_position HAVING count(*) > 1)`;
  const result = await db.query(`SELECT 1
    WHERE NOT EXISTS (SELECT FROM orm_rows WHERE table_name='doc:verificationTokens') AND ${conflict}`);
  if (result.rows.length) throw new Error("Verification history has ambiguous positions. Preserve the source database or use an explicitly ordered backup.");
}

// Historical documents remain authoritative on the compatibility path.
// A confirmed write must update the same collection that a new reader sees.
const identityDocuments = ["doc:users", "doc:sessions", "doc:verificationTokens", "doc:passwordResetTokens"];

export async function persistProductSnapshot(data: Record<string, unknown>, db: SqlClient) {
  const { rows: documents } = await db.query(
    "SELECT table_name, id, jsonb_typeof(payload) AS kind FROM orm_rows WHERE table_name=ANY($1::text[])",
    [identityDocuments],
  );
  const names = new Set<string>();
  const overrides = documents.map(({ table_name, id, kind }) => {
    const name = String(table_name);
    const value = data[name.slice(4)];
    if (kind !== "array" || !Array.isArray(value) || names.has(name)) {
      throw new Error("Historical identity document cannot be updated safely.");
    }
    names.add(name);
    return { name, id, value };
  });

  // The write below renumbers plain verification rows, even for unrelated
  // commands such as logout. Check the effective source before checkpointing.
  if (!names.has("doc:verificationTokens")) await assertVerificationOrder(db);

  // Only the exclusive snapshot writer reaches this point. The complete
  // aggregate already includes the delta. Rollback restores both atomically.
  const changes = await db.query(`SELECT to_regclass('auth_changes') IS NOT NULL AS available,
    to_regclass('study_order_batches') IS NOT NULL AS study_order,
    to_regclass('auth_provider_identities') IS NOT NULL AS providers`);
  if (changes.rows[0]?.providers) {
    const { rows } = await db.query("UPDATE auth_provider_identities SET legacy_dirty=false WHERE legacy_dirty RETURNING id");
    if (rows.length) await db.query("DELETE FROM orm_rows WHERE table_name='accounts' AND id=ANY($1::text[])", [rows.map(row => row.id)]);
  }
  if (changes.rows[0]?.available) await db.query("DELETE FROM auth_changes");
  // Only a complete, unambiguous mirror may serve row reads. Piggyback on
  // the ID pass the compatibility writer already performs.
  let complete = data.version === 1 && Array.isArray(data.plans);
  for (const table of PRODUCT_TABLES) {
    const rows = Array.isArray(data[table]) ? (data[table] as Identified[]) : [];
    const indexed = indexedCollections.has(table);
    if (indexed && !Array.isArray(data[table])) complete = false;
    const ids = rows.map(row => {
      if (indexed && (typeof row.id !== "string" || !row.id)) complete = false;
      return row.id;
    });
    if (!ids.length) {
      await db.query("DELETE FROM orm_rows WHERE table_name = $1", [table]);
    } else {
      await db.query("DELETE FROM orm_rows WHERE table_name = $1 AND NOT (id = ANY($2::text[]))", [table, ids]);
      // Preserve last-write semantics for duplicate IDs while bounding SQL parameters.
      // Keep the winning occurrence's position as well as its value. A stale
      // duplicate at the front must not shift every unchanged record by one.
      const byId = new Map<string, Identified>();
      for (const row of rows) {
        if (byId.has(row.id)) byId.delete(row.id);
        byId.set(row.id, row);
      }
      const uniqueRows = [...byId.values()];
      if (indexed && uniqueRows.length !== rows.length) complete = false;
      // Compare under the conflicting row's lock. JSONB ignores object key order
      // and equivalent numeric spellings but preserves array order and value types.
      const condition = skipUnchangedRows.has(table) ? " WHERE orm_rows.payload IS DISTINCT FROM EXCLUDED.payload" : "";
      const studyPositions = table === "studyRecords" || table === "entitlements"
        ? await stableSnapshotPositions(db, table, uniqueRows) : undefined;
      for (let offset = 0; offset < uniqueRows.length; offset += 1000) {
        const batch = uniqueRows.slice(offset, offset + 1000);
        // Session ties keep the same relative order after compaction.
        const ordered = table === "sessions" || orderedCollections.has(table);
        const args: unknown[] = [table, batch.map(row => row.id), batch.map(row => JSON.stringify(row))];
        const positionColumn = studyPositions ? ", batch.position" : ordered ? ", $4::bigint + batch.ordinality" : "";
        if (studyPositions) args.push(studyPositions.slice(offset, offset + batch.length));
        else if (ordered) args.push(offset);
        const positionArray = studyPositions ? ", $4::bigint[]" : "";
        const positionAlias = studyPositions ? "position, " : "";
        await db.query(
          `INSERT INTO orm_rows (table_name, id, payload, updated_at${ordered ? ", study_position" : ""})
            SELECT $1, batch.id, batch.payload, NOW()${positionColumn}
            FROM unnest($2::text[], $3::jsonb[]${positionArray}) WITH ORDINALITY AS batch(id, payload, ${positionAlias}ordinality)
            ON CONFLICT (table_name, id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
              ${ordered ? ", study_position = EXCLUDED.study_position" : ""}${condition}
              ${ordered && condition ? "OR orm_rows.study_position IS DISTINCT FROM EXCLUDED.study_position" : ""}
              ${studyPositions && table === "studyRecords" ? "AND orm_rows.study_position IS NOT NULL" : ""}`,
          args,
        );
      }
    }
  }
  // Checkpoint relational deltas before updating a historical document. Its
  // existing trigger invalidates certification and rejects outstanding deltas.
  for (const { name, id, value } of overrides) {
    await db.query(
      "UPDATE orm_rows SET payload=$3::jsonb, updated_at=NOW() " +
        "WHERE table_name=$1 AND id=$2 AND payload IS DISTINCT FROM $3::jsonb",
      [name, id, JSON.stringify(value)],
    );
  }
  for (const name of PRODUCT_DOCS) {
    if (name === "notificationJobState") continue; // Covered by the overlay write below.
    if (!(name in data) || data[name] == null) continue;
    await db.query(
      "INSERT INTO orm_rows (table_name, id, payload, updated_at) VALUES ($1, $2, $3::jsonb, NOW()) ON CONFLICT (table_name, id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()",
      [`doc:${name}`, name, JSON.stringify(data[name])],
    );
  }
  // Both overlays change between full saves. A missing move projection
  // means the original file still owns that value until the first save.
  await db.query(
    `INSERT INTO orm_rows (table_name, id, payload, updated_at)
     VALUES ('doc:notificationJobState','notificationJobState',$1::jsonb,NOW()),
            ('doc:studyGroupMoves','studyGroupMoves',$2::jsonb,NOW())
     ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload, updated_at=NOW()
     WHERE orm_rows.payload IS DISTINCT FROM EXCLUDED.payload`,
    [JSON.stringify(data.notificationJobState ?? {}), JSON.stringify(data.studyGroupMoves ?? null)]);
  // A complete file write has absorbed the row-only catalogue overlay.
  await db.query("DELETE FROM orm_rows WHERE table_name='doc:adminCatalogueSnapshot' AND id='adminCatalogueSnapshot'");
  const ledger = [...new Set([...(Array.isArray(data.dataMigrations) ? data.dataMigrations as string[] : []), ...(Array.isArray(data.catalogueMigrations) ? data.catalogueMigrations as string[] : [])])];
  for (const id of ledger) {
    await db.query("INSERT INTO data_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [id]);
  }
  // The full writer has consumed the order, even if removing the last
  // row-only additions leaves the replacement file byte-identical.
  if (changes.rows[0]?.study_order) await db.query("DELETE FROM study_order_batches");
  return complete;
}

function noticesComplete(data: Record<string, unknown>) {
  return ["notifications", "notificationLog", "notificationTemplates"].every(table => {
    const rows = data[table] ?? [];
    return Array.isArray(rows) && rows.every(row => typeof row?.id === "string" && row.id)
      && new Set(rows.map(row => row.id)).size === rows.length;
  });
}

// The base document and the ordered rows are written in the same transaction.
// Do not leave an obsolete copy of mail parameters or retained message bodies
// in the base after the scheduler has purged their rows.
export function serializeProductBase(data: Record<string, unknown>, complete: boolean) {
  if (!complete || !noticesComplete(data)) return JSON.stringify(data);
  return JSON.stringify({ ...data, notifications: [], notificationLog: [] });
}

function conversationsComplete(rows: unknown) {
  const validId = (value: unknown) => typeof value === "string" && value.trim().length > 0;
  return Array.isArray(rows)
    && rows.every(row => validId(row?.id) && validId(row.userId) && validId(row.courseId)
      && (row.lessonId === null || validId(row.lessonId)))
    && new Set(rows.map(row => row.id)).size === rows.length;
}

// Called only by writers that just stored both representations in this
// transaction. A legacy app_files write invalidates coverage (migration 034).
export async function publishProductRows(data: Record<string, unknown>, db: SqlClient) {
  const notices = noticesComplete(data);
  const linksComplete = (attempts: unknown) => Array.isArray(attempts)
    && attempts.every(t => typeof t?.id === "string" && t.id && typeof t.userId === "string" && typeof t.tokenHash === "string")
    && new Set(attempts.map(t => t.id)).size === attempts.length;
  await db.query(
    "INSERT INTO product_row_state(singleton, catalogue, ordered_rows, notice_rows, registration_rows, reset_rows, conversation_rows) VALUES (true, $1::jsonb, true, $2, $3, $4, $5) " +
    "ON CONFLICT (singleton) DO UPDATE SET catalogue=EXCLUDED.catalogue, ordered_rows=true, notice_rows=EXCLUDED.notice_rows, registration_rows=EXCLUDED.registration_rows, reset_rows=EXCLUDED.reset_rows, conversation_rows=EXCLUDED.conversation_rows",
    [data.adminCatalogueSnapshot == null ? null : JSON.stringify(data.adminCatalogueSnapshot), notices,
      linksComplete(data.verificationTokens), linksComplete(data.passwordResetTokens), conversationsComplete(data.conversations)]);
  const providers = await db.query("SELECT to_regprocedure('auth_checkpoint_provider_identities()') IS NOT NULL AS available");
  if (providers.rows[0]?.available) await db.query("SELECT auth_checkpoint_provider_identities()");
}

export async function executeOrmPlan(plan: OrmPlan, db: SqlClient, putObject?: ObjectPut) {
  for (const statement of plan.sql) {
    await db.query(statement.text, statement.values);
  }
  if (!plan.objects.length) return;
  if (!putObject) throw new Error("ORM file writes need an S3 putObject on AWS persist.");
  for (const object of plan.objects) {
    await putObject(object.relativePath, object.body, object.contentType);
  }
}
