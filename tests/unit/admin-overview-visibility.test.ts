import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, setCookie, SESSION_COOKIE } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";
import * as store from "../../services/productStore";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";

test("direct My Learning requests recheck the catalogue without refreshing billing reads", async t => {
  const { restore } = await isolate("lg-direct-overview-");
  const { GET } = await import("../../app/api/my-learning/route");
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  });
  Object.assign(process.env, {
    PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
  });
  const row = { id: "overview-admin", slug: "overview-live", title: "Course", category: "Science" };
  let state = "live";
  let reads = 0;
  globalThis.fetch = async url => {
    assert.equal(new URL(String(url)).hostname, "projection.invalid");
    reads++;
    if (state === "offline") return new Response(null, { status: 503 });
    return Response.json({ success: true, data: state === "withdrawn" ? [] : [row] });
  };
  const user = await verifiedUser(store, "overview-reader@example.test");
  setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
  await store.listPublishedCourses();
  await store.editProductData(data => {
    data.entitlements.push({ id: "access", userId: user.id, courseId: row.slug, state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: row.slug });
  });
  const open = async () => {
    const response = await GET(new Request("https://portal.invalid/api/my-learning"));
    assert.equal(response.status, 200);
    return (await response.json()).overview.entitlements.map((item: { id: string }) => item.id);
  };
  assert.deepEqual(await open(), ["access"]);
  state = "withdrawn";
  const before = reads;
  await store.getLearningOverview(user.id);
  assert.equal(reads, before);
  assert.deepEqual(await open(), []);
  state = "live";
  assert.deepEqual(await open(), ["access"]);
  state = "offline";
  assert.deepEqual(await open(), []);
  assert.equal((await store.readProductData()).entitlements.find(e => e.id === "access")?.state, "active");
});

test("My Learning cards share the verified list even when a single detail endpoint is down", async t => {
  const { restore } = await isolate("lg-overview-cards-");
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  });
  Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600" });
  const rows = ["first", "second"].map(slug => ({ slug, id: "admin-" + slug, category: "Science", title: slug }));
  const paths: string[] = [];
  let degraded = false;
  globalThis.fetch = async url => {
    const path = new URL(String(url)).pathname;
    paths.push(path);
    const row = rows.find(r => path.endsWith("/" + r.id));
    if (row && degraded && row.slug === "first") return new Response(null, { status: 503 });
    return Response.json({ success: true, data: row ? { ...row, sections: [{ id: "s", lessons: [
      { id: "lesson", title: "Lesson", contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] }
    ] }] } : rows });
  };
  const user = await verifiedUser(store, "dashboard@example.test");
  await store.editProductData(data => {
    data.entitlements.push({ id: "science", userId: user.id, courseId: "*", scopeId: "Science", scope: "category",
      source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z" });
  });
  for (const { slug } of rows) {
    const course = await store.getProductCourse(slug);
    assert.ok(course);
    await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: "lesson", contentId: "point",
      learningMode: "text", event: "open", seconds: 0, clientEventId: "open-" + slug });
  }
  degraded = true;
  paths.length = 0;
  const { getOverviewDisplay } = await import("../../services/overviewDisplay");
  const display = await getOverviewDisplay(user.id, "Reader", "en-GB");
  assert.deepEqual(display.courses.map(c => c.courseId).sort(), ["first", "second"]);
  assert.deepEqual(display.syncCourses?.map(c => c.courseId).sort(), ["first", "second"]);
  assert.equal(paths.length, 1);
  assert.match(paths[0], /\/courses$/);
  await assert.rejects(store.getLessonBookmarks(user.id, "first"), { code: "bookmark_unavailable", status: 503 });
});

test("republished My Learning cards recover current checkpoints independently without loading unauthorized details", async t => {
  const { restore } = await isolate("lg-overview-republication-");
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  });
  Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600" });
  let version = "v1";
  const published = ["a", "b", "c", "expired", "untouched"];
  const summary = (id: string) => ({ id: "admin-" + id, slug: "overview-" + id, title: id, category: "Science",
    publishedVersionId: version + "-" + id, lessonCount: 1 });
  let details: string[] = [];
  let lists = 0;
  let inFlight = 0;
  let maxConcurrent = 0;
  let failure = false;
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "projection.invalid");
    if (url.pathname.endsWith("/courses")) {
      lists++;
      return Response.json({ success: true, data: { courses: published.map(summary), completeness: "complete", unavailableIds: [], nextAfterId: null } });
    }
    const id = url.pathname.split("/").at(-1)?.replace(/^admin-/, "");
    assert.ok(id && published.includes(id));
    details.push(id);
    inFlight++;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    try {
      await new Promise(resolve => setImmediate(resolve));
      if (failure && id === "b") return new Response(null, { status: 503 });
      return Response.json({ success: true, data: { ...summary(id), sections: [{ id: "s", lessons: [
        { id: "stable-lesson", title: "Private syllabus " + id, contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] },
      ] }] } });
    } finally {
      inFlight--;
    }
  };
  const user = await verifiedUser(store, "republished-reader@example.test");
  await store.listPublishedCourses();
  await store.editProductData(data => {
    for (const id of published) data.entitlements.push({ id: "access-" + id, userId: user.id,
      courseId: summary(id).slug, scope: "course", scopeId: summary(id).slug, source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z" });
  });
  for (const id of published.filter(id => id !== "untouched")) {
    const courseId = summary(id).slug;
    assert.ok(await store.getProductCourse(courseId));
    const snapshot = await store.getLessonBookmarks(user.id, courseId);
    await store.saveLessonBookmark(user.id, {
      courseId, lessonId: "stable-lesson", mode: "text", contentId: "point", paragraphId: "point:paragraph:0",
      contentVersion: snapshot.versions["stable-lesson"].text, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "checkpoint-" + id,
    });
  }
  const { getOverviewDisplay } = await import("../../services/overviewDisplay");
  const dashboard = () => getOverviewDisplay(user.id, "Reader", "en-GB");
  const card = (response: Awaited<ReturnType<typeof dashboard>>, id: string) => response.courses.find(c => c.courseId === summary(id).slug);
  const before = await dashboard();
  assert.deepEqual([card(before, "a")?.lessonCount, card(before, "a")?.action], [1, "resume"]);
  assert.equal(card(before, "untouched"), undefined);
  await store.editProductData(data => {
    data.entitlements.find(grant => grant.id === "access-expired")!.validTo = "2000-01-01T00:00:00Z";
  });
  version = "v2";
  details = [];
  lists = 0;
  maxConcurrent = 0;
  failure = true;
  const after = await dashboard();
  for (const id of ["a", "c"]) {
    assert.deepEqual([card(after, id)?.lessonCount, card(after, id)?.action, card(after, id)?.bookmark?.lpNumber], [1, "resume", "1.1"]);
  }
  assert.deepEqual([card(after, "b")?.lessonCount, card(after, "b")?.action, card(after, "b")?.bookmark], [1, "detail", null]);
  assert.equal(card(after, "expired")?.bookmark, null);
  assert.doesNotMatch(JSON.stringify(after), /Private syllabus expired/);
  assert.deepEqual(details.sort(), ["a", "b", "c"]);
  assert.equal(lists, 1);
  assert.ok(maxConcurrent > 1, "an unavailable course must not serialize its neighbours");

  failure = false;
  details = [];
  const recovered = await dashboard();
  assert.deepEqual([card(recovered, "b")?.lessonCount, card(recovered, "b")?.action], [1, "resume"]);
  assert.deepEqual(details, ["b"], "only the unavailable detail is retried");
});
