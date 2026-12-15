import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { dataMigrations } from "@/db/data-migrations";
import { readBookmarkView, readProfile, readUserDisplayNames } from "@/repositories/learnerReads";
import { postgresSsl, ensureSchema, getPool, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { ensureProductData, getLessonBookmarks, getUserById } from "@/services/productStore";
import { lessonBookmarkSnapshot } from "@/services/lessonBookmarkPolicy";

test("profile and bookmark entry points preserve ORM precedence and isolate other learners", async () => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "read_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await client.connect();
  await client.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  try {
    await ensureSchema();
    const data = defaultData();
    const course = data.courses[0], courseId = course.id;
    const grant = { id: "g", userId: "a", state: "active", courseId, scope: "course", scopeId: courseId, validTo: "2099-05-15T00:00:00Z" };
    const record = { id: "r", userId: "a", courseId, totalSeconds: 25 };
    const fixture = { ...data, users: [{ id: "a", nickname: "old" }, { id: "b", nickname: "private", email: "irrelevant@example.test" }, { id: "blank" }],
      entitlements: [grant, { ...grant, id: "gb", userId: "b" }],
      studyRecords: [record, { ...record, id: "rb", userId: "b" }],
      conversations: [{ id: "irrelevant", content: "x".repeat(1024 * 1024) }] };
    await query("INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/product.json','db',$1)", [JSON.stringify(fixture)]);
    assert.equal(await readProfile("a"), undefined);
    assert.equal(await readUserDisplayNames(["a", "blank"]), undefined);
    assert.equal(await readBookmarkView("a", courseId), undefined);
    await query("INSERT INTO data_migrations (id) SELECT unnest($1::text[])", [dataMigrations.map(m => m.id)]);
    const overlay = async <T extends { id: string }>(table: string, row: T) =>
      query("INSERT INTO orm_rows(table_name,id,payload) VALUES ($1,$2,$3) ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload",
        [table, row.id, JSON.stringify(row)]);
    const changed = { id: "a", nickname: "updated", areasOfInterest: [] };
    await overlay("users", changed);
    await overlay("studyRecords", { ...record, totalSeconds: 50 });
    assert.deepEqual(await readProfile("a"), changed);
    assert.equal(await readProfile("absent"), null);
    assert.deepEqual(await readUserDisplayNames(["a", "a", "absent", "blank"]), new Map([["a", "updated"], ["blank", ""]]));
    const view = await readBookmarkView("a", courseId);
    assert.ok(view);
    assert.equal(view.entitlements.length, 1);
    assert.equal(view.studyRecords.length, 1);
    assert.equal(view.studyRecords[0].totalSeconds, 50);
    assert.equal("conversations" in view, false);
    assert.ok(JSON.stringify(view).length < 100_000);
    const aggregate = await ensureProductData();
    assert.deepEqual(await getUserById("a"), aggregate.users.find(u => u.id === "a"));
    assert.deepEqual(await getLessonBookmarks("a", courseId),
      lessonBookmarkSnapshot(aggregate.courses[0], aggregate.studyRecords[0]));
    await overlay("entitlements", { ...grant, userId: "b" });
    await assert.rejects(getLessonBookmarks("a", courseId), { status: 403 });
    await overlay("courses", { ...course, adminHidden: true });
    assert.equal(await readBookmarkView("a", courseId), undefined);
    await query("UPDATE app_files SET content=$1 WHERE path='learning_guide/product.json'", [
      JSON.stringify({ ...fixture, users: [...fixture.users, { id: 42, nickname: "numeric legacy user" }] })
    ]);
    assert.equal(await readProfile("42"), undefined);
    assert.equal(await getUserById("42"), null);
    assert.equal(await readUserDisplayNames(["a", "42"]), undefined, "numeric ID must not become a string match");
    assert.deepEqual(await readUserDisplayNames(["a"]), new Map([["a", "updated"]]));
    await query("UPDATE app_files SET content=$1 WHERE path='learning_guide/product.json'", [
      JSON.stringify({ ...fixture, users: [...fixture.users, { id: "blank", nickname: "later duplicate" }] })
    ]);
    assert.deepEqual(await readUserDisplayNames([]), new Map());
    assert.equal(await readUserDisplayNames(["a", "blank"]), undefined, "ambiguous data keeps the single-user compatibility path");
    assert.equal((await getUserById("blank"))?.nickname, undefined);
    await query("UPDATE orm_rows SET payload=to_jsonb(payload::text) WHERE table_name='users'");
    assert.equal(await readProfile("a"), undefined);
    assert.equal((await getUserById("a"))?.nickname, "updated");
    assert.equal(await readUserDisplayNames(["a", "blank"]), undefined);
    await query("DROP TABLE data_migrations");
    await assert.rejects(readUserDisplayNames(["a"]), { code: "42P01" });
  } finally {
    await getPool().end();
    await client.query("DROP SCHEMA " + schema + " CASCADE");
    await client.end();
    process.env = original;
  }
});
