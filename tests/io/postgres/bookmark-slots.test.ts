import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import type { LessonBookmarkInput } from "@/contracts/lesson-bookmark";
import { readIndexedBookmark, writeIndexedBookmark } from "@/repositories/bookmarkRows";
import { editProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, schemaIsCurrent } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { getLearningDashboard, getLessonBookmarks, readLessonSession, saveLessonBookmark } from "@/services/productStore";

test("relational lesson bookmarks retain the established product and compatibility semantics", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "bookmark_slots_" + randomUUID().replaceAll("-", "");
  const previousEnv = { ...process.env };
  const control = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path = " + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c default_transaction_isolation=repeatable\\ read");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", PORTAL_COURSE_SOURCE: "store" });
  try {
    await ensureSchema();
    const course = defaultData().courses[0];
    const courseId = course.id;
    const [first, second] = course.sections[0].lessons;
    const lessonId = first.id;
    course.defaultContentLanguage = "en-GB";
    first.mediaByLanguage = undefined;
    first.body = "First paragraph of this synthetic lesson.\n\nAnother paragraph.";
    first.contents = [{ id: "clip", title: "Fixture video", type: "video", mode: "lecture", url: "/fixture.mp4", nodes: [] }];
    second.body = "Second synthetic lesson.\n\nAnother second paragraph.";
    second.mediaByLanguage = undefined;
    second.contents = [];
    const translatedId = "translated-fixture";
    const english = { ...first.contents[0], id: "clip-english", url: "/english-fixture.mp4" };
    const chinese = { ...first.contents[0], id: "clip-chinese", url: "/chinese-fixture.mp4" };
    course.sections[0].lessons.push({ ...first, id: translatedId, body: "", contents: [english],
      mediaByLanguage: { "en-GB": { contents: [english], durationSeconds: 30 }, "zh-CN": { contents: [chinese], durationSeconds: 30 } } });
    const at = "2025-01-01T00:00:00.000Z";
    await editProductData(data => {
      data.courses = [course, { ...course, id: "other-course", slug: "other-course" }];
      for (const userId of ["learner", "other"]) {
        data.users.push({ id: userId, nickname: userId, email: null, passwordHash: null, emailVerifiedAt: null,
          createdAt: at, locale: "en-GB", role: "student", status: "active" });
        for (const c of data.courses) data.entitlements.push({ id: userId + "-" + c.id, userId, courseId: c.id,
          scope: "course", scopeId: c.id, state: "active", source: "purchase", validTo: "2099-01-01T00:00:00.000Z" });
      }
    });
    const versions = (await getLessonBookmarks("learner", courseId)).versions;
    assert.ok(versions[lessonId].video && versions[lessonId].text && versions[second.id].text);
    const text: LessonBookmarkInput = { courseId, lessonId, mode: "text", language: "zh-CN",
      contentId: null, contentVersion: versions[lessonId].text, expectedLessonRevision: 0, expectedRevision: 0,
      paragraphId: "body:paragraph:0", textOffset: 6, clientEventId: "first-text" };
    const video: LessonBookmarkInput = { courseId, lessonId, mode: "video", language: "en-GB",
      contentId: "clip", contentVersion: versions[lessonId].video, expectedLessonRevision: 1, expectedRevision: 0,
      positionMs: 1234, clientEventId: "first-video" };
    const document = async () => (await control.query(`SELECT xmin::text AS xmin FROM app_files
      WHERE path='learning_guide/product.json'`)).rows[0].xmin;
    const record = async (user: string, key = courseId) => (await control.query(`SELECT id, payload, xmin::text AS xmin
      FROM orm_rows WHERE table_name='studyRecords' AND payload->>'userId'=$1 AND payload->>'courseId'=$2`, [user, key])).rows[0];
    const positions = async (user: string, key = courseId) => (await control.query(`SELECT s.language, s.lesson_id,
      s.mode, s.revision::int, s.bookmark AS position, s.xmin::text AS xmin FROM lesson_bookmark_slots s
      JOIN orm_rows r ON (r.table_name,r.id)=(s.record_table,s.record_id)
      WHERE r.payload->>'userId'=$1 AND r.payload->>'courseId'=$2 ORDER BY s.language,s.lesson_id,s.mode`, [user, key])).rows;
    // This disposable schema has already been bootstrapped through 067.
    // Recreate the pre-043 transition before exercising the fallback writer.
    assert.equal((await control.query("SELECT 1 FROM lesson_bookmark_slots")).rowCount, 0);
    await control.query("DROP TRIGGER study_owner_bookmark_slots ON study_record_keys; " +
      "DROP TRIGGER sync_lesson_bookmark_slots ON orm_rows; DROP TABLE lesson_bookmark_slots");
    assert.equal((await control.query("SELECT to_regclass('lesson_bookmark_slots') AS slots")).rows[0].slots, null);
    const existingDoc = await document();
    const b = await saveLessonBookmark("other", text);
    assert.notEqual(await document(), existingDoc, "pre-043 save goes through the compatibility writer");
    const ddl = await readFile("db/migrations/resume/043_lesson_bookmark_slots.sql", "utf8");
    await control.query(ddl);
    const backfilled = await positions("other");
    assert.equal(backfilled.length, 1);
    assert.deepEqual(backfilled[0].position, b);
    await control.query(ddl);
    assert.deepEqual(await positions("other"), backfilled, "repeat migration preserves existing row versions");

    await control.query(await readFile("db/migrations/resume/067_bookmark_record_owner.sql", "utf8"));
    assert.deepEqual(await positions("other"), backfilled, "owner promotion preserves backfilled positions");
    // Replaying 067 restores the legacy trigger even if the newer function exists.
    assert.equal(await schemaIsCurrent(), false);
    const ownerLookup = await readFile("db/migrations/071_bookmark_owner_lookup.sql", "utf8");
    await control.query(ownerLookup);
    await control.query(ownerLookup);
    assert.equal(await schemaIsCurrent(), true);
    assert.deepEqual(await positions("other"), backfilled, "owner lookup upgrade leaves existing slots unchanged");

    await t.test("first study writes stay local and an owner-only repair restores the exact bookmark", async sub => {
      await control.query("BEGIN");
      try {
        const insert = async (id: string, userId?: string, revision?: number) => {
          const maps = revision === undefined ? undefined : {
            "en-GB": { [lessonId]: { text: { mode: "text", revision, textOffset: revision } } },
          };
          await control.query("INSERT INTO orm_rows(table_name,id,payload) VALUES('studyRecords',$1,$2::jsonb)",
            [id, { id, userId, courseId, lessonBookmarksByLanguage: maps }]);
        };
        const firstId = "record-\u00e9", secondId = "record-e\u0301";
        await insert(firstId, "peer-a", 7);
        await insert(secondId, undefined, 11);
        const slots = async () => (await control.query(`
          SELECT record_id, language, lesson_id, mode, revision::int, bookmark FROM lesson_bookmark_slots
          WHERE record_id COLLATE "C" IN ($1,$2) ORDER BY revision`, [firstId, secondId])).rows;
        const expected = (record_id: string, revision: number) => ({
          record_id, language: "en-GB", lesson_id: lessonId, mode: "text", revision,
          bookmark: { mode: "text", revision, textOffset: revision },
        });
        assert.deepEqual(await slots(), [expected(firstId, 7)]);
        // 043 skips unchanged maps. Only the newly created owner can restore the second slot.
        await control.query(`UPDATE orm_rows SET payload=payload || '{"userId":"peer-b"}'::jsonb
          WHERE table_name='studyRecords' AND id=$1`, [secondId]);
        assert.deepEqual(await slots(), [expected(firstId, 7), expected(secondId, 11)]);
        assert.deepEqual((await control.query(`SELECT record_id,user_id FROM study_record_keys
          WHERE course_id=$1 AND user_id IN ('peer-a','peer-b') ORDER BY user_id`, [courseId])).rows,
          [{ record_id: firstId, user_id: "peer-a" }, { record_id: secondId, user_id: "peer-b" }]);

        // Count heap tuples visited by the actual trigger chain, not elapsed time or a specific plan.
        const reads = async () => Number((await control.query(`
          SELECT seq_tup_read + idx_tup_fetch AS n FROM pg_stat_xact_user_tables
          WHERE relid='orm_rows'::regclass`)).rows[0].n);
        const measure = async (label: string) => {
          await control.query("ANALYZE orm_rows");
          const before = await reads();
          await insert(label + "-empty", label + "-reader");
          const middle = await reads();
          await insert(label + "-saved", label + "-writer", 1);
          const after = await reads();
          return [middle - before, after - middle];
        };
        const small = await measure("small");
        const peers = 1024;
        await control.query(`INSERT INTO orm_rows(table_name,id,payload)
          SELECT 'studyRecords','peer-'||i,
            jsonb_build_object('id','peer-'||i,'userId','peer-'||i,'courseId',$1::text)
          FROM generate_series(1,$2::int) i`, [courseId, peers]);
        const large = await measure("large");
        sub.diagnostic(JSON.stringify({ peers, small, large }));
        const before = await reads();
        assert.equal((await control.query("SELECT payload FROM orm_rows WHERE table_name='studyRecords' AND id=$1",
          [firstId])).rowCount, 1);
        assert.ok(await reads() > before, "transaction tuple counters must be active");
        assert.ok(large.every((n, i) => n >= 0 && n < small[i] + peers / 4), "first write visited unrelated study records");
        assert.deepEqual(await positions("other"), backfilled);
      } finally {
        await control.query("ROLLBACK");
      }
    });

    await t.test("first keyed save, fallback language, unchanged replay and conflicts", async () => {
      const before = await document();
      const a = await saveLessonBookmark("learner", text);
      assert.equal(a.revision, 1);
      assert.equal(a.language, "en-GB");
      assert.equal(a.textOffset, 6);
      const committed = await positions("learner");
      assert.equal(committed.length, 1);
      assert.deepEqual(committed[0].position, a);
      const r = await record("learner");
      assert.deepEqual(r.payload.lessonBookmarksByLanguage["en-GB"][lessonId].text, a);
      assert.deepEqual((await getLessonBookmarks("learner", courseId, "zh-CN")).bookmarks[lessonId], { text: a });
      assert.deepEqual(await saveLessonBookmark("learner", { ...text, language: "en-GB" }), a);
      await assert.rejects(saveLessonBookmark("learner", { ...text, textOffset: 7 }), { code: "event_conflict", status: 409 });
      await assert.rejects(saveLessonBookmark("learner", { ...video, expectedLessonRevision: 0 }), { code: "stale_bookmark", status: 409 });
      await assert.rejects(saveLessonBookmark("learner", { ...video, contentVersion: "published-later" }), { code: "content_changed", status: 409 });
      assert.deepEqual(await positions("learner"), committed);
      assert.deepEqual(await record("learner"), r);
      assert.deepEqual(await positions("other"), backfilled);
      assert.equal(await document(), before);
    });

    await t.test("an indexed read and an unchanged replay each use a single pool checkout", async () => {
      const before = await positions("learner");
      const pool = getPool();
      let acquisitions = 0;
      const acquired = () => { acquisitions++; };
      pool.on("acquire", acquired);
      try {
        const view = await readIndexedBookmark("learner", courseId);
        assert.deepEqual(view?.studyRecords[0].lessonBookmarksByLanguage?.["en-GB"]?.[lessonId]?.text, before[0].position);
        assert.equal(acquisitions, 1);
        acquisitions = 0;
        const replay = await writeIndexedBookmark("learner", courseId, lessonId, state => {
          const bookmark = state.studyRecords[0].lessonBookmarksByLanguage?.["en-GB"]?.[lessonId]?.text;
          return bookmark ? { bookmark } : undefined;
        });
        assert.deepEqual(replay, before[0].position);
        assert.equal(acquisitions, 1);
      } finally {
        pool.off("acquire", acquired);
      }
      assert.deepEqual(await positions("learner"), before);
    });

    await t.test("bookmark GET reads the installed slot instead of the compatibility payload", async () => {
      const parent = await record("learner");
      const before = (await positions("learner"))[0].position;
      const setOffset = (offset: number) => control.query(`UPDATE lesson_bookmark_slots
        SET bookmark=jsonb_set(bookmark, '{textOffset}', to_jsonb($2::int))
        WHERE record_id=$1 AND language='en-GB' AND lesson_id=$3 AND mode='text'`, [parent.id, offset, lessonId]);
      await setOffset(19);
      try {
        assert.equal((await positions("learner"))[0].position.textOffset, 19);
        assert.deepEqual(await record("learner"), parent);
        assert.equal((await getLessonBookmarks("learner", courseId)).bookmarks[lessonId].text?.textOffset, 19);
      } finally {
        await setOffset(before.textOffset);
      }
    });

    await t.test("two modes contend on the same lesson revision and retain the other mode", async () => {
      const before = await document();
      await saveLessonBookmark("learner", video);
      const requests = [
        { ...text, clientEventId: "text-race", expectedRevision: 1, expectedLessonRevision: 2, textOffset: 31 },
        { ...video, clientEventId: "video-race", expectedRevision: 1, expectedLessonRevision: 2, positionMs: 5678 },
      ];
      const results = await Promise.allSettled(requests.map(input => saveLessonBookmark("learner", input)));
      const accepted = results.filter(result => result.status === "fulfilled");
      const rejected = results.filter(result => result.status === "rejected");
      assert.equal(accepted.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, "stale_bookmark");
      const rows = await positions("learner");
      assert.deepEqual(rows.map(row => row.revision).sort(), [1, 2]);
      assert.equal(rows.find(row => row.mode === accepted[0].value.mode)?.position.clientEventId, accepted[0].value.clientEventId);
      assert.equal(await document(), before);
    });

    await t.test("a slot for an unrelated lesson or learner neither changes nor blocks this save", async () => {
      const before = await positions("learner");
      const beforeOther = await positions("other");
      const snapshot = await document();
      const blocker = await getPool().connect();
      let timer: NodeJS.Timeout | undefined;
      let saving: Promise<unknown> | undefined;
      try {
        await blocker.query("BEGIN");
        await blocker.query(`SELECT s.record_id FROM lesson_bookmark_slots s JOIN orm_rows r
          ON (r.table_name,r.id) = (s.record_table,s.record_id) WHERE s.lesson_id=$1 FOR UPDATE OF s`, [lessonId]);
        saving = saveLessonBookmark("learner", { ...text, lessonId: second.id,
          contentVersion: versions[second.id].text!, clientEventId: "independent-lesson" });
        await Promise.race([saving, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Another slot blocked a different lesson")), 3000);
        })]);
      } finally {
        clearTimeout(timer);
        await blocker.query("ROLLBACK");
        blocker.release();
        await saving;
      }
      const rows = await positions("learner");
      assert.equal(rows.find(row => row.lesson_id === second.id)?.position.clientEventId, "independent-lesson");
      assert.deepEqual(rows.filter(row => row.lesson_id === lessonId), before);
      assert.deepEqual(await positions("other"), beforeOther);
      assert.equal(await document(), snapshot);
      const session = await readLessonSession(courseId, "learner", "zh-CN", second.id);
      assert.equal(session.status, "available");
      assert.equal(session.status === "available" && session.bookmarkSnapshot?.bookmarks[second.id]?.text?.clientEventId, "independent-lesson");
      const overview = await getLearningDashboard("learner", "zh-CN");
      assert.equal(overview.cardRecords.get(courseId)?.lastViewedByLanguage?.["en-GB"]?.lessonId, second.id);
    });

    await t.test("published translations of the same lesson keep independent revisions", async () => {
      const snapshot = await document();
      const before = await positions("learner");
      const [en, zh] = await Promise.all([
        getLessonBookmarks("learner", courseId, "en-GB"), getLessonBookmarks("learner", courseId, "zh-CN"),
      ]);
      assert.notEqual(en.versions[translatedId].video, zh.versions[translatedId].video);
      const save = async (language: "en-GB" | "zh-CN", contentId: string, contentVersion: string, positionMs: number) =>
        saveLessonBookmark("learner", { courseId, lessonId: translatedId, mode: "video", language, contentId,
          contentVersion, positionMs, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "localized-" + language });
      const [savedEn, savedZh] = await Promise.all([
        save("en-GB", english.id, en.versions[translatedId].video!, 1100),
        save("zh-CN", chinese.id, zh.versions[translatedId].video!, 2200),
      ]);
      const rows = await positions("learner");
      assert.deepEqual(rows.filter(row => row.lesson_id !== translatedId), before);
      assert.deepEqual(rows.filter(row => row.lesson_id === translatedId).map(row => row.position), [savedEn, savedZh]);
      assert.equal(savedEn.revision, 1);
      assert.equal(savedZh.revision, 1);
      assert.deepEqual((await getLessonBookmarks("learner", courseId, "en-GB")).bookmarks[translatedId].video, savedEn);
      assert.deepEqual((await getLessonBookmarks("learner", courseId, "zh-CN")).bookmarks[translatedId].video, savedZh);
      assert.equal(await document(), snapshot);
    });

    await t.test("projection failure rolls back the course summary and allows one successful retry", async () => {
      const before = await record("learner");
      const beforeSlots = await positions("learner");
      const snapshot = await document();
      await control.query(`CREATE FUNCTION fixture_fail_slot() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN IF NEW.bookmark->>'clientEventId'='interrupted' THEN RAISE EXCEPTION 'fixture failure'; END IF;
        RETURN NEW; END $$;
        CREATE TRIGGER fixture_fail_slot BEFORE INSERT OR UPDATE ON lesson_bookmark_slots
          FOR EACH ROW EXECUTE FUNCTION fixture_fail_slot()`);
      const input = { ...text, lessonId: second.id, contentVersion: versions[second.id].text!,
        expectedRevision: 1, expectedLessonRevision: 1, clientEventId: "interrupted", textOffset: 18 };
      try {
        await assert.rejects(saveLessonBookmark("learner", input), /fixture failure/);
        assert.deepEqual(await record("learner"), before);
        assert.deepEqual(await positions("learner"), beforeSlots);
        assert.equal(await document(), snapshot);
      } finally {
        await control.query("DROP TRIGGER fixture_fail_slot ON lesson_bookmark_slots; DROP FUNCTION fixture_fail_slot()");
      }
      assert.equal((await saveLessonBookmark("learner", input)).revision, 2);
      assert.equal(await document(), snapshot);
    });

    await t.test("a legacy study-event document override falls back and synchronizes the slot", async () => {
      const before = await document();
      const original = await positions("other");
      await control.query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:studyEvents','studyEvents','[]'::jsonb)`);
      try {
        const saved = await saveLessonBookmark("other", { ...text, expectedRevision: 1, expectedLessonRevision: 1,
          clientEventId: "doc-fallback", textOffset: 14 });
        assert.equal(saved.revision, 2);
        assert.notEqual(await document(), before);
        assert.notDeepEqual(await positions("other"), original);
        assert.deepEqual((await positions("other"))[0].position, saved);
      } finally {
        await control.query("DELETE FROM orm_rows WHERE table_name='doc:studyEvents' AND id='studyEvents'");
      }
    });

    await t.test("old unlocalized data upgrades on a real save, and aggregate edits see the canonical slots", async () => {
      const legacy = { ...b, language: undefined, clientEventId: "legacy", revision: 7, textOffset: 9 };
      await editProductData(data => data.studyRecords.unshift({
        id: "legacy-record", userId: "other", courseId: "other-course", accessContext: "entitled",
        startedAt: at, updatedAt: at, currentLessonId: lessonId, totalSeconds: 33, progress: 0, completedAt: null,
        lessonBookmarks: { [lessonId]: { text: legacy } },
      }));
      assert.deepEqual(await positions("other", "other-course"), []);
      const old = await getLessonBookmarks("other", "other-course");
      assert.equal(old.bookmarks[lessonId].text?.revision, 7);
      const newer = await saveLessonBookmark("other", { ...text, courseId: "other-course", contentVersion: old.versions[lessonId].text!,
        language: "en-GB", expectedLessonRevision: 7, expectedRevision: 7, clientEventId: "upgrade", textOffset: 11 });
      assert.equal(newer.revision, 8);
      const rows = await positions("other", "other-course");
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0].position, newer);
      assert.equal((await record("other", "other-course")).payload.totalSeconds, 33);
      const before = await positions("learner");
      await editProductData(data => {
        data.entitlements.find(x => x.id === "learner-" + courseId)!.validTo = at;
      });
      const snapshot = await document();
      await assert.rejects(getLessonBookmarks("learner", courseId), { code: "forbidden", status: 403 });
      await assert.rejects(saveLessonBookmark("learner", text), { code: "forbidden", status: 403 });
      assert.equal(await document(), snapshot);
      await editProductData(data => { data.entitlements.find(x => x.id === "learner-" + courseId)!.state = "revoked"; });
      await assert.rejects(getLessonBookmarks("learner", courseId), { code: "forbidden", status: 403 });
      await assert.rejects(saveLessonBookmark("learner", text), { code: "forbidden", status: 403 });
      assert.deepEqual(await positions("learner"), before);
      assert.deepEqual(await positions("other", "other-course"), rows);
    });
  } finally {
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = previousEnv;
  }
});
