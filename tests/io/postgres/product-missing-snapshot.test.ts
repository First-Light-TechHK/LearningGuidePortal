import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { getPortalContent } from "@/services/productStore";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("a missing product file is a cold start only without product rows or documents", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "missing_snapshot_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres" });
  try {
    await ensureSchema();
    assert.equal((await query("SELECT current_schema() AS name")).rows[0].name, schema);
    const file = async () => (await query("SELECT 1 FROM app_files WHERE path='learning_guide/product.json'")).rowCount;
    const rows = async () => (await query("SELECT table_name,id,xmin::text FROM orm_rows ORDER BY 1,2")).rows;
    const refuseReseed = async () => {
      const before = await rows();
      let entered = false;
      await assert.rejects(editProductData(() => { entered = true; }), /Stored product snapshot is missing/);
      assert.equal(entered, false);
      await assert.rejects(readProductData(), /Stored product snapshot is missing/);
      assert.equal(await file(), 0);
      assert.deepEqual(await rows(), before);
    };

    await t.test("queries and failed first commands leave an empty store empty", async () => {
      assert.equal((await readProductData()).version, 1);
      await assert.rejects(editProductData(() => { throw new Error("rejected"); }), /rejected/);
      assert.equal(await file(), 0);
      assert.deepEqual(await rows(), []);
    });

    await t.test("the first commit works and a later missing file cannot erase a newer checkpoint", async () => {
      await editProductData(() => undefined);
      assert.equal(await file(), 1);
      const checkpoint = { id: "mine", userId: "learner", courseId: "course",
        lessonBookmarksByLanguage: { "en-GB": { lesson: { text: { revision: 3 } } } } };
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('studyRecords','mine',$1)", [checkpoint]);
      await query("UPDATE app_files SET path='moved' WHERE path='learning_guide/product.json'");
      await refuseReseed();
      await query("UPDATE app_files SET path='learning_guide/product.json' WHERE path='moved'");
      await editProductData(() => undefined);
      assert.deepEqual((await readProductData()).studyRecords.find(row => row.id === "mine"), checkpoint);
    });

    await t.test("dashboard labels do not wait for the full product file and preserve legacy content", async () => {
      const readWhileLocked = async () => {
        await admin.query("BEGIN");
        try {
          await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
          return await getPortalContent();
        } finally {
          await admin.query("ROLLBACK");
        }
      };
      const initial = await getPortalContent();
      assert.deepEqual(await readWhileLocked(), initial);
      const custom = { ...initial, supportUrl: "https://help.example.test" };
      await editProductData(data => { data.portalContent = custom; });
      assert.deepEqual(await readWhileLocked(), custom);
      await query("DELETE FROM orm_rows WHERE table_name='doc:portalContent'");
      assert.deepEqual(await getPortalContent(), custom, "removing an overlay must expose the file version");
    });

    for (const table of ["studyRecords", "doc:studyRecords", "doc:portalContent", "doc:paymentSettings"]) {
      await t.test("a lone " + table + " survives missing-file recovery", async () => {
        await query("TRUNCATE app_files, orm_rows");
        await query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ($1,'only','{"id":"only"}')`, [table]);
        await refuseReseed();
      });
    }
  } finally {
    await getPool().end();
    process.env = original;
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
