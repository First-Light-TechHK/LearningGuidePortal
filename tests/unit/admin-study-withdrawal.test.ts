import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isolate, setCookie, SESSION_COOKIE, jsonRequest } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";
import * as store from "../../services/productStore";

const row = { id: "admin-study", slug: "study-course", category: "Science", title: "Science", liveStatus: "ONLINE", publishedVersionId: "v1" };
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
  const upstream = { list: [row], unavailableIds: [] as string[], detail: async () => success(detail) };
  const paths: string[] = [];
  globalThis.fetch = async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    return path.endsWith("/courses") ? success({
      courses: upstream.list, completeness: upstream.unavailableIds.length ? "partial" : "complete",
      unavailableIds: upstream.unavailableIds, nextAfterId: null,
    }) : upstream.detail();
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

async function bookmarkRequests(t: TestContext) {
  const page = await openedPage(t);
  const { POST, GET } = await import("../../app/api/study/bookmarks/route");
  setCookie(SESSION_COOKIE, (await store.createSession(page.userId)).token);
  const url = "http://localhost/api/study/bookmarks";
  const input = {
    courseId: page.courseId, lessonId: "lesson", contentId: "point", mode: "text",
    paragraphId: "point:paragraph:0", contentVersion: page.contentVersion,
    clientEventId: "retained-during-outage", expectedRevision: 1, expectedLessonRevision: 1,
  };
  const read = (courseId = page.courseId) => GET(new Request(url + "?courseId=" + encodeURIComponent(courseId)));
  const send = (courseId = page.courseId) => POST(jsonRequest("POST", url, { ...input, courseId }));
  const partial = async () => {
    page.upstream.list = [];
    page.upstream.unavailableIds = [row.id];
    await store.listPublishedCourses();
  };
  return { page, read, send, partial };
}

test("bookmark HTTP uses the current lesson edition across publication and alias changes", async t => {
  const { page, read, send } = await bookmarkRequests(t);
  const version = async () => {
    const response = await read();
    assert.equal(response.status, 200);
    return (await response.json()).data.versions.lesson.text;
  };
  assert.equal(await version(), page.contentVersion);
  const next = { ...row, title: "New display title", publishedVersionId: "v2" };
  page.upstream.detail = async () => success({ ...detail, ...next });
  assert.equal(await version(), page.contentVersion);
  const renamed = { ...next, slug: "new-course-name" };
  page.upstream.detail = async () => success({ ...detail, ...renamed });
  const saved = await send();
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).data.revision, 2);
  assert.ok(page.paths.every(path => path === "/api/portal/v1/courses/" + row.id));
  page.upstream.list = [renamed];
  await store.listPublishedCourses();
  assert.equal(await version(), page.contentVersion);
  assert.equal((await (await send()).json()).data.revision, 2);
  const before = await savedState();
  const rewritten = structuredClone(detail);
  rewritten.sections[0].lessons[0].contents[0].html = "<p>New material</p>";
  page.upstream.detail = async () => success({ ...rewritten, ...renamed, publishedVersionId: "v3" });
  assert.notEqual(await version(), page.contentVersion);
  const changed = await send();
  assert.equal(changed.status, 409);
  assert.equal((await changed.json()).error, "content_changed");
  assert.deepEqual(await savedState(), before);
  page.upstream.detail = async () => success({ ...detail, publishedVersionId: null });
  assert.equal((await send()).status, 503);
  page.upstream.detail = async () => new Response(null, { status: 404 });
  assert.equal((await send()).status, 403);
});

test("a publication during bookmark verification refuses the delayed save but permits compatible replay", async t => {
  const { page, send } = await bookmarkRequests(t);
  const before = await savedState();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  page.upstream.detail = async () => {
    started.resolve();
    await release.promise;
    return success(detail);
  };
  const pending = send();
  const next = { ...row, publishedVersionId: "v2", slug: "republished" };
  try {
    await started.promise;
    page.upstream.list = [next];
    await store.listPublishedCourses();
  } finally { release.resolve(); }
  assert.equal((await pending).status, 503);
  assert.deepEqual(await savedState(), before);
  page.upstream.detail = async () => success({ ...detail, ...next });
  assert.equal((await (await send()).json()).data.revision, 2);
});

test("an independent syllabus count refresh cannot discard an in-flight bookmark", async t => {
  const { page, send } = await bookmarkRequests(t);
  const before = await savedState();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  page.upstream.detail = async () => {
    started.resolve();
    await release.promise;
    return success(detail);
  };
  const pending = send();
  try {
    await started.promise;
    await store.editProductData(data => {
      const mirror = data.courses.find(c => c.adminCourseId === row.id)!;
      mirror.catalogueLessonCount = mirror.catalogueLessonCount === 1 ? undefined : 1;
    });
  } finally { release.resolve(); }
  assert.equal((await pending).status, 503);
  assert.deepEqual(await savedState(), before);
  assert.equal((await (await send()).json()).data.revision, 2);
});

for (const change of ["withdrawn", "category", "hidden"] as const) {
  test("a late detail cannot override a confirmed access change: " + change, async t => {
    const { page, read, send } = await bookmarkRequests(t);
    const before = await savedState();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    page.upstream.detail = async () => {
      started.resolve();
      await release.promise;
      return success(detail);
    };
    const pending = send();
    try {
      assert.equal(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), true);
      page.upstream.list = change === "withdrawn" ? [] : [{ ...row, publishedVersionId: "v2",
        ...(change === "hidden" ? {liveStatus: "HIDDEN"} : {category: "Chinese Humanities"}) }];
      await store.listPublishedCourses();
    } finally { release.resolve(); }
    assert.equal((await pending).status, 403);
    assert.equal((await read()).status, 403);
    assert.equal((await store.checkEntitlement(page.userId, page.courseId)).allowed, false);
    assert.deepEqual(await savedState(), before);
  });
}

test("bookmark HTTP distinguishes an outage from withdrawal and replays exactly once", async t => {
  const { page, read, send, partial } = await bookmarkRequests(t);
  const before = await savedState();
  page.upstream.detail = async () => new Response(null, { status: 503 });
  for (const stage of ["before", "after"]) {
    if (stage === "after") await partial();
    for (const request of [read, send]) {
      const response = await request();
      assert.equal(response.status, 503, stage + " partial catalogue sync");
      assert.deepEqual(await response.json(), { ok: false, error: "bookmark_unavailable" });
    }
  }
  assert.deepEqual(await savedState(), before);
  page.upstream.list = [row];
  page.upstream.unavailableIds = [];
  page.upstream.detail = async () => success(detail);
  await store.listPublishedCourses();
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

test("a partial catalogue during bookmark verification keeps the event retryable without using old content", async t => {
  const { page, read, send, partial } = await bookmarkRequests(t);
  const before = await savedState();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  page.upstream.detail = async () => {
    started.resolve();
    await release.promise;
    return success(detail);
  };
  const pending = send();
  try {
    assert.equal(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), true);
    await partial();
  } finally {
    release.resolve();
  }
  const response = await pending;
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { ok: false, error: "bookmark_unavailable" });
  assert.equal((await read()).status, 503);
  assert.equal(await store.getEnrolledCourse(page.courseId, page.userId), null);
  assert.deepEqual(await savedState(), before);
  page.upstream.list = [row];
  page.upstream.unavailableIds = [];
  await store.listPublishedCourses();
  assert.equal((await (await send()).json()).data.revision, 2);
});

test("only a known learner with current access can retry an unavailable course", async t => {
  const { page, read, send, partial } = await bookmarkRequests(t);
  const before = await savedState();
  await partial();
  for (const request of [read, send]) {
    assert.equal((await request("unknown-course")).status, 403);
    assert.equal((await request(row.id)).status, 403, "an Admin UUID is not a learner course ID");
  }
  await store.editProductData(data => {
    data.entitlements.find(grant => grant.id === "science")!.state = "revoked";
  });
  for (const request of [read, send]) {
    const denied = await request();
    assert.equal(denied.status, 403);
    assert.deepEqual(await denied.json(), { ok: false, error: "forbidden" });
  }
  assert.deepEqual(await savedState(), before);
});

test("a partial Hidden course stays retryable only for an enrolled learner", async t => {
  const { page, read, send, partial } = await bookmarkRequests(t);
  const hidden = { ...row, liveStatus: "HIDDEN" };
  page.upstream.list = [hidden];
  page.upstream.detail = async () => success({ ...detail, ...hidden });
  await store.listPublishedCourses();
  assert.equal((await read()).status, 200, "existing study history and a valid grant");
  const stranger = await verifiedUser(store, "scope-only@example.test");
  await store.editProductData(data => {
    const grant = data.entitlements.find(item => item.id === "science")!;
    data.entitlements.push({ ...grant, id: "scope-only", userId: stranger.id });
  });
  const before = await savedState();
  await partial();
  for (const request of [read, send]) assert.equal((await request()).status, 503);
  setCookie(SESSION_COOKIE, (await store.createSession(stranger.id)).token);
  assert.equal((await store.readLearnerCourse(page.courseId, stranger.id)).status, "missing");
  for (const request of [read, send]) {
    const response = await request();
    assert.equal(response.status, 403, "the same category grant alone cannot establish enrolment");
    assert.deepEqual(await response.json(), { ok: false, error: "forbidden" });
  }
  assert.deepEqual(await savedState(), before);
});

for (const [abortOlderRequest, expectedStatus] of [[true, 408], [false, 409]] as const) {
  test(`a ${abortOlderRequest ? "cancelled" : "superseded"} learning mode PUT cannot overwrite a newer choice`, async t => {
    const page = await openedPage(t);
    const { PUT } = await import("../../app/api/courses/[courseId]/learning-mode/route");
    const user = await verifiedUser(store, "newer-mode@example.test");
    const { token } = await store.createSession(user.id);
    await store.editProductData(data => {
      data.entitlements.push({
        id: "mode-reader-grant", userId: user.id, courseId: page.courseId, scope: "course", scopeId: page.courseId,
        state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z",
      });
    });
    const lesson = detail.sections[0].lessons[0];
    const mixed = { ...detail, sections: [{ id: "section", lessons: [{ ...lesson, contents: [...lesson.contents, {
      id: "video", type: "video", mode: "lecture", url: `/api/portal/v1/media/${row.id}/assets/video`, nodes: [],
    }] }] }] };
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let holdFirst = true;
    page.upstream.detail = async () => {
      if (holdFirst) {
        holdFirst = false;
        started.resolve();
        await release.promise;
      }
      return success(mixed);
    };
    const url = `https://portal.invalid/api/courses/${page.courseId}/learning-mode`;
    const write = (mode: "text" | "video", signal?: AbortSignal) => PUT(new Request(url, {
      method: "PUT", signal,
      headers: { Origin: new URL(url).origin, Host: new URL(url).host, "Content-Type": "application/json", Cookie: `${SESSION_COOKIE}=${token}` },
      body: JSON.stringify({ mode, lessonId: "lesson", accessContext: "entitled", intent: "entry" }),
    }), { params: Promise.resolve({ courseId: page.courseId }) });
    const controller = new AbortController();
    const pending = write("text", controller.signal);
    try {
      assert.equal(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), true);
      if (abortOlderRequest) controller.abort();
      const retry = await write("video");
      assert.equal(retry.status, 200);
      assert.equal((await retry.json()).data.mode, "video");
    } finally {
      release.resolve();
    }
    const older = await pending;
    assert.deepEqual([older.status, await store.getCourseLearningMode(user.id, page.courseId)], [expectedStatus, "video"]);
  });
}

test("one active session keeps preview and entitled mode revisions independent of bookmark POSTs", async t => {
  const page = await openedPage(t);
  const { PUT } = await import("../../app/api/courses/[courseId]/learning-mode/route");
  const { POST } = await import("../../app/api/study/bookmarks/route");
  const user = await verifiedUser(store, "context-mode@example.test");
  const { token } = await store.createSession(user.id);
  setCookie(SESSION_COOKIE, token);
  const lesson = detail.sections[0].lessons[0];
  const mixed = { ...detail, sections: [{ id: "section", lessons: [{ ...lesson, contents: [...lesson.contents, {
    id: "video", type: "video", mode: "lecture", url: `/api/portal/v1/media/${row.id}/assets/video`, nodes: [],
  }] }] }] };
  page.upstream.detail = async () => success(mixed);
  const origin = "https://portal.invalid";
  const modeUrl = `${origin}/api/courses/${page.courseId}/learning-mode`;
  const write = (mode: "text" | "video", accessContext: "preview" | "entitled") => PUT(
    jsonRequest("PUT", modeUrl, { mode, lessonId: "lesson", accessContext, intent: "entry" }, { cookie: `${SESSION_COOKIE}=${token}` }),
    { params: Promise.resolve({ courseId: page.courseId }) },
  );
  const checkpoint = () => POST(jsonRequest("POST", `${origin}/api/study/bookmarks`, {
    courseId: page.courseId, lessonId: "lesson", mode: "text", contentId: "point", contentVersion: page.contentVersion,
    paragraphId: "point:paragraph:0", expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "mode-context-bookmark",
  }));
  const activeSessionUser = () => store.getUserBySessionToken(token);
  assert.equal((await write("text", "preview")).status, 200);
  assert.equal((await checkpoint()).status, 403);
  assert.deepEqual((await activeSessionUser())?.courseLearningModeRevisions?.[page.courseId], { preview: 1 });

  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holdFirst = true;
  page.upstream.detail = async () => {
    if (holdFirst) {
      holdFirst = false;
      started.resolve();
      await release.promise;
    }
    return success(mixed);
  };
  const oldPreview = write("text", "preview");
  try {
    assert.equal(await Promise.race([started.promise.then(() => true), oldPreview.then(() => false)]), true);
    await store.editProductData(data => {
      data.entitlements.push({
        id: "context-mode-grant", userId: user.id, courseId: page.courseId, scope: "course", scopeId: page.courseId,
        state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z",
      });
    });
    assert.equal((await write("video", "entitled")).status, 200);
    assert.equal((await checkpoint()).status, 200);
  } finally {
    release.resolve();
  }
  const rejected = await oldPreview;
  assert.equal(rejected.status, 409);
  assert.equal((await rejected.json()).code, "access_changed");
  const authenticated = await activeSessionUser();
  assert.deepEqual(authenticated?.courseLearningModeRevisions?.[page.courseId], { preview: 1, entitled: 1 });
  assert.deepEqual(authenticated?.courseLearningModePreferences?.[page.courseId], { preview: "text", entitled: "video" });
  assert.equal(await store.getCourseLearningMode(user.id, page.courseId), "video");
});

test("temporary course verification failure is recoverable across tutor, courseware and assessment", async t => {
  const { userId, courseId, upstream } = await openedPage(t);
  setCookie(SESSION_COOKIE, (await store.createSession(userId)).token);
  const tutor = await import("../../app/api/ai-tutor/route");
  const cards = await import("../../app/api/courseware/route");
  const answers = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
  const origin = "http://localhost/api";
  const query = "?courseId=" + encodeURIComponent(courseId) + "&lessonId=lesson";
  const request = () => tutor.DELETE(jsonRequest("DELETE", origin + "/ai-tutor" + query + "&reset=1"));
  const state = async () => (await store.readProductData()).conversations;
  const before = await state();
  for (const status of [503, 404]) {
    upstream.detail = async () => new Response(null, { status });
    const reset = await request();
    const card = await cards.GET(jsonRequest("GET", origin + "/courseware" + query));
    const answer = await answers.GET(jsonRequest("GET", origin + "/courses/" + courseId + "/lessons/lesson/assessments/knowledge"),
      { params: Promise.resolve({ courseId, lessonId: "lesson", kind: "knowledge" }) });
    assert.deepEqual([reset.status, card.status, answer.status, (await answer.json()).code], status === 503
      ? [503, 503, 503, "ASSESSMENT_UNAVAILABLE"] : [404, 403, 404, "ASSESSMENT_NOT_FOUND"]);
    assert.deepEqual(await state(), before);
  }
  upstream.detail = async () => success(detail);
  assert.equal((await request()).status, 200);
  assert.equal((await state()).filter(c => c.userId === userId && c.courseId === courseId && c.lessonId === "lesson").length, 1);
});

test("a saved experiment cannot keep writing after its original reference becomes unavailable", async t => {
  const { userId, courseId } = await openedPage(t);
  const { PUT } = await import("../../app/api/courseware/route");
  const { token } = await store.createSession(userId);
  setCookie(SESSION_COOKIE, token);
  Object.assign(process.env, { TUTOR_FEEDBACK_BACKOFFICE_URL: "https://cards.invalid", KS_TUTOR_API_KEY: "fixture" });
  const reference = {
    id: "ref-2", releaseId: "original", versionId: "v2", coursewareId: "rates", label: "2",
    recommend: true, scope: "lesson", guide: "",
    inputs: { rate: 1 }, manifest: {
      protocol: 1, entry: "rate.html", title: "Rate", teachingNotes: "",
      inputs: { rate: { type: "number", label: "Rate", meaning: "Rate", min: 0, max: 9 } }, outputs: {}, actions: {},
    },
  } as const;
  const state = (rate: number) => ({ inputs: { rate }, outputs: {}, actions: [] });
  const card = { instanceId: "chosen", reference, initialInputs: reference.inputs };
  const lessonId = "lesson";
  const conversation = await store.getConversation(userId, undefined, courseId, lessonId, "lecture");
  await store.saveConversation({ ...conversation, coursewareStates: { chosen: state(1) }, messages: [
    { role: "assistant", content: "Try it", createdAt: conversation.updatedAt, courseware: card },
  ] });
  const read = async () => (await store.readProductData()).conversations.find(c => c.id === conversation.id)?.coursewareStates;
  const send = (rate: number, instanceId = "chosen") => PUT(jsonRequest("PUT", "http://localhost/api/courseware", {
    courseId, lessonId, conversationId: conversation.id, instanceId, state: state(rate),
  }));
  const projection = globalThis.fetch;
  const paths: string[] = [];
  let check = async () => success({ available: true });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host !== "cards.invalid") return projection(input, init);
    paths.push(url.pathname);
    return check();
  };
  assert.equal((await send(5, "other")).status, 404);
  assert.equal((await send(99)).status, 404);
  assert.deepEqual(paths, []);
  for (const [status, code] of [[410, "COURSEWARE_WITHDRAWN"], [410, "COURSEWARE_DELETED"],
    [404, "NOT_FOUND"], [503, "BUSY"], [503, "THROWN"]] as const) {
    check = async () => {
      if (code === "THROWN") throw new Error("disconnected");
      return Response.json({ error: { code } }, { status });
    };
    const reply = await send(4);
    assert.equal(reply.status, status);
    if (status === 410) assert.equal((await reply.json()).code, code);
    assert.deepEqual(await read(), { chosen: state(1) });
  }
  check = async () => success({ available: true });
  // A card update must not expire another grant just because it appears first.
  await store.editProductData(data => {
    const grant = data.entitlements.find(item => item.userId === userId && item.id === "science");
    assert.ok(grant);
    data.entitlements.unshift({ ...grant, id: "already-ended", validTo: "2021-01-01T00:00:00Z" });
  });
  const grants = (await store.readProductData()).entitlements;
  assert.equal((await send(8)).status, 200);
  assert.deepEqual((await store.readProductData()).entitlements, grants);
  assert.deepEqual(await read(), { chosen: state(8) });
  assert.deepEqual([...new Set(paths)], ["/api/portal/v1/courseware/study-course/lesson/original/ref-2/availability"]);
  const replace = async (releaseId: string) => store.saveConversation({
    ...conversation, coursewareStates: { chosen: state(8) }, messages: [
      { role: "assistant", content: "Try it", createdAt: conversation.updatedAt,
        courseware: { ...card, reference: { ...reference, releaseId } } },
    ],
  });
  check = async () => {
    await replace("different");
    return success({ available: true });
  };
  assert.equal((await send(9)).status, 409);
  assert.deepEqual(await read(), { chosen: state(8) });
  await replace("original");
  check = async () => {
    await store.deleteSession(token);
    return success({ available: true });
  };
  assert.equal((await send(7)).status, 409);
  assert.deepEqual(await read(), { chosen: state(8) });
  assert.equal((await send(3)).status, 401);
  setCookie(SESSION_COOKIE, (await store.createSession(userId)).token);

  check = async () => {
    await store.resetTutorConversation(userId, courseId, lessonId, "lecture");
    return success({ available: true });
  };
  assert.equal((await send(9)).status, 409);
  assert.equal(await read(), undefined);
});
