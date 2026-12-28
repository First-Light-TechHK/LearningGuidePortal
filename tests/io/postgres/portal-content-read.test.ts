import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { defaultPortalContent } from "@/lib/portalContent";
import { ensureSchema, getPool } from "@/services/persistence/db";

test("portal content preserves precedence without loading the unrelated aggregate", async t => {
  const database = process.env.DATABASE_URL;
  assert.ok(database);
  const schema = "portal_content_" + randomUUID().replaceAll("-", "");
  const observer = new Client({ connectionString: database, ssl: false });
  const original = { ...process.env };
  const path = "learning_guide/product.json";
  const base = { ...structuredClone(defaultPortalContent), supportUrl: "/base-support" };
  const published = { ...base, supportUrl: "/published-support" };
  await observer.connect();
  try {
    await observer.query(`CREATE SCHEMA ${schema}`);
    const scoped = new URL(database);
    scoped.searchParams.set("options", `-c search_path=${schema}`);
    Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATABASE_SSL: "0", STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" });
    await ensureSchema();
    const store = await import("@/services/productStore");
    // Snapshot hydration uses a checked-out client, outside pool.query.
    const calls = t.mock.method(Client.prototype, "query");
    const queriesSince = (start: number) => calls.mock.calls.slice(start)
      .filter(call => call.this !== observer).map(call => String(call.arguments[0]));
    const doc = (id: string, value: unknown) => observer.query(
      `INSERT INTO ${schema}.orm_rows(table_name, id, payload) VALUES ('doc:portalContent', $1, $2::jsonb)`,
      [id, JSON.stringify(value)],
    );
    const removeDoc = (id: string) => observer.query(
      `DELETE FROM ${schema}.orm_rows WHERE table_name='doc:portalContent' AND id=$1`, [id],
    );

    await t.test("an empty store returns defaults without writes", async () => {
      assert.deepEqual(await store.getPortalContent(), defaultPortalContent);
      assert.equal((await observer.query(`SELECT count(*)::int AS count FROM ${schema}.app_files`)).rows[0].count, 0);
      assert.equal((await observer.query(`SELECT count(*)::int AS count FROM ${schema}.orm_rows`)).rows[0].count, 0);
    });

    await store.editProductData(data => { data.portalContent = base; });
    const savedSnapshot = (await observer.query(`SELECT content FROM ${schema}.app_files WHERE path=$1`, [path])).rows[0].content;
    await removeDoc("portalContent");
    await observer.query(`INSERT INTO ${schema}.orm_rows(table_name, id, payload)
      VALUES ('unrelated', 'large-row', jsonb_build_object('id', 'large-row', 'notes', repeat('x', 32768)))`);
    const unrelated = () => observer.query(`SELECT xmin::text, payload->>'id' AS id FROM ${schema}.orm_rows
      WHERE table_name='unrelated' AND id='large-row'`).then(result => result.rows);

    async function readNarrow(expected: typeof base) {
      const start = calls.mock.callCount();
      const before = await unrelated();
      assert.deepEqual(await store.getPortalContent(), expected);
      const queries = queriesSince(start);
      assert.equal(queries.length, 1, queries.join("\n---\n"));
      assert.match(queries[0], /doc:portalContent/);
      assert.doesNotMatch(queries[0], /SELECT table_name, id, payload(?:, study_position)? FROM orm_rows|path LIKE|^\s*(INSERT|UPDATE|DELETE)/i);
      assert.deepEqual(await unrelated(), before);
    }

    await t.test("legacy base and current document each take one scoped SQL read", async () => {
      await readNarrow(base);
      await observer.query("BEGIN");
      try {
        await doc("portalContent", published);
        await readNarrow(base);
        await observer.query("COMMIT");
      } catch (error) {
        await observer.query("ROLLBACK");
        throw error;
      }
      try {
        await readNarrow(published);
      } finally {
        await removeDoc("portalContent");
      }
    });

    await t.test("the CMS write remains visible by independent SQL and the next request", async () => {
      assert.equal((await store.savePortalContent(published)).supportUrl, published.supportUrl);
      const row = await observer.query(`SELECT payload->>'supportUrl' AS url FROM ${schema}.orm_rows
        WHERE table_name='doc:portalContent' AND id='portalContent'`);
      assert.equal(row.rows[0].url, published.supportUrl);
      assert.equal((await store.getPortalContent()).supportUrl, published.supportUrl);
      await removeDoc("portalContent");
    });

    await t.test("legacy document keys keep the aggregate fallback", async () => {
      await doc("historical-key", published);
      const start = calls.mock.callCount();
      assert.equal((await store.getPortalContent()).supportUrl, published.supportUrl);
      assert.ok(queriesSince(start).some(sql => /SELECT table_name, id, payload(?:, study_position)? FROM orm_rows/.test(sql)));
      await removeDoc("historical-key");
    });

    await t.test("unreadable and incomplete snapshots still fail even with a published document", async () => {
      await doc("portalContent", published);
      for (const [content, message] of [["{", "unreadable"], ["{}", "incomplete"]]) {
        await observer.query(`UPDATE ${schema}.app_files SET content=$1 WHERE path=$2`, [content, path]);
        await assert.rejects(store.getPortalContent, new RegExp(`Stored product snapshot is ${message}`));
      }
      await observer.query(`UPDATE ${schema}.app_files SET content=$1 WHERE path=$2`, [savedSnapshot, path]);
      assert.equal((await store.getPortalContent()).supportUrl, published.supportUrl);
    });
  } finally {
    await getPool().end();
    await observer.query(`DROP SCHEMA ${schema} CASCADE`);
    await observer.end();
    process.env = original;
  }
});
