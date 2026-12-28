import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  } finally {
    process.env.DATABASE_URL = url;
    await pool.end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
