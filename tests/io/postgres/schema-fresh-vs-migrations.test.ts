// Fresh-database proofs (persistence review 2026-11-03, after upstream's
// overlay-check caught the 027 outbox index placed above its table): the
// ensureSchema bootstrap and the db/migrations chain are two sources of one
// schema, and each must work on an EMPTY database, on a database the other
// built, and on a database that stopped before 026/027. Every proof runs in a
// worker process against its own empty schema (DATABASE_URL + search_path), so
// ensureSchema's per-process memo and getPool's singleton cannot leak state
// between proofs, and nothing here touches the caller's public schema.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { PRODUCT_TABLES } from "../../../services/migrationOrm";
import { persistProductSnapshot, publishProductRows } from "../../../services/ormRuntime";
import { getPool } from "../../../services/persistence/db";
import { STUDY_GROUP_TABLES, closePool, requireDatabaseUrl, runWorkers, workerResult } from "./harness";
import { migrationFiles, type Catalog } from "./reviewWorkers";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER_FILE = path.join(HERE, "reviewWorkers.ts");
const MIGRATIONS = migrationFiles();
const OBJECTS_026_027 = {
  tables: ["helpdesk_rate_hits"],
  indexes: ["helpdesk_rate_hits_key_idx", "study_group_outbox_session_idx", "study_group_presences_open_user_idx"]
};
// 009 is required before enabling payments. 011 is the retired WeChat relay
// (domain-model.md, 2026-10-28). Both remain in the migration contract;
// an empty bootstrap may omit either table, but may not redefine it.
const OPTIONAL_IN_BOOTSTRAP = [
  { table: "product_payment_keys", key: "kind, external_id", checked: "kind", note: "apply 009 before enabling payments" },
  { table: "wechat_login_tickets", key: "ticket_hash", checked: "target_env", note: "011 is a retired relay" }
];

type BootstrapResult = { readyBefore: boolean; readyAfter: boolean; catalog: Catalog };
type MigrateResult = { applied: string[]; readyAfterMigrations: boolean; readyAfterBootstrap?: boolean; migratedCatalog?: Catalog; catalog: Catalog };

const schemas: string[] = [];

function urlWithSchema(schema: string) {
  const base = requireDatabaseUrl();
  return `${base}${base.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${schema}`)}`;
}

async function emptySchema(): Promise<string> {
  const schema = `reva_io_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  await getPool().query(`CREATE SCHEMA ${schema}`);
  schemas.push(schema);
  return urlWithSchema(schema);
}

async function spawn<T>(specs: Array<{ mode: string; env: Record<string, string> }>): Promise<T[]> {
  const outcomes = await runWorkers(specs, { workerFile: WORKER_FILE, timeoutMs: 120_000, readyTimeoutMs: 60_000 });
  return outcomes.map((outcome) => workerResult<T>(outcome));
}

/** Human-readable differences between two catalogs (empty when they declare the same schema). */
function diffCatalog(left: Catalog, right: Catalog, names: [string, string]): string[] {
  const out: string[] = [];
  const keys = (a: object, b: object) => [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const table of keys(left.tables, right.tables)) {
    const l = left.tables[table];
    const r = right.tables[table];
    if (!l) { out.push(`table ${table}: only in ${names[1]}`); continue; }
    if (!r) { out.push(`table ${table}: only in ${names[0]}`); continue; }
    for (const column of keys(l, r)) {
      if (!l[column]) out.push(`column ${table}.${column}: only in ${names[1]}`);
      else if (!r[column]) out.push(`column ${table}.${column}: only in ${names[0]}`);
      else if (JSON.stringify(l[column]) !== JSON.stringify(r[column])) out.push(`column ${table}.${column}: ${JSON.stringify(l[column])} (${names[0]}) vs ${JSON.stringify(r[column])} (${names[1]})`);
    }
  }
  const groups: Array<[string, Record<string, string>, Record<string, string>]> = [
    ["index", left.indexes, right.indexes],
    ["constraint", left.constraints, right.constraints],
    ["view", left.views, right.views]
  ];
  for (const [kind, l, r] of groups) {
    for (const name of keys(l, r)) {
      if (!(name in l)) out.push(`${kind} ${name}: only in ${names[1]}`);
      else if (!(name in r)) out.push(`${kind} ${name}: only in ${names[0]}`);
      else if (l[name] !== r[name]) out.push(`${kind} ${name}: ${l[name]} (${names[0]}) vs ${r[name]} (${names[1]})`);
    }
  }
  for (const sequence of [...new Set([...left.sequences, ...right.sequences])].sort()) {
    if (!left.sequences.includes(sequence)) out.push(`sequence ${sequence}: only in ${names[1]}`);
    else if (!right.sequences.includes(sequence)) out.push(`sequence ${sequence}: only in ${names[0]}`);
  }
  return out;
}

// Remove only objects owned by a genuinely absent table. Matching the
// formatted diff by substring also hid drift on unrelated objects.
function expectedBootstrap(migrated: Catalog, bootstrap: Catalog, diagnostic: (message: string) => void): Catalog {
  const expected = structuredClone(migrated);
  for (const { table, key, checked, note } of OPTIONAL_IN_BOOTSTRAP) {
    assert.ok(migrated.tables[table], `migrations must create ${table}`);
    const constraints = Object.entries(migrated.constraints).filter(([name]) => name.startsWith(`${table}.`));
    assert.ok(constraints.some(([, def]) => def === `PRIMARY KEY (${key})`), `${table} must have primary key (${key})`);
    assert.ok(constraints.some(([, def]) => def.startsWith("CHECK ") && def.includes(checked)), `${table} must check ${checked}`);
    if (table in bootstrap.tables) continue;
    diagnostic(`Migrations only: ${table} (${note})`);
    delete expected.tables[table];
    for (const [name] of constraints) delete expected.constraints[name];
    for (const [name, def] of Object.entries(migrated.indexes)) {
      if (def.includes(` ON ${table} `)) delete expected.indexes[name];
    }
  }
  return expected;
}

let bootstrapOnEmpty: BootstrapResult;
let chainThenBootstrap: MigrateResult;

before(async () => {
  requireDatabaseUrl();
  // (a) the bootstrap on an empty schema and (b) the whole migration chain on
  // another empty schema, then the bootstrap on top: one spawn, two workers.
  const [a, b] = await Promise.all([emptySchema(), emptySchema()]);
  const results = await spawn<BootstrapResult | MigrateResult>([
    { mode: "bootstrap", env: { DATABASE_URL: a } },
    { mode: "migrate", env: { DATABASE_URL: b, LG_IO_THEN_BOOTSTRAP: "1" } }
  ]);
  bootstrapOnEmpty = results[0] as BootstrapResult;
  chainThenBootstrap = results[1] as MigrateResult;
});

after(async () => {
  for (const schema of schemas) await getPool().query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await closePool();
});

test("(a) ensureSchema on an EMPTY database succeeds in one pass and the freshness probe is ready afterwards", () => {
  assert.equal(bootstrapOnEmpty.readyBefore, false, "an empty schema is not current");
  assert.equal(bootstrapOnEmpty.readyAfter, true, "SCHEMA_PROBE must be ready right after the batch");
  const tables = Object.keys(bootstrapOnEmpty.catalog.tables);
  for (const table of [...STUDY_GROUP_TABLES, ...OBJECTS_026_027.tables]) assert.ok(tables.includes(table), `bootstrap creates ${table}`);
  for (const index of OBJECTS_026_027.indexes) assert.ok(index in bootstrapOnEmpty.catalog.indexes, `bootstrap creates ${index}`);
  assert.equal(bootstrapOnEmpty.catalog.indexes.study_group_outbox_session_idx, "CREATE INDEX study_group_outbox_session_idx ON study_group_outbox USING btree (session_id)");
  assert.equal(bootstrapOnEmpty.catalog.indexes.study_group_presences_open_user_idx, "CREATE INDEX study_group_presences_open_user_idx ON study_group_presences USING btree (user_id) WHERE (left_at IS NULL)");
});

test("(b) the ordered migration chain is current, unchanged by bootstrap and consistent with fresh bootstrap", (t) => {
  assert.deepEqual(chainThenBootstrap.applied, MIGRATIONS, "every migration file applied, in order");
  assert.equal(chainThenBootstrap.readyAfterMigrations, true, "the full chain satisfies SCHEMA_PROBE");
  assert.equal(chainThenBootstrap.readyAfterBootstrap, true, "bootstrap preserves freshness");
  const migrated = chainThenBootstrap.migratedCatalog as Catalog;
  assert.ok(migrated.tables.app_files, "migration 028 supplies file storage before bootstrap");
  assert.ok(migrated.tables.reporting_page_events, "the migration chain creates reporting event storage before bootstrap");
  assert.deepEqual(diffCatalog(migrated, chainThenBootstrap.catalog, ["migrations", "migrations+bootstrap"]), []);
  const expected = expectedBootstrap(migrated, bootstrapOnEmpty.catalog, (message) => t.diagnostic(message));
  assert.deepEqual(diffCatalog(expected, bootstrapOnEmpty.catalog, ["migrations", "bootstrap"]), []);
});

test("(c) the migration chain, 026 and 027 included, applied twice on an EMPTY database is idempotent and ends with the same schema", async () => {
  const [result] = await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: await emptySchema(), LG_IO_MIGRATE_TIMES: "2" } }]);
  assert.deepEqual(result.applied, MIGRATIONS);
  assert.equal(result.readyAfterMigrations, true);
  assert.deepEqual(diffCatalog(result.catalog, chainThenBootstrap.migratedCatalog as Catalog, ["twice", "once"]), []);
});

test("(d) a database that stopped at migration 025 is not current; ensureSchema brings it to parity with the full chain", async () => {
  const [result] = await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: await emptySchema(), LG_IO_MIGRATE_UPTO: "25", LG_IO_THEN_BOOTSTRAP: "1" } }]);
  assert.deepEqual(result.applied, migrationFiles(25));
  assert.equal(result.readyAfterMigrations, false, "the probe must notice the missing 026/027 objects");
  const before = result.migratedCatalog as Catalog;
  for (const table of OBJECTS_026_027.tables) assert.ok(!(table in before.tables), `${table} absent before`);
  for (const index of OBJECTS_026_027.indexes) assert.ok(!(index in before.indexes), `${index} absent before`);
  assert.equal(result.readyAfterBootstrap, true);
  for (const table of OBJECTS_026_027.tables) assert.ok(table in result.catalog.tables, `${table} added by the bootstrap`);
  for (const index of OBJECTS_026_027.indexes) assert.ok(index in result.catalog.indexes, `${index} added by the bootstrap`);
  // 025 already includes 009 and 011. No omissions are allowed on upgrade.
  assert.deepEqual(diffCatalog(result.catalog, chainThenBootstrap.migratedCatalog as Catalog, ["025+bootstrap", "full chain"]), []);
});

test("(e) an index-only upgrade from 037 preserves certified coverage", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  const [old] = await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url, LG_IO_MIGRATE_UPTO: "37" } }]);
  assert.equal(old.readyAfterMigrations, false);
  await getPool().query(`INSERT INTO ${schema}.product_row_state(singleton, ordered_rows, notice_rows, registration_rows)
    VALUES (true, true, true, true)`);
  const [upgraded] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
  assert.equal(upgraded.readyAfter, true);
  assert.deepEqual(diffCatalog(chainThenBootstrap.catalog, upgraded.catalog, ["migrations", "upgrade"]), []);
  const state = await getPool().query(`SELECT 1 FROM ${schema}.product_row_state
    WHERE singleton AND ordered_rows AND notice_rows AND registration_rows`);
  assert.equal(state.rowCount, 1);
});

test("(f) 037 to 038 SQL, then 038 to 039 bootstrap preserve independent coverage, including trigger repair", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url, LG_IO_MIGRATE_UPTO: "37" } }]);
  const state = schema + ".product_row_state";
  await getPool().query(`INSERT INTO ${state}(singleton,ordered_rows,notice_rows,registration_rows) VALUES(true,true,true,true)`);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO " + schema);
    await client.query(readFileSync(path.resolve(HERE, "../../../db/migrations/038_notice_log_position.sql"), "utf8"));
    const at38 = await client.query(`SELECT 1 FROM product_row_state WHERE singleton AND ordered_rows
      AND notice_rows AND registration_rows AND to_regclass('orm_notification_log_position_idx') IS NOT NULL`);
    assert.equal(at38.rowCount, 1);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally { client.release(); }

  const upgrade = async () => {
    const [result] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
    assert.equal(result.readyBefore, false);
    assert.equal(result.readyAfter, true);
    assert.deepEqual(diffCatalog(chainThenBootstrap.catalog, result.catalog, ["migrations", "upgraded"]), []);
    const at39 = await getPool().query(`SELECT reset_rows FROM ${state}
      WHERE singleton AND ordered_rows AND notice_rows AND registration_rows`);
    assert.deepEqual(at39.rows, [{ reset_rows: false }]);
  };
  await upgrade();
  await getPool().query("UPDATE " + state + " SET reset_rows=true");
  await getPool().query("ALTER TABLE " + schema + ".orm_rows DISABLE TRIGGER reset_token_removed");
  await upgrade();
});

test("(g) 039 to 040 adds membership and intent generations without invalidating product coverage", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  const [old] = await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url, LG_IO_MIGRATE_UPTO: "39" } }]);
  assert.equal(old.readyAfterMigrations, false);
  await getPool().query(`INSERT INTO ${schema}.product_row_state(singleton,ordered_rows,notice_rows,registration_rows,reset_rows)
    VALUES(true,true,true,true,true)`);
  const [result] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
  assert.equal(result.readyBefore, false);
  assert.equal(result.readyAfter, true);
  assert.deepEqual(diffCatalog(chainThenBootstrap.catalog, result.catalog, ["chain", "upgrade"]), []);
  const coverage = await getPool().query(`SELECT 1 FROM ${schema}.product_row_state
    WHERE singleton AND ordered_rows AND notice_rows AND registration_rows AND reset_rows`);
  assert.equal(coverage.rowCount, 1);
});

test("(h) 041 upgrades and repairs the conversation guards without certifying old rows", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  const [old] = await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url, LG_IO_MIGRATE_UPTO: "40" } }]);
  assert.equal(old.readyAfterMigrations, false);
  const state = schema + ".product_row_state";
  await getPool().query(`INSERT INTO ${state}(singleton,ordered_rows,notice_rows,registration_rows,reset_rows)
    VALUES(true,true,true,true,true)`);
  const upgrade = async () => {
    const [result] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
    assert.equal(result.readyBefore, false);
    assert.equal(result.readyAfter, true);
    assert.deepEqual(diffCatalog(chainThenBootstrap.catalog, result.catalog, ["chain", "upgrade"]), []);
    const row = await getPool().query(`SELECT conversation_rows FROM ${state}
      WHERE singleton AND ordered_rows AND notice_rows AND registration_rows AND reset_rows`);
    assert.deepEqual(row.rows, [{ conversation_rows: false }]);
  };
  await upgrade();
  await getPool().query("UPDATE " + state + " SET conversation_rows=true");
  await getPool().query("ALTER TABLE " + schema + ".orm_rows DISABLE TRIGGER conversation_removed");
  await upgrade();
});

test("(i) 041 certifies only an unambiguous conversation mirror and preserves coverage on state edits", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url } }]);
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO " + schema);
    const row = { id: "a", userId: "u", courseId: "c", lessonId: null, mode: "lecture", messages: [] };
    const coverage = async () => (await client.query("SELECT conversation_rows FROM product_row_state WHERE singleton")).rows;
    const publish = async (conversations: unknown, valid: boolean) => {
      const data = { ...Object.fromEntries(PRODUCT_TABLES.map(name => [name, []])), version: 1, conversations };
      assert.equal(await persistProductSnapshot(data, client), true);
      await publishProductRows(data, client);
      assert.deepEqual(await coverage(), [{ conversation_rows: valid }]);
    };
    await publish([], true);
    for (const invalid of [undefined, [row, row], [{ ...row, id: "" }], [{ ...row, userId: 1 }],
      [{ ...row, courseId: " " }], [{ ...row, lessonId: undefined }], [{ ...row, lessonId: "" }]]) {
      await publish(invalid, false);
    }
    await publish([row, { ...row, id: "b" }, { ...row, id: "c", lessonId: "lesson" }], true);
    const where = "WHERE table_name='conversations' AND id='a'";
    await client.query(`UPDATE orm_rows SET payload=payload || '{"coursewareStates":{}}' ${where}`);
    assert.deepEqual(await coverage(), [{ conversation_rows: true }]);
    for (const sql of [
      ...["id", "userId", "courseId", "lessonId"].map(key => `UPDATE orm_rows SET payload=payload || '{"${key}":"other"}' ${where}`),
      `UPDATE orm_rows SET id='other' ${where}`, `UPDATE orm_rows SET table_name='other' ${where}`,
      `INSERT INTO orm_rows(table_name,id,payload) SELECT table_name,'d',payload || '{"id":"d"}' FROM orm_rows ${where}`,
      `DELETE FROM orm_rows ${where}`, "TRUNCATE orm_rows",
    ]) {
      await client.query("SAVEPOINT edit");
      await client.query(sql);
      assert.notEqual((await coverage())[0]?.conversation_rows, true, sql);
      await client.query("ROLLBACK TO edit");
    }
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("(j) 069 upgrades 068 without rebuilding study keys or changing learner history", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  const [old] = await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url, LG_IO_MIGRATE_UPTO: "68" } }]);
  assert.equal(old.readyAfterMigrations, false);
  assert.ok(old.catalog.indexes.orm_study_record_position_idx);
  assert.equal(old.catalog.indexes.orm_study_record_owner_idx, undefined);

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL search_path TO " + schema);
    await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position) VALUES
      ('studyRecords','a','{"id":"a","userId":"7","courseId":"a"}',2),
      ('studyRecords','b','{"id":"b","userId":"7","courseId":"b"}',1),
      ('studyRecords','c','{"id":"c","userId":"8","courseId":"a"}',1),
      ('studyRecords','legacy','{"id":"legacy","userId":7,"courseId":"c"}',0)`);
    await client.query(`INSERT INTO product_row_state(singleton, ordered_rows) VALUES (true, true)
      ON CONFLICT (singleton) DO UPDATE SET ordered_rows=true`);
    await client.query("SAVEPOINT before_index");
    await client.query(readFileSync(path.resolve(HERE, "../../../db/migrations/069_study_record_owner.sql"), "utf8"));
    await client.query("ROLLBACK TO SAVEPOINT before_index");
    const { rows } = await client.query("SELECT to_regclass('orm_study_record_owner_idx') AS idx");
    assert.equal(rows[0].idx, null);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  // Replaying 034 clears the coverage row. Replaying 066 replaces the key trigger.
  const state = async () => (await getPool().query(`SELECT s.ordered_rows, t.xmin::text AS trigger_version,
    (SELECT count(*) FROM ${schema}.orm_rows WHERE table_name='studyRecords') AS records
    FROM ${schema}.product_row_state s CROSS JOIN pg_trigger t
    WHERE s.singleton AND t.tgrelid='${schema}.orm_rows'::regclass AND t.tgname='study_record_key_insert'`)).rows;
  const beforeUpgrade = await state();
  assert.equal(beforeUpgrade.length, 1);
  assert.equal(beforeUpgrade[0].ordered_rows, true);
  assert.equal(Number(beforeUpgrade[0].records), 4);
  const [upgraded] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
  assert.equal(upgraded.readyBefore, false);
  assert.equal(upgraded.readyAfter, true);
  assert.deepEqual(await state(), beforeUpgrade);
  assert.deepEqual(diffCatalog(chainThenBootstrap.catalog, upgraded.catalog, ["migrations", "upgrade"]), []);
  assert.match(upgraded.catalog.indexes.orm_study_record_owner_idx, /USING hash .*userId.*WHERE .*studyRecords/);
  const { rows } = await getPool().query(`SELECT id FROM ${schema}.orm_rows WHERE table_name='studyRecords'
    AND payload->>'userId'=$1 AND payload->'userId'=to_jsonb($1::text)
    ORDER BY study_position NULLS LAST, id COLLATE "C"`, ["7"]);
  assert.deepEqual(rows, [{ id: "b" }, { id: "a" }]);
});

test("(k) 071 upgrades an installed 070 schema without the fresh bootstrap path", async () => {
  const url = await emptySchema();
  const [result] = await spawn<MigrateResult>([{ mode: "migrate", env: {
    DATABASE_URL: url, LG_IO_MIGRATE_UPTO: "70", LG_IO_THEN_BOOTSTRAP: "1",
  } }]);
  assert.equal(result.readyAfterMigrations, false);
  assert.equal(result.readyAfterBootstrap, true);
  assert.deepEqual(diffCatalog(chainThenBootstrap.catalog, result.catalog, ["migrations", "upgrade"]), []);
});

// Valid PostgreSQL JSON, but the unrelated number exceeds JSONB's numeric
// range. This catches whole-document conversions without allocating 256 MiB.
for (const version of ["43", "71"]) {
  test(`072 preserves provider ownership and access guards when upgrading from 0${version}`, async () => {
    const url = await emptySchema();
    const schema = schemas[schemas.length - 1];
    await spawn<MigrateResult>([{ mode: "migrate", env: { DATABASE_URL: url, LG_IO_MIGRATE_UPTO: version } }]);
    const path = "learning_guide/product.json";
    const createdAt = "2020-01-01T00:00:00Z";
    const user = { id: "reader", email: null, passwordHash: null, nickname: "Reader", role: "student",
      status: "active", locale: "en-GB", emailVerifiedAt: null, createdAt };
    const account = (id: string) => ({ id, userId: user.id, provider: "google", providerSubject: id, createdAt });
    const body = JSON.stringify({
      users: [user], accounts: [account("base"), account("changed")], featureAccess: { a: 1, b: 2 },
      studentAdminEvents: [{ id: "first" }], studyRecords: [{ id: "keep" }], entitlements: [{ id: "keep" }],
    }).replace("{", '{"unrelated":1e200000,');
    const client = await getPool().connect();
    const certify = "INSERT INTO product_row_state(singleton,ordered_rows,registration_rows) VALUES(true,true,true)";
    const mappings = async () => (await client.query(
      "SELECT id,provider_subject,user_id FROM auth_provider_identities ORDER BY id")).rows;
    const checkpoint = async () => (await client.query("SELECT auth_checkpoint_provider_identities() AS ok")).rows[0].ok;
    try {
      await client.query("SET search_path TO " + schema);
      await assert.rejects(client.query("SELECT $1::jsonb", [body]), { code: "22003" });
      await client.query("INSERT INTO app_files(path,storage,content) VALUES($1,'db',$2)", [path, body]);
      await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
        VALUES ('users','reader',$1,0),('accounts','changed',$2,0)`,
      [user, { ...account("changed"), providerSubject: "replacement" }]);
      await client.query(certify);
      assert.equal((await client.query("SELECT auth_ready FROM product_row_state")).rows[0].auth_ready, true);
      if (version === "71") {
        await client.query(`INSERT INTO auth_provider_identities(id,user_id,provider,provider_subject,created_at,legacy_dirty)
          VALUES('pending','reader','google','pending',$1,true)`, [createdAt]);
        await client.query("INSERT INTO student_access_state(version) VALUES(3)");
      }
      const [after] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
      assert.equal(after.readyBefore, false);
      assert.equal(after.readyAfter, true);
      assert.deepEqual((await client.query("SELECT content FROM app_files WHERE path=$1", [path])).rows, [{ content: body }]);
      const expected = [
        { id: "base", provider_subject: "base", user_id: "reader" },
        { id: "changed", provider_subject: "replacement", user_id: "reader" },
      ];
      if (version === "71") {
        const pending = { id: "pending", provider_subject: "pending", user_id: "reader" };
        assert.equal(await checkpoint(), false);
        assert.deepEqual(await mappings(), [pending]);
        await assert.rejects(client.query("UPDATE app_files SET content=content WHERE path=$1", [path]), { code: "23514" });
        await client.query("SELECT auth_export_provider_identities()");
        expected.push(pending);
      } else {
        // 044's deferred import already ran. A later manual retry must not hide a missed import.
        assert.deepEqual(await mappings(), expected);
        await client.query("INSERT INTO student_access_state(version) VALUES(3)");
      }
      assert.equal(await checkpoint(), true);
      assert.deepEqual(await mappings(), expected);
      const upsert = (value: string) => getPool().query(`INSERT INTO ${schema}.app_files(path,storage,content)
        VALUES($1,'db',$2) ON CONFLICT(path) DO UPDATE SET content=excluded.content`, [path, value]);
      await assert.rejects(upsert('{"featureAccess":'), { code: "22P02" });
      await upsert(body.replace('"a":1,"b":2', '"b":2,"a":1'));
      await assert.rejects(upsert(body.replace('"a":1', '"a":9')), { code: "23514" });
      await assert.rejects(upsert(body.replace('"first"', '"changed"')), { code: "23514" });
      await assert.rejects(client.query("UPDATE app_files SET storage='s3',content=NULL WHERE path=$1", [path]), { code: "23514" });
      await upsert("{}");
      await assert.rejects(upsert('{"featureAccess":null}'), { code: "23514" });
      await assert.rejects(upsert('{"studentAdminEvents":null}'), { code: "23514" });
      await upsert(JSON.stringify({ accounts: [account("changed"), account("changed")] }));
      await client.query(certify);
      assert.equal(await checkpoint(), false, "an overlay cannot conceal duplicate base keys");
      assert.deepEqual(await mappings(), []);
      for (const accounts of [null, {}, [{ ...account("missing"), userId: "absent" }]]) {
        await upsert(JSON.stringify({ accounts }));
        await client.query(certify);
        assert.equal(await checkpoint(), false);
        assert.deepEqual(await mappings(), []);
      }
      await upsert("{}");
      await client.query(certify);
      assert.equal(await checkpoint(), true, "an omitted accounts field permits an ORM-only checkpoint");
      assert.deepEqual(await mappings(), expected.filter(row => row.id !== "base"));
      assert.equal((await client.query("SELECT version FROM student_access_state")).rows[0].version, "3");
    } finally {
      client.release(true);
    }
  });
}

test("072 repairs a replay of 064 plus 068 without reopening access data", async () => {
  const url = await emptySchema();
  const schema = schemas[schemas.length - 1];
  await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
  const client = await getPool().connect();
  try {
    await client.query("SET search_path TO " + schema);
    await client.query("INSERT INTO student_access_state(version) VALUES(4)");
    for (const name of ["064_student_access", "068_portal_legacy_snapshot"]) {
      await client.query(readFileSync(path.resolve(HERE, "../../../db/migrations/" + name + ".sql"), "utf8"));
    }
    const [after] = await spawn<BootstrapResult>([{ mode: "bootstrap", env: { DATABASE_URL: url } }]);
    assert.equal(after.readyBefore, false);
    assert.equal(after.readyAfter, true);
    await client.query(`INSERT INTO app_files(path,storage,content)
      VALUES('learning_guide/product.json','db','{"unrelated":1e200000}')`);
    await assert.rejects(client.query(`UPDATE app_files SET content='{"studentAdminEvents":[]}'
      WHERE path='learning_guide/product.json'`), { code: "23514" });
    assert.equal((await client.query("SELECT version FROM student_access_state")).rows[0].version, "4");
  } finally {
    client.release(true);
  }
});
