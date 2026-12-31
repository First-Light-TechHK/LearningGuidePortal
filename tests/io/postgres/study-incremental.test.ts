import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { readLearningView } from "@/repositories/learnerReads";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { getCourseLearningModeSelection, recordStudyEvent, saveCourseLearningMode } from "@/services/productStore";

test("learning mode and progress use only the learner's rows and survive aggregate edits", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "study_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c default_transaction_isolation=repeatable\\ read");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  const sent = () => [...sockets].reduce((n, socket) => n + socket.bytesWritten, 0);
  connections.subscribe(track);
  try {
    await ensureSchema();
    const course = defaultData().courses[0], courseId = course.id;
    const [first, second] = course.sections[0].lessons;
    const at = "2025-01-01T00:00:00Z";
    const unrelated = "x".repeat(256 * 1024);
    const input = { userId: "a", courseId, lessonId: first.id, learningMode: "text", event: "text_progress",
      seconds: 12, clientEventId: "progress" } as const;
    await editProductData(data => {
      data.courses = [course, { ...course, id: "other", slug: "other" }];
      data.conversations.push({ id: "other", userId: "b", courseId, lessonId: first.id, mode: "lecture", updatedAt: at,
        messages: [{ role: "user", content: unrelated, createdAt: at }] });
      for (const userId of ["a", "b", "visitor"]) {
        data.users.push({ id: userId, nickname: userId, role: "student", status: "active", locale: "en-GB",
          email: null, passwordHash: null, emailVerifiedAt: null, createdAt: at });
        if (userId === "visitor") continue;
        for (const row of data.courses) data.entitlements.push({ id: userId + row.id, userId, courseId: row.id,
          state: "active", source: "purchase", scope: "course", scopeId: row.id, validTo: "2099-01-01T00:00:00Z" });
      }
      data.studyRecords.push({ id: "existing", userId: "a", courseId, accessContext: "entitled", startedAt: at,
        updatedAt: at, currentLessonId: null, totalSeconds: 7, progress: 0, completedAt: null });
      // Same time, opposite ID order. No saved cursor, so the last appended event wins.
      for (const [id, lesson] of [["z", first], ["a", second]] as const) {
        data.studyEvents.push({ ...input, id, clientEventId: id, lessonId: lesson.id, accessContext: "entitled", createdAt: at });
      }
    });
    const snapshot = async () => (await query("SELECT xmin::text FROM app_files WHERE path='learning_guide/product.json'")).rows[0].xmin;
    const request = { signal: new AbortController().signal, expected: { entitled: 0 } };

    await t.test("mode, revision and recovered cursor commit together without loading unrelated history", async () => {
      const before = await snapshot(), start = received();
      const choose = () => saveCourseLearningMode("a", courseId, "text", first.id, "entitled", undefined, "en-GB", request);
      const choices = await Promise.allSettled([choose(), choose()]);
      const success = choices.find(item => item.status === "fulfilled");
      assert.ok(success && success.status === "fulfilled");
      assert.equal(success.value.position?.lessonId, second.id);
      assert.deepEqual(choices.flatMap(item => item.status === "rejected" ? [item.reason.code] : []), ["stale_mode"]);
      assert.equal((await getCourseLearningModeSelection("a", courseId)).preferredMode, "text");
      assert.ok(received() - start < unrelated.length, "mode read/write must not transfer another learner's conversation");
      assert.equal(await snapshot(), before);
      await assert.rejects(saveCourseLearningMode("a", courseId, "text", first.id, "preview"), { code: "access_changed" });
      await assert.rejects(saveCourseLearningMode("a", courseId, "text", first.id, "entitled", undefined, "en-GB",
        { signal: AbortSignal.abort() }), { code: "request_expired" });
    });

    await t.test("one event updates the record once and a retry performs no write", async () => {
      const before = await snapshot(), start = received();
      const record = await recordStudyEvent(input);
      assert.equal(record?.totalSeconds, 19);
      const versions = async () => (await query("SELECT table_name,id,xmin::text FROM orm_rows ORDER BY table_name,id")).rows;
      const saved = await versions();
      assert.equal((await recordStudyEvent(input))?.totalSeconds, 19);
      assert.deepEqual(await versions(), saved);
      assert.ok(received() - start < unrelated.length, "progress must not load the aggregate");
      assert.equal(await snapshot(), before);
      assert.equal(await recordStudyEvent({ ...input, courseId: "other" }), null);
    });

    await t.test("the same event ID is independent across users and unique across simultaneous courses", async () => {
      const before = await snapshot();
      const results = await Promise.all([courseId, "other"].map(id => recordStudyEvent({ ...input, userId: "b", courseId: id })));
      assert.equal(results.filter(Boolean).length, 1);
      assert.equal(await snapshot(), before);
      const data = await readProductData();
      assert.equal(data.studyRecords.filter(item => item.userId === "b").length, 1);
      assert.equal(data.studyEvents.filter(item => item.userId === "b").length, 1);
    });

    await t.test("preview never produces paid progress or permits a private lesson", async () => {
      const visitor = { ...input, userId: "visitor" };
      assert.equal(await recordStudyEvent(visitor, "preview"), null);
      await assert.rejects(recordStudyEvent({ ...visitor, lessonId: second.id }, "preview"), /preview range/);
      await assert.rejects(recordStudyEvent(visitor), /access is required/);
      await saveCourseLearningMode("visitor", courseId, "text", first.id, "preview");
      assert.equal((await getCourseLearningModeSelection("visitor", courseId)).preferredMode, "text");
    });

    await t.test("an intervening aggregate edit keeps appended order, never promotes preview and sees the mode", async () => {
      await editProductData(data => { data.users.find(user => user.id === "b")!.nickname = "B"; });
      const data = await readProductData();
      assert.deepEqual(data.studyEvents.filter(item => item.userId === "a").map(item => item.clientEventId), ["z", "a", "progress"]);
      assert.equal(data.users.find(user => user.id === "a")?.courseLearningModeRevisions?.[courseId]?.entitled, 1);
      assert.ok(data.studyRecords.some(item => item.id === "existing" && item.selectedMode === "text" && item.totalSeconds === 19));
      assert.ok(!data.studyRecords.some(item => item.userId === "visitor"));
      assert.ok(!data.studyEvents.some(item => item.userId === "visitor"));
      assert.equal((await recordStudyEvent(input))?.totalSeconds, 19);
    });

    await t.test("row-only events keep append order after a physical rewrite and an aggregate save", async () => {
      const before = await snapshot();
      const keys = ["tail-1", "tail-2"];
      for (const clientEventId of keys) await recordStudyEvent({ ...input, event: "open", seconds: 0, clientEventId });
      assert.equal(await snapshot(), before);
      // A tied timestamp must not let a later physical update change the winner.
      for (const key of [...keys].reverse()) {
        await query("UPDATE orm_rows SET payload=jsonb_set(payload,'{createdAt}',to_jsonb($2::text)) " +
          "WHERE table_name='studyEvents' AND payload->>'clientEventId'=$1", [key, at]);
      }
      const tail = (data: { studyEvents: { userId: string; clientEventId: string }[] }) =>
        data.studyEvents.filter(event => event.userId === "a").slice(-2).map(event => event.clientEventId);
      assert.deepEqual(tail(await readLearningView("a")), keys);
      assert.deepEqual(tail(await readProductData()), keys);
      await editProductData(data => { data.users.find(user => user.id === "b")!.nickname = "B2"; });
      assert.deepEqual(tail(await readProductData()), keys);
    });

    await t.test("simultaneous mode changes in different courses keep both user revisions", async () => {
      const before = await snapshot();
      await Promise.all([courseId, "other"].map(id => saveCourseLearningMode("a", id, "text", first.id, "entitled")));
      assert.equal(await snapshot(), before);
      const data = await readProductData();
      const versions = data.users.find(user => user.id === "a")?.courseLearningModeRevisions;
      assert.equal(versions?.[courseId]?.entitled, 2);
      assert.equal(versions?.other?.entitled, 1);
      assert.ok(!data.studyRecords.some(item => item.userId === "a" && item.courseId === "other"));
    });

    await t.test("legacy history is reconstructed without inheriting preview seconds", async () => {
      await editProductData(data => {
        data.studyRecords.push({ id: "mixed", userId: "a", courseId: "other", accessContext: "preview", startedAt: at,
          updatedAt: at, currentLessonId: null, totalSeconds: 900, progress: 0, completedAt: null });
        const old = { ...input, courseId: "other", createdAt: at };
        data.studyEvents.push({ ...old, id: "legacy", clientEventId: "old", seconds: 11 },
          { ...old, id: "trial", clientEventId: "trial", accessContext: "preview", seconds: 900 });
      });
      const record = await recordStudyEvent({ ...input, courseId: "other", clientEventId: "after-upgrade" });
      assert.equal(record?.totalSeconds, 23);
      assert.equal(record?.id, "mixed");
      assert.equal(record?.accessContext, "entitled");
    });

    await t.test("expired grants retain aggregate order and a revoked grant denies even a replay", async () => {
      await editProductData(data => {
        const current = data.entitlements.find(item => item.userId === "a" && item.courseId === courseId)!;
        data.entitlements.unshift({ ...current, id: "expired-first", validTo: at });
      });
      await saveCourseLearningMode("a", courseId, "text", first.id, "entitled");
      assert.equal((await readProductData()).entitlements.find(item => item.id === "expired-first")?.state, "expired");
      await editProductData(data => {
        for (const grant of data.entitlements) if (grant.userId === "a" && grant.courseId === courseId) grant.state = "revoked";
      });
      await assert.rejects(recordStudyEvent(input), /access is required/);
      await assert.rejects(saveCourseLearningMode("a", courseId, "text", first.id, "entitled"), { code: "access_changed" });
      assert.equal((await getCourseLearningModeSelection("a", courseId)).preferredMode, null);
    });

    await t.test("progress and completion use the relevant lesson without transferring the whole course history", async () => {
      const userId = "history", filler = "x".repeat(1024), count = 512;
      const future = "2099-01-01T00:00:00Z";
      await editProductData(data => {
        data.users.push({ id: userId, nickname: userId, role: "student", status: "active", locale: "en-GB",
          email: null, passwordHash: null, emailVerifiedAt: null, createdAt: at });
        data.entitlements.push({ id: "history-grant", userId, courseId, state: "active", source: "purchase",
          scope: "course", scopeId: courseId, validTo: future });
        data.studyRecords.push({ id: "history-record", userId, courseId, accessContext: "entitled", startedAt: at,
          updatedAt: at, currentLessonId: first.id, totalSeconds: 40, progress: 0, completedAt: null });
        const prior = { ...input, userId, accessContext: "entitled", createdAt: at, seconds: 0 } as const;
        data.studyEvents.push({ ...prior, id: "done", clientEventId: "done", event: "complete", seconds: 40 });
        for (let i = 0; i < count; i++) {
          data.studyEvents.push({ ...prior, id: "padding-" + i, clientEventId: filler + i, event: "open" });
        }
        // Append order wins over clocks. Opens never advance the activity clock.
        data.studyEvents.push(
          { ...prior, id: "old", clientEventId: "old-clock", createdAt: future },
          { ...prior, id: "latest", clientEventId: "latest" },
          { ...prior, id: "reopen", clientEventId: "reopen", event: "open", createdAt: future },
          { ...prior, id: "next", clientEventId: "next", lessonId: second.id, createdAt: future },
          { ...prior, id: "back", clientEventId: "back", lessonId: second.id, event: "open" });
      });
      const before = await snapshot(), start = received();
      const post = (lessonId: string, event: "text_progress" | "complete") =>
        recordStudyEvent({ ...input, userId, lessonId, event, clientEventId: lessonId + "-" + event });
      assert.equal((await post(first.id, "text_progress"))?.totalSeconds, 52);
      assert.equal((await post(second.id, "text_progress"))?.totalSeconds, 52, "future last activity caps the increment at zero");
      assert.equal((await post(first.id, "complete"))?.totalSeconds, 52, "a much earlier completion still counts");
      assert.equal((await post(second.id, "complete"))?.totalSeconds, 64, "completion belongs to one lesson");
      const bytes = received() - start;
      t.diagnostic("Four progress commands received " + bytes + " bytes");
      assert.ok(bytes < count * filler.length / 2, "responses must stay below half the fixture's historical ID bytes");
      assert.equal(await snapshot(), before);
    });

    await t.test("progress sends only changed fields and leaves old checkpoints intact", async t => {
      const checkpoints = Object.fromEntries(Array.from({ length: 1024 }, (_, index) => ["retired-" + index, {
        text: { mode: "text", contentId: null, contentVersion: "previous-edition", revision: 1, updatedAt: at,
          lpNumber: "1.1", clientEventId: "saved-" + index, paragraphId: "body:paragraph:0", textOffset: index },
      }]));
      await query(`UPDATE orm_rows SET payload=payload || jsonb_build_object('lessonBookmarks',$1::jsonb,'highestProgress',93)
        WHERE table_name='studyRecords' AND id='history-record'`, [checkpoints]);
      const snapshotBefore = await snapshot(), start = sent();
      const result = await recordStudyEvent({ ...input, userId: "history", lessonId: second.id,
        event: "open", seconds: 0, clientEventId: "with-checkpoints" });
      const bytes = sent() - start;
      const stored = (await admin.query(`SELECT payload FROM ${schema}.orm_rows
        WHERE table_name='studyRecords' AND id='history-record'`)).rows[0].payload;
      assert.equal(result?.currentLessonId, second.id);
      assert.equal(stored.totalSeconds, 64);
      assert.equal(stored.currentLessonId, second.id);
      assert.equal("highestProgress" in stored, false, "the old derived field is removed");
      assert.deepEqual(stored.lessonBookmarks, checkpoints);
      assert.equal(await snapshot(), snapshotBefore);
      t.diagnostic("Progress command sent " + bytes + " PostgreSQL bytes");
      assert.ok(bytes < JSON.stringify(checkpoints).length / 2, "progress must not send old checkpoints back to PostgreSQL");
    });

    await t.test("a course command does not load direct grants for unrelated courses", async t => {
      const marker = "unrelated-" + "x".repeat(1024);
      const grants = Array.from({ length: 512 }, (_, index) => ({
        id: "unrelated-grant-" + index, userId: "b", courseId, scope: "course", scopeId: marker + index,
        source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z",
      }));
      for (const grant of grants) {
        await query("INSERT INTO orm_rows (table_name,id,payload) VALUES ('entitlements',$1,$2)", [grant.id, grant]);
      }
      // With explicit course scope, scopeId takes precedence over the legacy courseId.
      await query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{courseId}','"old-key"')
        WHERE table_name='entitlements' AND id=$1`, ["b" + courseId]);
      const snapshotBefore = await snapshot(), start = received();
      const result = await recordStudyEvent({ ...input, userId: "b", event: "open", seconds: 0, clientEventId: "matched-scope" });
      const bytes = received() - start;
      assert.equal(result?.courseId, courseId);
      assert.equal(await snapshot(), snapshotBefore);
      t.diagnostic("Course command received " + bytes + " PostgreSQL bytes");
      assert.ok(bytes < grants.length * marker.length / 2, "other direct grants must remain in PostgreSQL");
    });

    await t.test("a cross-course event stored only in a legacy document still prevents replay", async () => {
      const data = await readProductData();
      const event = { ...input, userId: "b", courseId: "other", id: "doc", createdAt: at, clientEventId: "doc-event", accessContext: "entitled" };
      await query("INSERT INTO orm_rows (table_name,id,payload) VALUES ('doc:studyEvents','studyEvents',$1)",
        [JSON.stringify([...data.studyEvents, event])]);
      await recordStudyEvent({ ...input, userId: "b", clientEventId: "doc-event" });
      const events = (await readProductData()).studyEvents.filter(row => row.clientEventId === "doc-event");
      assert.deepEqual(events.map(row => row.id), ["doc"]);
      const replay = await query("SELECT id FROM orm_rows WHERE table_name='studyEvents' AND id <> 'doc' AND payload->>'clientEventId'='doc-event'");
      assert.equal(replay.rowCount, 0);
    });
  } finally {
    connections.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
