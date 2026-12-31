import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "../../../services/persistence/db";

test("boot checks the actual target schema before admitting a new release", async () => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "boot_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = scoped.toString();
  const pool = getPool();
  function boot(environment: string, expected: number) {
    const result = spawnSync(process.execPath, [
      "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs",
      "scripts/migrate-data.ts", "--apply", "--boot"
    ], {
      timeout: 20000, encoding: "utf8",
      env: { ...process.env, APP_ENV: environment, STORAGE_BACKEND: "postgres",
        AWS_EC2_METADATA_DISABLED: "true", DATA_S3_BUCKET: "unused-local-test" }
    });
    assert.ifError(result.error);
    assert.equal(result.status, expected);
    if (expected) assert.match(result.stderr, /schema is not ready/);
    else assert.match(result.stdout, /"skipped":true/);
  }
  try {
    assert.equal((await pool.query("SELECT current_schema() AS s")).rows[0].s, schema);
    boot("UAT", 1);
    assert.equal((await pool.query("SELECT to_regclass('app_files') AS t")).rows[0].t, null);
    await ensureSchema();
    boot("UAT", 0);
    for (const [table, trigger] of [
      ["orm_rows", "registration_token_changed"],
      ["auth_users", "auth_user_change"],
    ]) {
      await pool.query(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
      try {
        boot("PROD", 1);
        const state = await pool.query(
          "SELECT tgenabled FROM pg_trigger WHERE tgrelid=$1::regclass AND tgname=$2", [table, trigger]);
        assert.equal(state.rows[0].tgenabled, "D");
      } finally {
        await pool.query(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}`);
      }
    }
    boot("PROD", 0);
    assert.equal((await pool.query("SELECT count(*) AS rows FROM app_files")).rows[0].rows, "0");
    await checkBootWrites(scoped.toString(), pool);
  } finally {
    process.env.DATABASE_URL = url;
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});

async function checkBootWrites(database: string, pool: ReturnType<typeof getPool>) {
  // Observe the driver's incoming wire types, not the spelling of the queries.
  // An unchanged boot must not fetch the learner payloads, even as raw text.
  const observer = `
    import { createRequire } from 'node:module';
    const { types } = createRequire(process.cwd() + '/package.json')('pg');
    for (const oid of [25, 114, 3802]) {
      const parse = types.getTypeParser(oid);
      types.setTypeParser(oid, value => {
        if (value.includes('private-learner-canary')) throw new Error('learner payload crossed the wire');
        return parse(value);
      });
    }`;
  const launch = async (env: "SIT" | "DEV", observe = false) => {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs",
      ...(observe ? ["--import", "data:text/javascript," + encodeURIComponent(observer)] : []),
      "scripts/migrate-data.ts", "--apply", "--boot",
    ], { timeout: 20000, env: { ...process.env, DATABASE_URL: database, APP_ENV: env,
      STORAGE_BACKEND: "postgres", AWS_EC2_METADATA_DISABLED: "true", DATA_S3_BUCKET: "unused-local-test" } });
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  const stamp = async () => (await pool.query(`SELECT ctid::text AS tuple, xmin::text AS revision
    FROM app_files WHERE path='learning_guide/product.json'`)).rows;
  const starts = await Promise.all([launch("DEV"), launch("SIT")]);
  assert.equal(starts.filter(s => s.persisted).length, 1, "only the first starter initializes an empty store");
  const original = await stamp();
  assert.equal(original.length, 1);

  // Independent inserts after publication. The same proof must work with
  // ordinary dense and widely spaced grant positions.
  await pool.query(`INSERT INTO orm_rows(table_name,id,payload,study_position)
    SELECT kind, kind||i, jsonb_build_object('id',kind||i,'userId','u','courseId','course-'||i,
      'note','private-learner-canary'), i::bigint*1000000
    FROM generate_series(1,4) i CROSS JOIN unnest(ARRAY['entitlements','studyRecords']) kind`);
  for (const env of ["DEV", "SIT"] as const) {
    if (env === "SIT") await pool.query("UPDATE orm_rows SET study_position=study_position/1000000 WHERE table_name='entitlements'");
    await launch(env, true);
    assert.deepEqual(await stamp(), original);
  }
  await pool.query(`INSERT INTO auth_users(id,nickname,locale,role,status,created_at)
    VALUES ('u','Before','zh-CN','student','active','2026-01-01');
    INSERT INTO auth_sessions(id,user_id,token_hash,created_at,expires_at)
    VALUES ('old','u','old-test','2026-01-01','2099-01-01');
    INSERT INTO auth_provider_identities(id,user_id,provider,provider_subject,created_at,legacy_dirty)
    VALUES ('mapped','u','google','local-only','2026-01-01',true)`);
  await launch("DEV", true);
  assert.deepEqual(await stamp(), original);
  assert.equal((await pool.query("SELECT id FROM auth_sessions WHERE user_id='u'")).rows[0].id, "old");

  // The ledger is complete, but a real template upgrade is pending. Preserve
  // operator text while restoring the missing opt-in channel defaults.
  await pool.query(`UPDATE orm_rows SET payload=jsonb_set(payload-'emailEnabled','{en,title}','"Keep this copy"')
    WHERE table_name='notificationTemplates' AND id='SUB_RENEWAL_SUCCESS'`);
  await launch("SIT");
  const upgraded = await stamp();
  assert.notDeepEqual(upgraded, original);
  assert.deepEqual((await pool.query(`SELECT payload#>>'{en,title}' AS title,payload->'emailEnabled' AS enabled
    FROM orm_rows WHERE table_name='notificationTemplates' AND id='SUB_RENEWAL_SUCCESS'`)).rows,
    [{ title: "Keep this copy", enabled: false }]);
  await pool.query(`UPDATE auth_users SET nickname='After' WHERE id='u';
    DELETE FROM auth_sessions WHERE id='old';
    INSERT INTO auth_sessions(id,user_id,token_hash,created_at,expires_at)
    VALUES ('new','u','new-test','2026-02-01','2099-01-01')`);
  await launch("DEV", true);
  assert.deepEqual(await stamp(), upgraded, "the existing file itself now contains the canary");
  assert.deepEqual((await pool.query(`SELECT id,payload->'rowRevoked' AS revoked
    FROM auth_overlay WHERE table_name='sessions' ORDER BY id`)).rows,
    [{ id: "new", revoked: null }, { id: "old", revoked: true }]);
  const live = async () => (await pool.query(`SELECT s.id,u.nickname,m.provider_subject
    FROM auth_users u JOIN auth_sessions s ON s.user_id=u.id
    JOIN auth_provider_identities m ON m.user_id=u.id WHERE u.id='u'`)).rows;
  const expected = [{ id: "new", nickname: "After", provider_subject: "local-only" }];
  assert.deepEqual(await live(), expected);

  // A legacy position-only change leaves row coverage set. A full checkpoint
  // must still restore the order of the original grants.
  await pool.query("UPDATE orm_rows SET study_position=-1 WHERE table_name='entitlements' AND id='entitlements4'");
  await launch("DEV");
  assert.deepEqual((await pool.query(`SELECT id FROM orm_rows WHERE table_name='entitlements'
    ORDER BY study_position NULLS LAST,id COLLATE "C"`)).rows.map(row => row.id),
    ["entitlements1", "entitlements2", "entitlements3", "entitlements4"]);

  assert.deepEqual(await live(), expected, "a full checkpoint must not revive the older session");

  // Recreate a pre-020 snapshot. Old files invalidate row coverage. Even
  // when the file already records every other migration, 020 must reach SQL.
  const id = "020_lesson_bookmarks";
  const legacy = JSON.parse((await pool.query("SELECT content FROM app_files WHERE path='learning_guide/product.json'")).rows[0].content);
  for (const field of ["dataMigrations", "catalogueMigrations"]) {
    legacy[field] = legacy[field].filter((migration: string) => migration !== id);
  }
  await pool.query("UPDATE app_files SET content=$1 WHERE path='learning_guide/product.json'", [JSON.stringify(legacy)]);
  await pool.query("DELETE FROM data_migrations WHERE id=$1", [id]);
  const migrated = await launch("DEV");
  assert.ok(migrated.applied.includes(id));
  assert.equal((await pool.query(`SELECT count(*) AS total FROM orm_rows WHERE table_name='studyRecords'
    AND payload->'lessonBookmarks'='{}'::jsonb AND payload->>'note'='private-learner-canary'`)).rows[0].total, "4");
  const after = await stamp();
  await launch("SIT", true);
  assert.deepEqual(await stamp(), after);

  // The old file still names 020. A missing SQL ledger entry must be
  // repaired from the historical record even if all projection bits are set.
  await pool.query("DELETE FROM data_migrations WHERE id=$1", [id]);
  await launch("DEV");
  assert.equal((await pool.query("SELECT 1 FROM data_migrations WHERE id=$1", [id])).rowCount, 1);

  // 064 can take ownership after publication. A legacy audit addition is
  // neither a reason to lose it nor permission to replay it on every boot.
  await pool.query(`INSERT INTO student_access_state(version) VALUES (0);
    INSERT INTO orm_rows(table_name,id,payload) VALUES ('studentAdminEvents','entry',
      '{"id":"entry","userId":"u","actor":{"id":"local-operator"},"action":"update","createdAt":"2026-01-01"}')`);
  await launch("SIT");
  const history = async () => (await pool.query(
    "SELECT id,user_id FROM student_access_audit ORDER BY ordinal")).rows;
  assert.deepEqual(await history(), [{ id: "entry", user_id: "u" }]);
  assert.equal((await pool.query("SELECT 1 FROM orm_rows WHERE table_name='studentAdminEvents'")).rowCount, 0);
  const checkpoint = await stamp();
  await launch("SIT", true);
  assert.deepEqual(await stamp(), checkpoint);
  await pool.query("DELETE FROM product_row_state");
  await launch("DEV");
  assert.notDeepEqual(await stamp(), checkpoint);
  assert.equal((await pool.query("SELECT 1 FROM product_row_state WHERE ordered_rows AND auth_ready")).rowCount, 1);
  assert.deepEqual(await history(), [{ id: "entry", user_id: "u" }]);
  assert.deepEqual(await live(), expected);
}
