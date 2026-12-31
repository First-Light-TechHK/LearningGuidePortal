import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl, schemaIsCurrent } from "../../../services/persistence/db";

test("only complete product rows remain eligible after direct and legacy writes", async () => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "row_state_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = scoped.toString();
  try {
    await ensureSchema();
    const pool = getPool();
    assert.equal((await pool.query("SELECT current_schema() AS name")).rows[0].name, schema);
    assert.ok((await pool.query("SELECT to_regclass('product_row_state') AS name")).rows[0].name,
      "bootstrap must install the coverage marker");
    assert.equal(await schemaIsCurrent(), true);
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const marker = async () => (await db.query("SELECT catalogue FROM product_row_state")).rows;
      assert.deepEqual(await marker(), [], "schema creation cannot certify a legacy snapshot");
      await db.query(`INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/product.json','db','{}');
        INSERT INTO orm_rows(table_name,id,payload)
          SELECT name, 'one', '{"id":"one"}'::jsonb FROM unnest(ARRAY[
            'users','sessions','courses','studyRecords','studyEvents','entitlements','orders','plans','subscriptions','notifications','notificationLog','doc:notificationJobState','other'
          ]) AS name;
        INSERT INTO product_row_state(catalogue) VALUES ('{"revision":2}')`);
      assert.equal((await db.query("SELECT ordered_rows FROM product_row_state")).rows[0].ordered_rows, false,
        "a writer predating the ordered projections cannot certify array order");
      assert.equal((await db.query("SELECT notice_rows FROM product_row_state")).rows[0].notice_rows, false);
      const certified = [{ catalogue: { revision: 2 } }];
      await db.query(`INSERT INTO app_files(path,storage) VALUES ('unrelated','db');
        UPDATE app_files SET content='{}' WHERE path='unrelated';
        DELETE FROM app_files WHERE path='unrelated';
        DELETE FROM orm_rows WHERE table_name='other';
        INSERT INTO orm_rows(table_name,id,payload)
          SELECT 'studyRecords', 'two', jsonb_build_object('id','two','userId',s,'courseId',s)
          FROM (SELECT string_agg(i::text, ',') AS s FROM generate_series(1,5000) i) long_key;
        UPDATE orm_rows SET payload=payload || '{"userId":"new-owner","courseId":"other-course"}'::jsonb
          WHERE table_name='studyRecords' AND id='one'`);
      assert.deepEqual(await marker(), certified, "normal row writes and unrelated files preserve coverage");
      for (const sql of [
        "UPDATE app_files SET content='{}'",
        "UPDATE app_files SET path='moved'",
        `DELETE FROM app_files;
          INSERT INTO product_row_state DEFAULT VALUES;
          INSERT INTO app_files(path,storage) VALUES ('learning_guide/product.json','db')`,
        `UPDATE app_files SET path='moved';
          INSERT INTO product_row_state DEFAULT VALUES;
          UPDATE app_files SET path='learning_guide/product.json'`,
        "DELETE FROM app_files",
        "TRUNCATE app_files",
        "TRUNCATE orm_rows",
        ...["users","sessions","courses","studyRecords","studyEvents","entitlements","orders","plans","subscriptions","notifications","notificationLog","doc:notificationJobState"].map(
          name => `DELETE FROM orm_rows WHERE table_name='${name}'`),
        "UPDATE orm_rows SET table_name='other' WHERE table_name='courses'",
        `UPDATE orm_rows SET id='new', payload='{"id":"new"}' WHERE table_name='users'`,
        `UPDATE orm_rows SET payload='{"id":"wrong"}' WHERE table_name='studyEvents'`,
        `INSERT INTO orm_rows VALUES ('studyRecords','3','{"id":3}')`,
        `INSERT INTO orm_rows VALUES ('courses','bad','{}')`,
      ]) {
        await db.query("SAVEPOINT intact");
        await db.query(sql);
        assert.deepEqual(await marker(), [], sql);
        await db.query("ROLLBACK TO intact");
        assert.deepEqual(await marker(), certified, "rolled-back changes preserve coverage");
      }
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
    // A state row left over from before a disabled trigger cannot be trusted
    // once the migration repairs the installation.
    await pool.query("INSERT INTO product_row_state DEFAULT VALUES");
    await pool.query("ALTER TABLE orm_rows DISABLE TRIGGER product_rows_changed");
    assert.equal(await schemaIsCurrent(), false, "disabled invalidation is unsafe");
    const ddl = readFileSync("db/migrations/034_product_row_state.sql", "utf8");
    await pool.query(ddl);
    assert.equal((await pool.query("SELECT * FROM product_row_state")).rowCount, 0);
    await pool.query(ddl);
    assert.equal(await schemaIsCurrent(), true);
    // An earlier bootstrap used the same trigger name, but failed to
    // invalidate a missing portal document before returning defaults.
    await pool.query(`CREATE OR REPLACE TRIGGER product_rows_removed AFTER DELETE ON orm_rows
      FOR EACH ROW WHEN (OLD.table_name IN ('users','sessions','courses','studyRecords','studyEvents','entitlements'))
      EXECUTE FUNCTION invalidate_product_row_state()`);
    assert.equal(await schemaIsCurrent(), false, "old document coverage must be repaired");
    await pool.query(ddl);
    assert.equal(await schemaIsCurrent(), true);
  } finally {
    await getPool().end();
    process.env.DATABASE_URL = url;
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
  }
});
