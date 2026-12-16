import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isolate, setCookie, SESSION_COOKIE, jsonRequest } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";
import * as store from "../../services/productStore";

const row = { id: "admin-study", slug: "study-course", category: "Science", title: "Science" };
const detail = {
  ...row, trial: { enabled: true, lessonIds: ["lesson"] },
  sections: [{ id: "section", lessons: [{ id: "lesson", title: "Chapter", isPublic: true, durationSeconds: 120,
    contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] }] }],
};
const success = (data: unknown) => Response.json({ success: true, data });

async function openedPage(t: TestContext) {
  const { restore } = await isolate("lg-study-withdrawal-");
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
  const upstream = { list: [row], detail: async () => success(detail) };
  const paths: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    return path.endsWith("/courses") ? success({ courses: upstream.list, completeness: "complete", unavailableIds: [], nextAfterId: null }) : upstream.detail();
  };
  const { id: userId } = await verifiedUser(store, "older-page@example.test");
  const course = await store.getProductCourse(row.slug);
  assert.ok(course);
  const courseId = course.id;
  await store.editProductData(data => {
    data.entitlements.push({ id: "science", userId, courseId: "*", state: "active", source: "purchase",
      validTo: "2099-01-01T00:00:00Z", scope: "category", scopeId: "Science" });
  });
  const read = () => store.getLessonBookmarks(userId, courseId);
  const contentVersion = (await read()).versions.lesson.text;
  const save = (revision: number) => store.saveLessonBookmark(userId, {
    courseId, lessonId: "lesson", contentId: "point", mode: "text", paragraphId: "point:paragraph:0",
    contentVersion, clientEventId: "bookmark-" + revision, expectedRevision: revision, expectedLessonRevision: revision,
  });
  const progress = (clientEventId: string, access: "paid" | "preview" = "paid") => store.recordStudyEvent({
    userId, courseId, lessonId: "lesson", contentId: "point", learningMode: "text", event: "text_progress", seconds: 2, clientEventId,
  }, access);
  const mode = () => store.getCourseLearningMode(userId, courseId);
  const switchMode = () => store.saveCourseLearningMode(userId, courseId, "video", "lesson", "entitled");
  await save(0);
  await progress("first");
  await store.saveCourseLearningMode(userId, courseId, "text", "lesson", "entitled");
  assert.equal(await mode(), "text");
  paths.length = 0;
  return { upstream, paths, read, save, progress, mode, switchMode, userId, courseId, contentVersion };
}

async function savedState() {
  const data = await store.readProductData();
  return { records: data.studyRecords, events: data.studyEvents, modes: data.users.map(user => user.courseLearningModePreferences) };
}

for (const [reason, response] of [
  ["withdrawal", () => new Response(null, { status: 404 })],
  ["verification failure", () => new Response(null, { status: 503 })],
  ["another Admin identity", () => success({ ...detail, id: "other" })],
  ["a category change", () => success({ ...detail, category: "Chinese Humanities" })],
] as const) {
  test("an open Study page loses access immediately after " + reason, async t => {
    const page = await openedPage(t);
    const before = await savedState();
    page.upstream.detail = async () => response();
    const outcomes = await Promise.allSettled([page.read(), page.save(1), page.progress("later"), page.switchMode(), page.mode()]);
    // Reject an unverifiable response, retaining the pending event. Only a
    // confirmed withdrawal or loss of category access discards it.
    const unavailable = reason === "verification failure" || reason === "another Admin identity";
    assert.deepEqual(outcomes.map(outcome => outcome.status === "rejected" ? outcome.reason.message : outcome.value),
      unavailable
        ? ["bookmark_unavailable", "bookmark_unavailable", "Course is not available.", "notFound", null]
        : ["forbidden", "forbidden", "Course is not available.", "notFound", null]);
    for (const outcome of outcomes.slice(0, 2)) {
      assert.ok(outcome.status === "rejected");
      assert.equal(outcome.reason.status, unavailable ? 503 : 403);
    }
    assert.deepEqual(await savedState(), before);
    page.upstream.detail = async () => success(detail);
    assert.equal((await page.read()).bookmarks.lesson.text?.revision, 1);
    assert.equal((await page.save(1)).revision, 2);
  });
}

test("each Study heartbeat checks only the live course, including its preview policy", async t => {
  const page = await openedPage(t);
  await page.progress("second");
  await page.progress("preview", "preview");
  page.upstream.detail = async () => success({ ...detail, trial: { enabled: false, lessonIds: [] } });
  await assert.rejects(page.progress("withdrawn-preview", "preview"), /outside the preview range/);
  assert.deepEqual(page.paths, Array(3).fill("/api/portal/v1/courses/" + row.id));
});

test("a slow detail cannot authorize a write after withdrawal and relaunch of the same UUID", async t => {
  const page = await openedPage(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  page.upstream.detail = async () => {
    started.resolve();
    await release.promise;
    return success(detail);
  };
  const pending = page.progress("delayed");
  try {
    assert.equal(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), true);
    page.upstream.list = [];
    await store.listPublishedCourses();
    page.upstream.list = [row];
    await store.listPublishedCourses();
  } finally {
    release.resolve();
  }
  await assert.rejects(pending, /Course is not available/);
  assert.deepEqual((await savedState()).events.map(event => event.clientEventId), ["first"]);
});

test("a temporary verification failure displays a reload path and keeps the same save retryable", async t => {
  const page = await openedPage(t);
  const { lessonAccessProblem, LessonAccessProblem } = await import("@/components/portal/LessonAccessProblem");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  page.upstream.detail = async () => new Response(null, {status:503});
  const error = await page.read().catch(lessonAccessProblem);
  assert.ok(error instanceof Error && "status" in error && "code" in error);
  for (const locale of ["en-GB","zh-CN"] as const) {
    const html = renderToStaticMarkup(createElement(LessonAccessProblem,{locale,error}));
    assert.match(html, locale === "en-GB" ? /Reload/ : /重新加载/);
    assert.doesNotMatch(html, /<p>Read|sign-in|subscription/);
  }
  const before = await savedState();
  await assert.rejects(page.save(1), { status: 503 });
  assert.deepEqual(await savedState(),before);
  page.upstream.detail = async () => success(detail);
  assert.equal((await page.save(1)).revision, 2);
  assert.equal((await page.save(1)).revision, 2);
});

test("bookmark HTTP distinguishes an outage from withdrawal and replays exactly once", async t => {
  const page = await openedPage(t);
  const { POST, GET } = await import("../../app/api/study/bookmarks/route");
  setCookie(SESSION_COOKIE, (await store.createSession(page.userId)).token);
  const url = "http://localhost/api/study/bookmarks";
  const input = {
    courseId: page.courseId, lessonId: "lesson", contentId: "point", mode: "text",
    paragraphId: "point:paragraph:0", contentVersion: page.contentVersion,
    clientEventId: "retained-during-outage", expectedRevision: 1, expectedLessonRevision: 1,
  };
  const read = () => GET(new Request(url + "?courseId=" + encodeURIComponent(page.courseId)));
  const send = () => POST(jsonRequest("POST", url, input));
  const before = await savedState();
  page.upstream.detail = async () => new Response(null, { status: 503 });
  for (const request of [read, send]) {
    const response = await request();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "bookmark_unavailable");
  }
  assert.deepEqual(await savedState(), before);
  page.upstream.detail = async () => success(detail);
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await send();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.revision, 2);
  }
  page.upstream.detail = async () => new Response(null, { status: 404 });
  for (const request of [read, send]) {
    const response = await request();
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, "forbidden");
  }
});
