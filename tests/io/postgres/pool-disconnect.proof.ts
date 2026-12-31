import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { getPool, postgresSsl } from "../../../services/persistence/db";
import { productRowTransaction } from "../../../repositories/productRowTransaction";

const url = process.env.DATABASE_URL;
assert.ok(url, "requires an isolated PostgreSQL test database");
// This opt-in proof may terminate its own test connections. Never let the
// normal *.test.ts suite implicitly run it against a supplied external URL.
const target = new URL(url);
const allowed = process.env.PG_IO_FAULT_DATABASE;
assert.ok(allowed && /^[a-z0-9_]+$/.test(allowed) && target.pathname === "/" + allowed, "explicit test database required");
assert.ok(target.protocol === "postgres:" || target.protocol === "postgresql:");
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(target.hostname), "local test endpoint required");
assert.equal(process.env.DATABASE_SSL, "0", "expected isolated local PostgreSQL");
for (const [key, value] of target.searchParams) {
  assert.ok(key === "host" && value.startsWith("/") && value === process.env.PGHOST, "unexpected connection override");
}
const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
const table = "disconnect_" + randomUUID().replaceAll("-", "");
target.searchParams.set("application_name", table);
target.searchParams.set("options", "-c search_path=" + table);
process.env.DATABASE_URL = target.toString();
const pool = getPool();
const priorBucket = process.env.DATA_S3_BUCKET;
const priorBackend = process.env.STORAGE_BACKEND;
before(async () => {
  process.env.DATA_S3_BUCKET = "unused-local-test";
  process.env.STORAGE_BACKEND = "postgres";
  await control.connect();
  await control.query(`CREATE SCHEMA ${table}`);
  await control.query(`SET search_path TO ${table}`);
  await control.query(`CREATE TABLE ${table} (n integer NOT NULL)`);
  await control.query(`INSERT INTO ${table} VALUES (0)`);
});
after(async () => {
  if (priorBackend === undefined) delete process.env.STORAGE_BACKEND;
  else process.env.STORAGE_BACKEND = priorBackend;
  if (priorBucket === undefined) delete process.env.DATA_S3_BUCKET;
  else process.env.DATA_S3_BUCKET = priorBucket;
  await pool.end();
  try { await control.query(`DROP SCHEMA IF EXISTS ${table} CASCADE`); }
  finally { await control.end(); }
});

async function waitFor(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 3000;
  while (!await predicate()) {
    assert.ok(Date.now() < deadline, "backend did not reach the expected state");
    await delay(10);
  }
}

// Only terminate the test client's backend in this same test database.
async function disconnect(pid: number) {
  const result = await control.query(
    "SELECT pg_terminate_backend(pid, 2000) AS stopped FROM pg_stat_activity " +
    "WHERE pid=$1 AND pid<>pg_backend_pid() AND datname=current_database() AND usename=current_user AND application_name=$2", [pid,table]
  );
  assert.equal(result.rows[0]?.stopped, true);
}

test("idle disconnect preserves committed data and the pool replaces the lost connection", async t => {
  const pid = (await pool.query(`UPDATE ${table} SET n=1 RETURNING pg_backend_pid() AS pid`)).rows[0].pid;
  assert.equal(pool.idleCount, 1);
  await disconnect(pid);
  await waitFor(() => pool.totalCount === 0);
  const row = (await pool.query(`SELECT pg_backend_pid() AS pid, n FROM ${table}`)).rows[0];
  assert.notEqual(row.pid, pid);
  assert.equal(row.n, 1);
  assert.equal(pool.waitingCount, 0);
  t.diagnostic(`idle backend ${pid} replaced by ${row.pid}, committed value ${row.n}`);
});

for (const phase of ["between statements", "during query"]) {
  test("disconnect " + phase + " rolls back the whole transaction without replay", async t => {
    await control.query(`UPDATE ${table} SET n=0`);
    let calls = 0;
    let pid = 0;
    let stopped = false;
    await assert.rejects(productRowTransaction("study", table, async client => {
      calls++;
      pid = (await client.query(`UPDATE ${table} SET n=n+1 RETURNING pg_backend_pid() AS pid`)).rows[0].pid;
      if (phase === "during query") {
        const pending = client.query("SELECT pg_sleep(8)").then(() => null, e => e);
        await waitFor(async () => (await control.query(
          "SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND wait_event='PgSleep'", [pid]
        )).rowCount === 1);
        await disconnect(pid);
        stopped = true;
        const error = await pending;
        assert.ok(error instanceof Error);
        throw error;
      }
      const ended = new Promise<void>(resolve => client.once("end", resolve));
      await disconnect(pid);
      stopped = true;
      await ended;
      return true; // COMMIT must fail on the disconnected client.
    }), /terminat|connection|not queryable/i);
    assert.equal(stopped, true);
    assert.equal(calls, 1);
    assert.equal((await control.query(`SELECT n FROM ${table}`)).rows[0].n, 0);
    const next = await productRowTransaction("study", table, async client =>
      (await client.query(`UPDATE ${table} SET n=n+1 RETURNING pg_backend_pid() AS pid`)).rows[0].pid);
    assert.ok(next && next !== pid);
    assert.equal((await control.query(`SELECT n FROM ${table}`)).rows[0].n, 1);
    assert.equal(pool.waitingCount, 0);
    t.diagnostic(`backend ${pid} disconnected ${phase}, attempts ${calls}, readback 0, separate write on ${next} readback 1`);
  });
}
