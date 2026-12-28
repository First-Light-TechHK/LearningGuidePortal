import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { readCourseView, readIndexedCourseView, readStoreCourseGrants } from "@/repositories/courseLearnerRows";
import { getCourseLearningModeSelection, getLessonBookmarks, getPortalContent, listPlans,
  checkEntitlement, findVisibleCourse, getCoursePage, getProductCourse, publicFirstLesson, readLessonSession,
  recordStudyEvent } from "@/services/productStore";

test("course detail reads leave clean snapshots alone and still settle due access", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "course_page_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=3000");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local",
    STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store", PAYMENT_MODE: "demo" });
  try {
    await ensureSchema();
    const course = defaultData().courses[0], courseId = course.id;
    const lessonId = course.sections[0].lessons[1].id;
    course.titlesByLanguage = { "zh-CN": "合成课程" };
    const past = "2020-01-01T00:00:00Z", future = "2099-01-01T00:00:00Z";
    const subscription = { courseId, source: "purchase", scope: "course", scopeId: courseId, planId: "epicureanism-pc-6",
      validFrom: past, cancelAtPeriodEnd: false, state: "active", validTo: future } as const;
    const grant = { courseId, source: "purchase", scope: "course", scopeId: courseId, state: "active", validTo: future } as const;
    const versions = async () => (await query(`SELECT path AS key, xmin::text FROM app_files UNION ALL
      SELECT table_name || ':' || id, xmin::text FROM orm_rows ORDER BY 1`)).rows;
    await editProductData(data => {
      data.courses = [course];
      for (const id of ["reader", "other"]) data.users.push({ id, nickname: id, role: "student", status: "active",
        locale: "en-GB", email: null, passwordHash: null, emailVerifiedAt: null, createdAt: past });
      data.entitlements.push({ ...grant, userId: "reader", id: "access" });
      data.subscriptions.push({ ...subscription, userId: "reader", id: "paid" });
    });
    await recordStudyEvent({ userId: "reader", courseId, lessonId, event: "open", seconds: 0, clientEventId: "opened" });

    await t.test("live access reads current progress without waiting behind the aggregate writer", async () => {
      const before = await versions();
      const lock = await getPool().connect();
      let pending: ReturnType<typeof getCoursePage> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT pg_advisory_xact_lock(719301, 1)");
        pending = getCoursePage(courseId, "reader");
        const page = await Promise.race([pending, new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("clean page waited for the product write lock")), 4000);
        })]);
        assert.equal(page.accessState, "active");
        assert.equal(page.cta, "continue_learning");
        assert.equal(page.actionLessonId, lessonId);
        assert.equal(page.syllabus.find(row => row.lessonId === lessonId)?.access, "entitled");
      } finally {
        clearTimeout(timer);
        await lock.query("ROLLBACK");
        lock.release();
        await pending?.catch(() => undefined);
      }
      assert.equal((await getCoursePage(courseId, "other")).syllabus.find(row => row.lessonId === lessonId)?.access, "locked");
      assert.deepEqual(await versions(), before);
    });

    await t.test("visitor, student, slug and grant lookups stay readable while the snapshot file is locked", async () => {
      const expected = await getProductCourse(courseId);
      assert.ok(expected);
      const plans = await listPlans();
      assert.ok(plans.length);
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        assert.deepEqual(await getProductCourse(course.slug), expected);
        assert.equal((await getCoursePage(course.slug)).pageState, "available");
        assert.equal((await getCoursePage(course.slug, "reader")).cta, "continue_learning");
        assert.equal(await getProductCourse("missing-course"), null);
        assert.deepEqual(await listPlans(), plans);
        const local = await getCoursePage(course.slug, undefined, "zh-CN");
        assert.equal(local.identity?.title, "合成课程");
        assert.equal(local.syllabus.find(row => row.lessonId === lessonId)?.access, "locked");
        assert.equal((await checkEntitlement("reader", courseId)).allowed, true);
        assert.equal((await checkEntitlement("other", courseId)).allowed, false);
        assert.deepEqual((await readStoreCourseGrants("reader", courseId))?.courses[0].sections, []);
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    await t.test("a local detail in a mixed catalogue renders mode and bookmarks without reloading the snapshot", async () => {
      const expected = await getCourseLearningModeSelection("reader", courseId);
      const position = await getLessonBookmarks("reader", courseId);
      const portal = await getPortalContent();
      process.env.PORTAL_COURSE_SOURCE = "admin";
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        assert.deepEqual(await getPortalContent(), portal);
        assert.deepEqual(await getCourseLearningModeSelection("reader", courseId), expected);
        assert.deepEqual(await getLessonBookmarks("reader", courseId), position);
      } finally {
        await admin.query("ROLLBACK");
        process.env.PORTAL_COURSE_SOURCE = "store";
      }
    });

    await t.test("the public lesson entry uses the live owner grant and leaves the snapshot alone", async () => {
      const preview = publicFirstLesson(course);
      assert.ok(preview);
      const before = await versions();
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        const guest = await readLessonSession(course.slug, undefined, "zh-CN", undefined, { entryLesson: "public" });
        assert.ok(guest.status === "available" && !guest.entitled);
        assert.equal(publicFirstLesson(guest.course)?.id, preview.id);
        assert.equal(guest.course.titlesByLanguage?.["zh-CN"], "合成课程");
        assert.equal(guest.bookmarkSnapshot, undefined);
        const other = await readLessonSession(course.slug, "other", "en-GB", preview.id);
        assert.ok(other.status === "available" && !other.entitled);
        assert.equal(other.completion, undefined);
        const reader = await readLessonSession(course.slug, "reader", "en-GB", preview.id);
        assert.ok(reader.status === "available" && reader.entitled);
        assert.equal(reader.course.id, courseId);
        assert.ok(reader.bookmarkSnapshot);
      } finally {
        await admin.query("ROLLBACK");
      }
      assert.deepEqual(await versions(), before);
    });

    await t.test("the local entitlement route requires canonical IDs and retains the first covering grant", async () => {
      const alias = "reader-route-alias";
      const trial = { ...grant, userId: "reader", id: "first-trial", source: "trial", device: "mobile",
        validTo: "2098-01-01T00:00:00Z" } as const;
      await editProductData(data => {
        data.courses[0].slug = alias;
        data.entitlements.unshift(trial);
      });
      try {
        const before = await versions();
        assert.deepEqual(await checkEntitlement("reader", courseId), {
          allowed: true, source: "trial", device: "mobile", validTo: trial.validTo,
        });
        assert.equal((await checkEntitlement("reader", alias)).allowed, false);
        assert.equal((await getCoursePage(alias, "reader")).cta, "continue_learning");
        assert.deepEqual(await versions(), before);
      } finally {
        await editProductData(data => {
          data.courses[0].slug = course.slug;
          data.entitlements = data.entitlements.filter(row => row.id !== trial.id);
        });
      }
    });

    await t.test("an unrelated legacy timestamp does not put every reader on the writer queue", async () => {
      await editProductData(data => {
        data.entitlements.push({ ...grant, id: "foreign", userId: "other", validTo: "2099-09-03T00:00:00+08:00" });
        data.subscriptions.push({ ...subscription, id: "undated", userId: "other", validTo: "unknown" });
      });
      const lock = await getPool().connect();
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT pg_advisory_xact_lock(719301, 1)");
        assert.equal((await getCoursePage(courseId, "reader")).cta, "continue_learning");
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
    });

    await t.test("only a signed-in read settles all learners' due grants and subscriptions", async () => {
      await editProductData(data => {
        data.entitlements.push({ ...grant, id: "old", userId: "other", validTo: "2020-01-01T14:30:00+02:00" });
        for (const state of ["active", "grace", "cancel_at_period_end", "trial_canceled"] as const) {
          data.subscriptions.push({ ...subscription, id: state, userId: "other", state, validTo: past });
        }
      });
      const before = await versions();
      await getCoursePage(courseId);
      assert.deepEqual(await versions(), before);
      assert.equal((await getCoursePage(courseId, "reader")).accessState, "active");
      const changed = (await versions()).filter(row => !before.some(previous => previous.key === row.key && previous.xmin === row.xmin));
      assert.deepEqual(changed.map(row => row.key).sort(), [
        "entitlements:old", "subscriptions:active", "subscriptions:cancel_at_period_end", "subscriptions:grace"
      ], "only due rows are rewritten, without touching the file or unrelated billing rows");
      const after = await readProductData();
      assert.equal(after.entitlements.find(row => row.id === "old")?.state, "expired");
      assert.deepEqual(after.subscriptions.filter(row => row.userId === "other").map(row => row.state),
        ["active", "expired", "expired", "expired", "trial_canceled"]);
    });

    await t.test("a renewal committed while the sweep waits wins over the stale observation", async () => {
      await editProductData(data => { data.entitlements.find(row => row.id === "access")!.validTo = past; });
      const lock = await getPool().connect();
      let pending: ReturnType<typeof getCoursePage> | undefined;
      let committed = false;
      try {
        await lock.query("BEGIN");
        await lock.query("SELECT pg_advisory_xact_lock(719301, 1)");
        pending = getCoursePage(courseId, "reader");
        const deadline = Date.now() + 5000;
        while (!(await lock.query(`SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
          AND pg_backend_pid()=ANY(pg_blocking_pids(pid))) AS waiting`)).rows[0].waiting) {
          assert.ok(Date.now() < deadline, "expiry did not wait for the writer");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        await lock.query("UPDATE orm_rows SET payload=jsonb_set(payload, '{validTo}', to_jsonb($1::text)) WHERE table_name='entitlements' AND id='access'", [future]);
        await lock.query("COMMIT");
        committed = true;
        assert.equal((await pending).cta, "continue_learning");
        assert.equal((await readProductData()).entitlements.find(row => row.id === "access")?.validTo, future);
      } finally {
        if (!committed) await lock.query("ROLLBACK");
        lock.release();
        await pending?.catch(() => undefined);
      }
    });

    await t.test("an invalid date rejected during access resolution is still retired", async () => {
      await editProductData(data => { data.entitlements.find(row => row.id === "access")!.validTo = "invalid"; });
      const before = await versions();
      const page = await getCoursePage(courseId, "reader");
      assert.deepEqual((await versions()).filter(row => !before.some(prev => prev.key === row.key && prev.xmin === row.xmin))
        .map(row => row.key), ["entitlements:access"]);
      assert.equal(page.syllabus.find(row => row.lessonId === lessonId)?.access, "locked");
      assert.equal((await readProductData()).entitlements.find(row => row.id === "access")?.state, "expired");
    });

    await t.test("at the exact deadline an entitlement check rejects before cleanup writes", async t => {
      const end = "2031-04-16T12:00:00.123Z";
      await editProductData(data => {
        Object.assign(data.entitlements.find(row => row.id === "access")!, { state: "active", validTo: end });
        Object.assign(data.subscriptions.find(row => row.id === "paid")!, { state: "active", validTo: end });
        data.entitlements.push({ ...grant, id: "unrelated-deadline", userId: "other" });
      });
      const stored = () => admin.query<{ id: string; state: string }>(`SELECT id, payload->>'state' AS state
        FROM ${schema}.orm_rows WHERE id IN ('access','paid','unrelated-deadline') ORDER BY id`).then(result => result.rows);
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(end) - 1 });
      try {
        assert.equal((await checkEntitlement("reader", courseId)).allowed, true);
        assert.equal((await getCoursePage(courseId, "reader")).cta, "continue_learning");
        t.mock.timers.setTime(Date.parse(end));
        assert.equal((await checkEntitlement("reader", courseId)).allowed, false);
        assert.deepEqual((await stored()).map(row => row.state), ["active", "active", "active"]);
        const page = await getCoursePage(courseId, "reader");
        assert.equal(page.accessState, "expired");
        assert.equal(page.syllabus.find(row => row.lessonId === lessonId)?.access, "locked");
        assert.deepEqual((await stored()).map(row => row.state), ["expired", "expired", "active"]);
      } finally {
        t.mock.timers.reset();
      }
    });

    await t.test("the expiry probe carries one past UTC deadline plus exact legacy decisions", async t => {
      const at = "2031-04-16T12:00:00.500Z";
      const dates = [
        "2031-04-13T00:00:00.000Z", "2031-04-14T00:00:00.000Z", "2031-04-15T00:00:00.000Z",
        "2031-04-16T12:00:00.501Z", "2031-04-16T12:00:00.500Z",
        "2031-04-16T13:00:00.500+01:00", "2031-04-16T13:00:00.501+01:00", "invalid",
      ];
      await editProductData(data => {
        data.entitlements.push(...dates.map((validTo, index) => ({ ...grant, validTo, id: `probe-${index}`, userId: "other" })));
      });
      t.mock.timers.enable({ apis: ["Date"], now: Date.parse(at) });
      try {
        const view = await readIndexedCourseView("reader", courseId);
        assert.ok(view?.expiryCandidates);
        assert.equal(view.expiryCandidates.filter(value =>
          dates.slice(0, 3).includes(value)).length, 1, "one earlier canonical value suffices to schedule cleanup");
        assert.ok(view.expiryCandidates.includes(dates[4]));
        await getCoursePage(courseId, "reader");
        const { rows } = await admin.query<{ id: string; state: string }>(`SELECT id, payload->>'state' AS state
          FROM ${schema}.orm_rows WHERE id LIKE 'probe-%' ORDER BY id`);
        assert.equal(rows.length, dates.length);
        assert.deepEqual(rows.map(row => row.state),
          dates.map(value => Date.parse(value) <= Date.parse(at) ? "expired" : "active"));
      } finally {
        t.mock.timers.reset();
      }
    });

    await t.test("a stored course missing its category cannot grant paid European Humanities access", async () => {
      await editProductData(data => {
        delete data.courses[0].category;
        data.entitlements.push({ ...grant, scope: "category", scopeId: "European Humanities", userId: "reader", id: "category" });
      });
      const page = await getCoursePage(courseId, "reader");
      assert.equal(page.syllabus.find(row => row.lessonId === lessonId)?.access, "locked");
      assert.equal((await checkEntitlement("reader", courseId)).allowed, false);
      await assert.rejects(getLessonBookmarks("reader", courseId), { code: "forbidden" });
    });

    await t.test("lookup preserves alias conflicts and Admin tombstones outside the exact route", async () => {
      const local = { ...course, id: "local", slug: "old-name" };
      const tombstone = { ...course, id: "retired", slug: "retired-name", status: "archived" as const,
        origin: "admin" as const, adminCourseId: "withdrawn", adminConflictedId: "local",
        description: "Unrelated retired course body ".repeat(10000),
        archivedSections: course.sections };
      await editProductData(data => {
        data.courses.push(local, tombstone, { ...course, id: "a", slug: "shared" }, { ...course, id: "b", slug: "shared" },
          { ...course, id: "independent", slug: "a" });
      });
      const { courses: candidates } = await readCourseView(local.slug);
      const shadow = candidates.find(row => row.id === tombstone.id);
      assert.ok(shadow, "the alias must still be shadowed");
      assert.deepEqual(shadow.sections, []);
      assert.equal(shadow.archivedSections, undefined);
      assert.equal(shadow.description, undefined);
      assert.deepEqual(candidates.find(row => row.id === local.id)?.sections, local.sections);
      assert.equal(findVisibleCourse(candidates, local.slug, true), null);
      assert.equal(findVisibleCourse(candidates, local.slug, false)?.id, local.id);
      assert.equal(await getProductCourse("shared"), null);
      assert.equal((await getProductCourse("a"))?.id, "a");
    });

    await t.test("a shared route keeps Hidden access tied to the canonical course’s own history", async () => {
      const slug = "historic-hidden-alias";
      const hiddenLesson = "hidden-lesson";
      const detail = {
        id: "hidden-upstream", slug, category: "Science", title: "Hidden publication", liveStatus: "HIDDEN" as const,
        publishedVersionId: "hidden-v1", lessonCount: 1, defaultContentLanguage: "en-GB",
        sections: [{ id: "hidden-section", title: "Section", lessons: [{ id: hiddenLesson, title: "Lesson",
          contents: [{ id: "hidden-point", type: "text", mode: "lecture", html: "<p>Enrolled material</p>", nodes: [] }] }] }],
      };
      const canonical = toProductCourseDetail(detail, past, {
        ...course, id: "hidden-canonical", origin: "admin", adminCourseId: detail.id,
      });
      const local = { ...course, id: "same-slug-local", slug };
      const shadowOnly = { ...canonical, id: "additional-shadow", slug: "retired-shadow", status: "archived" as const,
        adminCourseId: "retired-upstream", adminConflictedId: local.id };
      await editProductData(data => {
        data.courses.push(local, canonical, shadowOnly);
        for (const userId of ["reader", "other"]) {
          data.entitlements.push({ id: `hidden-wide-${userId}`, userId, courseId: "*", scope: "everything", scopeId: "*",
            state: "active", source: "purchase", validTo: future });
          for (const id of userId === "reader" ? [local.id, shadowOnly.id, canonical.id] : [local.id, shadowOnly.id]) {
            data.studyRecords.push({ id: `hidden-record-${userId}-${id}`, userId, courseId: id,
              accessContext: "entitled", currentLessonId: hiddenLesson, startedAt: past, updatedAt: past,
              totalSeconds: 4, progress: 0, completedAt: null });
            data.studyEvents.push({ id: `hidden-event-${userId}-${id}`, userId, courseId: id, lessonId: hiddenLesson,
              event: "complete", accessContext: "entitled", seconds: 4, clientEventId: `hidden-complete-${id}`, createdAt: past });
          }
        }
      });
      const indexed = await readIndexedCourseView("reader", slug, undefined, false);
      assert.ok(indexed);
      assert.equal(indexed.courses.some(item => item.id === shadowOnly.id), true);
      for (const history of [indexed.studyRecords, indexed.studyEvents]) {
        assert.deepEqual(history.map(item => item.courseId).sort(), [canonical.id, local.id].sort());
      }
      assert.equal(findVisibleCourse(indexed.courses, slug, true), null);
      assert.equal(findVisibleCourse(indexed.courses, slug, true, true)?.id, canonical.id);

      const originalFetch = globalThis.fetch;
      const source = process.env.PORTAL_COURSE_SOURCE;
      const origin = process.env.ADMIN_PORTAL_BASE_URL;
      const apiToken = process.env.ADMIN_PORTAL_API_TOKEN;
      const details: string[] = [];
      Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://course-page.invalid",
        ADMIN_PORTAL_API_TOKEN: "hidden-fixture" });
      const expectedDetail = `https://course-page.invalid/api/portal/v1/courses/${detail.id}?audience=enrolled`;
      globalThis.fetch = async input => {
        details.push(String(input));
        assert.equal(String(input), expectedDetail);
        return Response.json({ success: true, data: detail });
      };
      try {
        assert.equal((await readLessonSession(slug, "other", "en-GB", hiddenLesson)).status, "missing");
        assert.equal((await readLessonSession(slug, undefined, "en-GB", hiddenLesson)).status, "missing");
        assert.deepEqual(details, []);
        const enrolled = await readLessonSession(slug, "reader", "en-GB", hiddenLesson);
        assert.ok(enrolled.status === "available" && enrolled.entitled);
        assert.equal(enrolled.course.id, canonical.id);
        assert.deepEqual(enrolled.completion?.completedLessonIds, [hiddenLesson]);
        assert.deepEqual(details, [expectedDetail]);
      } finally {
        globalThis.fetch = originalFetch;
        for (const [key, value] of Object.entries({ PORTAL_COURSE_SOURCE: source, ADMIN_PORTAL_BASE_URL: origin,
          ADMIN_PORTAL_API_TOKEN: apiToken })) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
