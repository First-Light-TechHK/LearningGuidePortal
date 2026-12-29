import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { NextRequest } from "next/server";
import { GET } from "@/app/api/my-learning/overview/route";
import { POST } from "@/app/api/study/events/route";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { exportProductSnapshot } from "@/repositories/productSnapshotBackup";
import { ensureSchema, getPool } from "@/services/persistence/db";
import { getOverviewDisplay } from "@/services/overviewDisplay";
import { SESSION_COOKIE } from "@/services/productAuth";
import { createSession, getLessonBookmarks, saveLessonBookmark } from "@/services/productStore";
import { openPrivateDatabase } from "./privateDatabase";

test("first lessons across boots keep checkpoint order, learner access and the restorable history", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const admin = await openPrivateDatabase(url);
  const original = { ...process.env };
  const schema = "study_order_" + randomUUID().replaceAll("-", "");
  const restored = schema + "_copy";
  const dir = await mkdtemp(join(tmpdir(), "study-order-"));
  const scoped = (name: string) => {
    const value = new URL(url);
    value.searchParams.set("options", "-c search_path=" + name);
    return value.toString();
  };
  await admin.query("CREATE SCHEMA " + schema + "; CREATE SCHEMA " + restored);
  Object.assign(process.env, {
    DATABASE_URL: scoped(schema), APP_ENV: "DEV", STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", PORTAL_COURSE_SOURCE: "store", AWS_EC2_METADATA_DISABLED: "true",
  });
  const pool = getPool();
  t.after(async () => {
    try {
      await pool.end();
      await admin.query("DROP SCHEMA " + schema + " CASCADE; DROP SCHEMA " + restored + " CASCADE");
    } finally {
      await admin.end();
      process.env = original;
      await rm(dir, { recursive: true, force: true });
    }
  });
  const cli = (name: string, ...args: string[]) => promisify(execFile)(process.execPath,
    ["--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs", ...args],
    { env: { ...process.env, DATABASE_URL: scoped(name) }, timeout: 20000 });
  const boot = () => cli(schema, "scripts/migrate-data.ts", "--apply", "--boot");
  // Snapshot versions before each boot. Only a newly prepended record may
  // need a new position. A rollback or row-count check alone misses rewrites.
  const checkpoint = async (label: string, ...moved: string[]) => {
    const inspect = async () => (await pool.query(`
      SELECT 'base' AS kind, path AS id, xmin::text AS version, NULL AS payload
      FROM app_files WHERE path='learning_guide/product.json'
      UNION ALL
      SELECT table_name,id,
        CASE WHEN table_name='studyRecords' AND payload->>'courseId'=ANY($1::text[]) THEN NULL ELSE xmin::text END,
        encode(sha256(convert_to(payload::text,'UTF8')),'hex')
      FROM orm_rows WHERE table_name IN ('studyRecords','entitlements','studyEvents')
      ORDER BY kind,id`, [moved])).rows;
    const before = await inspect();
    assert.ok(before.some(row => row.kind === "base") && before.some(row => row.kind === "entitlements"));
    await boot();
    const after = await inspect();
    await t.test(label + " keeps the base and unaffected rows intact", () => assert.deepEqual(after, before));
  };
  await ensureSchema();
  const at = "2025-01-01T00:00:00.000Z";
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
  const lessonId = await editProductData(data => {
    const template = data.courses[0];
    const lesson = template.sections[0].lessons[0];
    template.defaultContentLanguage = "en-GB";
    lesson.body = "First paragraph of this synthetic lesson.\n\nAnother paragraph.";
    lesson.mediaByLanguage = undefined;
    lesson.contents = [];
    data.courses = ids.map(id => ({ ...template, id, slug: id, cover: "/portal/course-study.jpg", title: "Course " + id }));
    for (const id of ["learner", "peer"]) data.users.push({
      id, email: id + "@example.test", emailVerifiedAt: at, createdAt: at, passwordHash: null,
      nickname: id, locale: "en-GB", role: "student", status: "active",
    });
    for (const courseId of ids) data.entitlements.push({
      id: "grant-" + courseId, userId: "learner", courseId, scope: "course", scopeId: courseId,
      source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z",
    });
    return template.sections[0].lessons[0].id;
  });
  const reader = (await createSession("learner")).token;
  const peer = (await createSession("peer")).token;
  const open = (courseId: string, token = reader) => POST(new NextRequest("http://localhost/api/study/events", {
    method: "POST", headers: { "Content-Type": "application/json", cookie: SESSION_COOKIE + "=" + token,
      "X-LG-Expected-User": token === reader ? "learner" : "peer" },
    body: JSON.stringify({ courseId, lessonId, learningMode: "text", event: "open", seconds: 0, clientEventId: "open-" + courseId }),
  }));
  const overview = async (token: string) => {
    const response = await GET(new NextRequest("http://localhost/api/my-learning/overview?locale=en-GB",
      { headers: { cookie: SESSION_COOKIE + "=" + token } }));
    assert.equal(response.status, 200);
    const body = await response.json();
    return body.overview.courses.map((row: { courseId: string; entitlement: { id: string; userId: string } }) => {
      assert.equal(row.entitlement?.id, "grant-" + row.courseId);
      assert.equal(row.entitlement?.userId, "learner");
      return row.courseId;
    });
  };
  const courses = (data: { studyRecords: { courseId: string }[] }) => data.studyRecords.map(row => row.courseId);
  const order = async (label: string, live: string[], checkpoint: string[]) => {
    const { rows } = await pool.query(`SELECT payload->>'courseId' AS course, study_position::text AS pos
      FROM orm_rows WHERE table_name='studyRecords' ORDER BY study_position NULLS LAST,id COLLATE "C"`);
    const api = await overview(reader);
    const aggregate = courses(await readProductData());
    const snapshot = await exportProductSnapshot();
    t.diagnostic(JSON.stringify({ label, rows, api, aggregate, snapshot: courses(snapshot) }));
    await t.test(label, () => {
      assert.deepEqual(api, live);
      assert.deepEqual(rows.map(row => row.course), live);
      assert.deepEqual(aggregate, checkpoint);
      assert.deepEqual(courses(snapshot), checkpoint);
      assert.equal(snapshot.studyEvents.length, checkpoint.length);
      assert.ok(snapshot.studyRecords.every(record => record.userId === "learner"));
    });
  };
  const first = async (id: string) => {
    const result = await open(id);
    assert.equal(result.status, 200);
    const record = (await result.json()).record;
    assert.equal(record?.courseId, id);
    assert.equal((await (await open(id)).json()).record.id, record.id);
  };

  async function restore(label: string, expected: string[]) {
    const snapshot = await exportProductSnapshot();
    await admin.query("SET search_path TO " + restored);
    await admin.query(await readFile("db/migrations/009_product_payment_keys.sql", "utf8"));
    const path = join(dir, "backup.json");
    const bytes = JSON.stringify(snapshot);
    await writeFile(path, bytes, { mode: 0o600 });
    const digest = createHash("sha256").update(bytes).digest("hex");
    await cli(restored, "scripts/product-snapshot.ts", "restore", path, digest, "--empty-only");
    await cli(restored, "scripts/product-snapshot.ts", "verify", path, digest);
    const result = await admin.query(`SELECT payload->>'courseId' AS course FROM orm_rows
      WHERE table_name='studyRecords' ORDER BY study_position NULLS LAST,id COLLATE "C"`);
    await admin.query("RESET search_path");
    await t.test(label, () => assert.deepEqual(result.rows.map(row => row.course), expected));
  }

  // Live rows prepend first events. Aggregate recovery keeps the published
  // prefix and appends new rows. A boot commits that order for later readers.
  await first("b");
  await order("empty base before first restart", ["b"], ["b"]);
  await checkpoint("B");
  await order("first boot commits B", ["b"], ["b"]);
  await first("c");
  await order("C is newer than B but cannot precede the saved prefix in a backup", ["c", "b"], ["b", "c"]);
  await pool.query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{updatedAt}',to_jsonb($1::text))
    WHERE table_name='studyRecords'`, [at]);
  await restore("restore uses the acknowledged prefix before the next start", ["b", "c"]);
  await checkpoint("C", "c");
  await order("two starts on an initially empty history", ["b", "c"], ["b", "c"]);
  await t.test("same instant, SSR cards and client sync projection", async () => {
    const display = await getOverviewDisplay("learner", "Local", "en-GB");
    const projected = display.courses.map(c => c.courseId);
    const sync = display.syncCourses?.map(c => c.courseId);
    t.diagnostic(JSON.stringify({ projected, sync }));
    assert.deepEqual(projected, ["b", "c"]);
    assert.deepEqual(sync, ["b", "c"]);
  });
  // Keep this scenario independent of any earlier failure.
  await editProductData(data => {
    data.studyRecords.sort((left, right) => ids.indexOf(left.courseId) - ids.indexOf(right.courseId));
  });
  await first("d");
  await order("new course after a full save", ["d", "b", "c"], ["b", "c", "d"]);
  await checkpoint("D", "d");
  await order("D extends the acknowledged prefix", ["b", "c", "d"], ["b", "c", "d"]);
  await first("e");
  await order("second addition to a nonempty base", ["e", "b", "c", "d"], ["b", "c", "d", "e"]);
  await checkpoint("E", "e");
  await checkpoint("unchanged restart");
  const history = ["b", "c", "d", "e"];
  await order("two starts on published history", history, history);

  const bookmark = async (courseId: string) => {
    const version = (await getLessonBookmarks("learner", courseId)).versions[lessonId].text;
    assert.ok(version);
    await saveLessonBookmark("learner", { courseId, lessonId, mode: "text", language: "en-GB",
      contentId: null, contentVersion: version, expectedLessonRevision: 0, expectedRevision: 0,
      paragraphId: "body:paragraph:0", textOffset: 6, clientEventId: "bookmark-" + courseId });
  };
  // A new first lesson prepends a positioned row. A first bookmark adds
  // an unpositioned one. The next boot must account for both together.
  await first("g");
  await bookmark("h");
  await first("h");
  const mixed = [...history, "g", "h"];
  await order("mixed arrivals", ["g", ...history, "h"], mixed);
  await checkpoint("first lesson and bookmark together", "g", "h");
  await order("mixed arrivals after restart", mixed, mixed);

  // Recovery must keep an unpositioned bookmark without reviving other access.
  await bookmark("f");
  await first("f");
  const all = [...mixed, "f"];
  await order("first bookmark followed by open", all, all);
  await checkpoint("bookmark-first course", "f");
  await order("bookmark-first course after restart", all, all);
  await pool.query(`UPDATE orm_rows SET payload=payload||'{"state":"revoked"}'::jsonb
    WHERE table_name='entitlements' AND id='grant-a'`);
  await pool.query("UPDATE product_row_state SET ordered_rows=false");
  await order("fallback while coverage is unavailable", all, all);
  await boot();
  await order("recovered after losing coverage", all, all);
  assert.equal((await open("b", peer)).status, 403);
  assert.equal((await open("a")).status, 403);
  assert.deepEqual(await overview(peer), []);
  const snapshot = await exportProductSnapshot();
  assert.equal(snapshot.studyEvents.length, all.length);
  assert.equal(snapshot.entitlements.find(item => item.id === "grant-a")?.state, "revoked");

  await first("i");
  await checkpoint("first lesson after a bookmark", "i", "f");
  const settled = [...all, "i"];
  await order("first lesson after a bookmark is committed", settled, settled);
  await t.test("a full edit removing a bookmark-only delta can restore the same file bytes", async () => {
    const content = async () => (await pool.query(
      "SELECT content FROM app_files WHERE path='learning_guide/product.json'")).rows[0].content;
    await editProductData(() => {});
    const initial = await content();
    await bookmark("j");
    await boot();
    await editProductData(data => {
      assert.ok(data.studyRecords.some(row => row.courseId === "j"));
      data.studyRecords = data.studyRecords.filter(row => row.courseId !== "j");
    });
    assert.ok(initial === await content(), "fixture must restore the original bytes");
    assert.deepEqual(courses(await readProductData()), settled);
    assert.deepEqual(courses(await exportProductSnapshot()), settled);
    await boot();
    assert.deepEqual(await overview(reader), settled);
  });
});
