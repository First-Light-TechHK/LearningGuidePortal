import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { toProductCourseSummary } from "@/lib/adminCourseAdapter";
import { editProductData } from "@/repositories/productRepository";
import { resetAdminCatalogueForTests } from "@/services/adminCatalogue";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { checkEntitlement, getLessonBookmarks, readLearnerCourse, readLessonSession, saveLessonBookmark } from "@/services/productStore";

test("lesson access verifies the current course and reads only the learner's certified history", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env }, fetch = globalThis.fetch;
  const schema = "access_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((n, socket) => n + socket.bytesRead, 0);
  connections.subscribe(track);
  try {
    await ensureSchema();
    const course = defaultData().courses[0], courseId = course.id, userId = "reader";
    course.slug = "route-alias";
    const [lesson, second] = course.sections[0].lessons;
    const at = "2025-01-01T00:00:00Z", validTo = "2099-01-01T00:00:00Z";
    const unrelated = "x".repeat(256 * 1024);
    const grant = { id: "purchase", userId, courseId, state: "active", source: "purchase", device: "pc", validTo } as const;
    const done = { id: "done", userId, courseId, lessonId: lesson.id, event: "complete", accessContext: "entitled",
      seconds: 8, clientEventId: "complete", createdAt: at } as const;
    await editProductData(data => {
      data.courses = [course];
      data.users.push({ id: userId, nickname: userId, role: "student", status: "active", locale: "en-GB",
        email: null, passwordHash: null, emailVerifiedAt: null, createdAt: at });
      data.conversations.push({ id: "unrelated", userId: "other", courseId, lessonId: lesson.id, mode: "lecture", updatedAt: at,
        messages: [{ role: "user", content: unrelated, createdAt: at }] });
      data.entitlements.push(grant);
      data.studyEvents.push(done);
      data.studyRecords.push({ id: "record", userId, courseId, accessContext: "entitled", startedAt: at, updatedAt: at,
        currentLessonId: lesson.id, selectedMode: "text", totalSeconds: 8, progress: 0, completedAt: null });
    });
    const version = (await getLessonBookmarks(userId, courseId)).versions[lesson.id].text;
    const saved = await saveLessonBookmark(userId, { courseId, lessonId: lesson.id, language: "en-GB", expectedLessonRevision: 0,
      expectedRevision: 0, mode: "text", contentId: null, contentVersion: version, paragraphId: "body:paragraph:0", textOffset: 3, clientEventId: "position" });
    const read = (key = courseId) => readLessonSession(key, userId, "en-GB", lesson.id);
    const withoutSnapshot = async (check: () => Promise<void>) => {
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        await check();
      } finally {
        await admin.query("ROLLBACK");
      }
    };

    await t.test("a signed-in and a guest lesson both resolve the same alias without reading other accounts", () =>
      withoutSnapshot(async () => {
        const guest = await readLessonSession(course.slug, undefined, "en-GB", lesson.id);
        assert.ok(guest.status === "available" && !guest.entitled);
        assert.equal(guest.bookmarkSnapshot, undefined);
        const member = await read(course.slug);
        assert.ok(member.status === "available" && member.entitled);
        assert.deepEqual(member.bookmarkSnapshot?.bookmarks[lesson.id].text, saved);
      }));

    await t.test("local lesson, membership access and grant metadata avoid the unrelated aggregate", async () => {
      const start = received();
      const session = await read();
      assert.ok(session.status === "available" && session.entitled);
      assert.equal(session.preferredMode, "text");
      assert.deepEqual(session.completion?.completedLessonIds, [lesson.id]);
      assert.deepEqual(session.bookmarkSnapshot?.bookmarks[lesson.id].text, saved);
      const access = await readLearnerCourse(courseId, userId);
      assert.ok(access.status === "available" && access.entitled);
      assert.deepEqual(await checkEntitlement(userId, courseId), { allowed: true, source: "purchase", device: "pc", validTo });
      const bytes = received() - start;
      t.diagnostic("Three local access reads received " + bytes + " bytes");
      assert.ok(bytes < unrelated.length);
    });

    await t.test("route aliases do not authorize canonical API reads and preview events stay private", async () => {
      assert.deepEqual(await read(course.slug), await read());
      assert.equal((await readLearnerCourse(course.slug, userId)).status, "missing");
      await editProductData(data => {
        data.studyEvents.push({ ...done, id: "preview", lessonId: second.id, clientEventId: "preview", accessContext: "preview" });
      });
      const session = await read();
      assert.ok(session.status === "available" && session.entitled);
      assert.deepEqual(session.completion?.completedLessonIds, [lesson.id]);
      assert.deepEqual(session.bookmarkSnapshot?.bookmarks[lesson.id].text, saved);
    });

    await t.test("overlapping grants retain original source, device and date even after a physical rewrite", async () => {
      const trial = { ...grant, id: "trial", source: "trial", device: "mobile", validTo: "2098-05-01T00:00:00Z" } as const;
      await editProductData(data => {
        data.studyEvents = [done];
        data.entitlements.unshift(trial);
      });
      await query("UPDATE orm_rows SET updated_at=NOW() WHERE table_name='entitlements' AND id='trial'");
      assert.deepEqual(await checkEntitlement(userId, courseId), { allowed: true, source: "trial", device: trial.device, validTo: trial.validTo });
      await query("DELETE FROM product_row_state");
      const legacy = await read();
      assert.ok(legacy.status === "available" && legacy.entitled);
    });

    const summary = { id: "upstream", slug: "admin-course", title: "Mirror", category: "Science", publishedVersionId: "v1", lessonCount: 1 };
    const mirror = toProductCourseSummary(summary, at);
    const urls: URL[] = [];
    let status = 200, hidden = false, revoke = false;
    globalThis.fetch = async target => {
      const url = new URL(String(target));
      urls.push(url);
      assert.equal(url.href.split("?")[0], "https://projection.invalid/api/portal/v1/courses/upstream");
      if (revoke) await query("UPDATE orm_rows SET payload=payload || '{\"state\":\"revoked\"}'::jsonb WHERE table_name='entitlements' AND id='admin'");
      if (status !== 200) return new Response(null, { status });
      return Response.json({ success: true, data: { ...summary, title: "Live", liveStatus: hidden ? "HIDDEN" : "ONLINE",
        sections: [{ id: "section", lessons: [{ id: "unit", title: "Chapter", isPublic: true, durationSeconds: 120,
          contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] }] }] } });
    };
    Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid", ADMIN_PORTAL_API_TOKEN: "fixture" });
    await editProductData(data => {
      data.courses.push(mirror);
      data.entitlements.push({ ...grant, id: "admin", courseId: mirror.id });
    });
    const current = () => readLearnerCourse(mirror.id, userId, new AbortController().signal);
    await t.test("a known Admin ID still verifies its live edition without transferring the aggregate", async () => {
      const start = received();
      const result = await current();
      assert.ok(result.status === "available" && result.entitled);
      assert.equal(result.course.title, "Live");
      assert.equal(urls.length, 1);
      const bytes = received() - start;
      t.diagnostic("Admin access received " + bytes + " database bytes");
      assert.ok(bytes < unrelated.length);
    });

    await t.test("Admin denial, interruption, in-flight revocation and hidden enrolment remain distinct", async () => {
      status = 503;
      assert.equal((await current()).status, "unavailable");
      status = 404;
      assert.equal((await current()).status, "missing");
      status = 200;
      revoke = true;
      const changed = await current();
      assert.ok(changed.status === "available" && !changed.entitled);
      revoke = false;
      hidden = true;
      await editProductData(data => { data.courses.find(item => item.id === mirror.id)!.adminHidden = true; });
      const count = urls.length;
      assert.equal((await current()).status, "missing");
      assert.equal(urls.length, count);
      await editProductData(data => { data.entitlements.find(item => item.id === "admin")!.state = "active"; });
      await withoutSnapshot(async () => {
        const enrolled = await current();
        assert.ok(enrolled.status === "available" && enrolled.entitled);
        assert.equal(urls.at(-1)?.searchParams.get("audience"), "enrolled");
        assert.equal((await readLearnerCourse(mirror.id)).status, "missing");
      });
    });
  } finally {
    globalThis.fetch = fetch;
    resetAdminCatalogueForTests();
    connections.unsubscribe(track);
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
