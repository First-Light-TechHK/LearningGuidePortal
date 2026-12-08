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
  await assert.rejects(store.getLessonBookmarks(user.id, "first"), { code: "forbidden" });
});
