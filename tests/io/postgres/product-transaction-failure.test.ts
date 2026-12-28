import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { productTransaction } from "@/repositories/productTransactionRepository";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

test("a failed aggregate rollback cannot leave pooled locks or hide the operation error", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const original = { ...process.env };
  const schema = "product_rollback_" + randomUUID().replaceAll("-", "");
  const observer = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await observer.connect();
  await observer.query("CREATE SCHEMA " + schema);
  await observer.query("SET search_path=" + schema);
  await observer.query("CREATE TABLE product_rollback_fixture (value text NOT NULL)");
  const scoped = new URL(url);
  scoped.searchParams.set("options", `-c search_path=${schema}`);
  Object.assign(process.env, { APP_ENV: "DEV", DATABASE_URL: scoped.toString(),
    STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });

  try {
    await ensureSchema();
    const pool = getPool();
    const writer = await pool.connect();
    const query = writer.query.bind(writer);
    const rollbackFailure = new Error("Fixture dropped ROLLBACK before PostgreSQL received it");
    const originalFailure = new Error("Fixture mutation failed");
    const failedQuery = t.mock.method(writer, "query", (statement: string, args?: unknown[]) =>
      statement === "ROLLBACK" ? Promise.reject(rollbackFailure) : query(statement, args));
    const pinned = t.mock.method(pool, "connect", async () => writer);

    let failure: unknown;
    let attempted = 0;
    try {
      await productTransaction(async read => {
        attempted += 1;
        assert.ok(read);
        await read("INSERT INTO product_rollback_fixture VALUES ('uncommitted')");
        throw originalFailure;
      }, async () => { throw new Error("Unexpected local store"); });
    } catch (error) {
      failure = error;
    } finally {
      pinned.mock.restore();
      failedQuery.mock.restore();
    }
    assert.equal(attempted, 1);

    await t.test("the caller receives the command failure", () => {
      assert.equal(failure, originalFailure);
    });

    await t.test("an independent connection can take the barrier and sees no partial write", async () => {
      await observer.query("BEGIN");
      try {
        await observer.query("SET LOCAL lock_timeout = '1500ms'");
        await observer.query("SELECT pg_advisory_xact_lock(719301, 1)");
        const { rows } = await observer.query("SELECT value FROM product_rollback_fixture");
        assert.deepEqual(rows, []);
      } finally {
        await observer.query("ROLLBACK");
      }
    });
  } finally {
    await getPool().end();
    await observer.end();
    process.env = original;
  }
});
