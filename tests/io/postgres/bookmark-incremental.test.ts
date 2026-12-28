import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { getLessonBookmarks, saveLessonBookmark } from "@/services/productStore";

test("PostgreSQL bookmark writes preserve the product snapshot and other learners", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "bookmark_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  // A server can default to a transaction-wide snapshot, including time spent waiting for a writer.
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c default_transaction_isolation=repeatable\\ read");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  connections.subscribe(track);
  try {
    await ensureSchema();
    const course = defaultData().courses[0], courseId = course.id;
    const lesson = course.sections[0].lessons[0], lessonId = lesson.id;
    lesson.contents = [{ id: "clip", title: "Clip", type: "video", mode: "lecture", nodes: [], url: "/clip.mp4" }];
    const at = "2025-01-01T00:00:00Z";
    const unrelated = "x".repeat(256 * 1024);
    await editProductData(data => {
      data.courses = [course];
      data.conversations.push({ id: "other", userId: "b", courseId, lessonId, mode: "lecture", updatedAt: at,
        messages: [{ role: "user", content: unrelated, createdAt: at }] });
      for (const userId of ["a", "b"]) {
        data.users.push({ id: userId, nickname: userId, role: "student", status: "active", locale: "en-GB",
          email: null, passwordHash: null, emailVerifiedAt: null, createdAt: at });
        data.entitlements.push({ id: "grant-" + userId, userId, courseId, state: "active", source: "purchase",
          scope: "course", scopeId: courseId, validTo: "2099-05-15T00:00:00Z" });
      }
      data.studyRecords.push({ id: "existing", userId: "a", courseId, accessContext: "entitled", startedAt: at,
        updatedAt: at, currentLessonId: lessonId, totalSeconds: 7, progress: 0, completedAt: null });
    });
    // The overlay is newer than the snapshot. Saving a position must keep the learner's time.
    await query(`UPDATE orm_rows SET payload=jsonb_set(payload, '{totalSeconds}', '42')
      WHERE table_name='studyRecords' AND id='existing'`);
    const read = async (user: string) => (await getLessonBookmarks(user, courseId)).bookmarks[lessonId];
    const versions = (await getLessonBookmarks("a", courseId)).versions[lessonId];
    assert.ok(versions.text && versions.video);
    const base = { courseId, lessonId, language: "en-GB", expectedLessonRevision: 0, expectedRevision: 0 };
    const text = { ...base, mode: "text", contentId: null, contentVersion: versions.text,
      paragraphId: "body:paragraph:0", textOffset: 3, clientEventId: "text" };
    const video = { ...base, mode: "video", contentId: "clip", contentVersion: versions.video,
      positionMs: 12345, clientEventId: "video" };
    // xmin changes even if an UPDATE writes the very same bytes.
    const revisions = async (exceptUser = "") => (await query(`
      SELECT 'file' AS kind, path AS id, xmin::text AS version FROM app_files
      UNION ALL SELECT table_name, id, xmin::text FROM orm_rows
        WHERE table_name <> 'studyRecords' OR payload->>'userId' IS DISTINCT FROM $1
      ORDER BY 1, 2`, [exceptUser])).rows;

    await t.test("an existing row retains newer progress and an exact retry performs no write", async () => {
      const before = await revisions("a");
      const saved = await saveLessonBookmark("a", text);
      assert.equal(saved.revision, 1);
      assert.deepEqual(await read("a"), { text: saved });
      assert.equal(await read("b"), undefined);
      assert.equal((await readProductData()).studyRecords.find(r => r.id === "existing")?.totalSeconds, 42);
      const after = await revisions();
      assert.deepEqual(await saveLessonBookmark("a", text), saved);
      await assert.rejects(saveLessonBookmark("a", { ...text, textOffset: 4 }), { code: "event_conflict", status: 409 });
      await assert.rejects(saveLessonBookmark("a", video), { code: "stale_bookmark", status: 409 });
      await assert.rejects(saveLessonBookmark("a", { ...video, contentVersion: "old" }), { code: "content_changed", status: 409 });
      assert.deepEqual(await revisions("a"), before);
      assert.deepEqual(await revisions(), after);
    });

    await t.test("only one simultaneous first save wins, isolated from the other learner", async () => {
      const before = await revisions("b");
      await Promise.all([query("SELECT 1"), query("SELECT 1")]);
      const attempts = await Promise.allSettled([text, video].map(body => saveLessonBookmark("b", body)));
      const winners = attempts.filter(result => result.status === "fulfilled");
      const losers = attempts.filter(result => result.status === "rejected");
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      assert.equal(losers[0].reason.code, "stale_bookmark");
      assert.equal(losers[0].reason.status, 409);
      const saved = winners[0].value;
      assert.equal(saved.revision, 1);
      assert.deepEqual(await read("b"), { [saved.mode]: saved });
      assert.equal((await readProductData()).studyRecords.filter(r => r.userId === "b" && r.courseId === courseId).length, 1);
      assert.deepEqual(await revisions("b"), before);
    });

    let other = await read("b");
    await t.test("saving a video position does not transfer unrelated history to the application", async t => {
      const start = received();
      const saved = await saveLessonBookmark("a", { ...video, language: "zh-CN", expectedLessonRevision: 1 });
      const bytes = received() - start;
      t.diagnostic(`PostgreSQL bytes received during save: ${bytes}`);
      assert.equal(saved.language, "en-GB"); // No Chinese material for this lesson.
      assert.equal(saved.positionMs, 12345);
      const positions = await read("a");
      assert.equal(positions.text?.textOffset, 3);
      assert.deepEqual(positions.video, saved);
      assert.deepEqual(await read("b"), other);
      assert.ok(bytes > 0 && bytes < unrelated.length, "one save should read less than the unrelated conversation");
    });

    await t.test("an unrelated learner can save while the first learner's row is locked", async () => {
      const blocker = await getPool().connect();
      const pending: Promise<unknown>[] = [];
      let timer: NodeJS.Timeout | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query("SELECT id FROM orm_rows WHERE table_name='studyRecords' AND id='existing' FOR UPDATE");
        pending.push(saveLessonBookmark("a", text));
        // Observe a real wait on this backend before starting another user's save.
        const end = Date.now() + 5000;
        while (!(await blocker.query(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`)).rows[0].waiting) {
          assert.ok(Date.now() < end, "The first save never reached its row");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const update = other.text ? { ...text, textOffset: 4 } : { ...video, positionMs: 23456 };
        const independent = saveLessonBookmark("b", { ...update, clientEventId: "next-b",
          expectedRevision: 1, expectedLessonRevision: 1 });
        pending.push(independent);
        const result = await Promise.race([independent, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("A different learner blocked this save")), 5000);
        })]);
        assert.equal(result.revision, 2);
        other = await read("b");
        assert.deepEqual(other[result.mode], result);
      } finally {
        clearTimeout(timer);
        try { await blocker.query("ROLLBACK"); }
        finally { blocker.release(); }
        await Promise.all(pending);
      }
    });

    await t.test("an earlier expired grant is persisted even when physical row order differs", async () => {
      await editProductData(data => {
        const current = data.entitlements.find(g => g.userId === "a")!;
        data.entitlements.unshift({ ...current, id: "expired-a", validTo: at });
      });
      await saveLessonBookmark("a", text);
      assert.equal((await readProductData()).entitlements.find(g => g.id === "expired-a")?.state, "expired");
    });

    await t.test("one bookmark update does not send other lessons or language tracks back to PostgreSQL", async t => {
      const archived = Object.fromEntries(Array.from({ length: 1024 }, (_, index) => ["retired-" + index, {
        text: { ...text, revision: 1, updatedAt: at, lpNumber: "1.1", clientEventId: "retired-" + index },
      }]));
      await query(`UPDATE orm_rows SET payload=jsonb_set(payload, '{lessonBookmarksByLanguage,en-GB}',
        (payload #> '{lessonBookmarksByLanguage,en-GB}') || $1::jsonb)
        WHERE table_name='studyRecords' AND id='existing'`, [archived]);
      await query(`UPDATE orm_rows SET payload=jsonb_set(payload, '{lessonBookmarksByLanguage,zh-CN}', $1::jsonb)
        WHERE table_name='studyRecords' AND id='existing'`, [{ archived: { text: archived["retired-0"].text } }]);
      const readRecord = async () => (await admin.query(`SELECT payload FROM ${schema}.orm_rows
        WHERE table_name='studyRecords' AND id='existing'`)).rows[0].payload;
      const before = await readRecord();
      const sent = () => [...sockets].reduce((bytes, socket) => bytes + socket.bytesWritten, 0);
      const start = sent();
      const newest = await saveLessonBookmark("a", { ...video, positionMs: 24700, clientEventId: "new-video",
        expectedRevision: 1, expectedLessonRevision: 2 });
      const bytes = sent() - start;
      const after = await readRecord();
      assert.equal(newest.revision, 2);
      assert.deepEqual(after.lessonBookmarksByLanguage, {
        ...before.lessonBookmarksByLanguage,
        "en-GB": { ...before.lessonBookmarksByLanguage["en-GB"], [lessonId]: {
          ...before.lessonBookmarksByLanguage["en-GB"][lessonId], video: newest,
        } },
      });
      assert.deepEqual(await read("a"), { text: before.lessonBookmarksByLanguage["en-GB"][lessonId].text, video: newest });
      t.diagnostic("Bookmark command sent " + bytes + " PostgreSQL bytes");
      assert.ok(bytes < JSON.stringify(archived).length / 2, "a bookmark write must not send unchanged lesson checkpoints");
    });

    await t.test("a later aggregate edit keeps both positions and its revocation blocks further writes", async () => {
      const positions = await read("a");
      await editProductData(data => { data.entitlements.find(g => g.userId === "b")!.state = "revoked"; });
      assert.deepEqual(await read("a"), positions);
      const record = (await readProductData()).studyRecords.find(r => r.userId === "b");
      assert.deepEqual(record?.lessonBookmarksByLanguage?.["en-GB"]?.[lessonId], other);
      const before = await revisions();
      await assert.rejects(saveLessonBookmark("b", text), { code: "forbidden", status: 403 });
      assert.deepEqual(await revisions(), before);
    });
    await t.test("a document-only grant is visible even with complete row coverage", async () => {
      const grants = (await readProductData()).entitlements;
      const extra = { ...grants.find(g => g.id === "grant-a")!, id: "grant-b-extra", userId: "b" };
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:entitlements','entitlements',$1)",
        [JSON.stringify([...grants, extra])]);
      assert.deepEqual(await read("b"), other);
      await query("DELETE FROM orm_rows WHERE table_name='doc:entitlements'");
      await assert.rejects(read("b"), { code: "forbidden", status: 403 });
    });

    await t.test("a legacy empty entitlement document takes precedence over the stored grant", async () => {
      await query("DELETE FROM orm_rows WHERE table_name='entitlements'");
      await query("INSERT INTO orm_rows (table_name, id, payload) VALUES ('doc:entitlements','entitlements','[]')");
      const before = await revisions();
      await assert.rejects(saveLessonBookmark("a", text), { code: "forbidden", status: 403 });
      assert.deepEqual(await revisions(), before);
    });
  } finally {
    connections.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
