import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, setCookie, clearCookies, SESSION_COOKIE, jsonRequest } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, verifiedUser, purchaseCourse, readProductData, writeProductData } from "./helpers/my-learning";
import { createMemoryOrm } from "../../services/migrationOrm";
import { textAnchorBlockCount } from "../../lib/textReadingAnchor";
import * as migration from "../../db/data-migrations/020_lesson_bookmarks";

test("bookmark migration is idempotent and does not infer or overwrite learner positions", () => {
  const orm = createMemoryOrm();
  const rows = orm.table<any>("studyRecords");
  rows.insert({ id: "legacy", progress: 80, knowledgePositions: { text: { lessonId: "one", contentId: "text" } } });
  rows.insert({ id: "existing", lessonBookmarks: { one: { video: { positionMs: 1234 } } } });
  const existing = structuredClone(rows.findById("existing"));
  assert.equal(migration.apply(orm).filter(change => change.action === "update").length, 1);
  assert.equal(migration.apply(orm).filter(change => change.action === "update").length, 0);
  assert.deepEqual(rows.findById("legacy")?.lessonBookmarks, {});
  assert.equal(rows.findById("legacy")?.progress, 80);
  assert.deepEqual(rows.findById("existing"), existing);
});

test("bookmark Route Handlers derive ownership from session and enforce origin, entitlement and input", async () => {
  const { restore } = await isolate("lesson-bookmark-api-");
  try {
    const store = await import("../../services/productStore");
    const route = await import("../../app/api/study/bookmarks/route");
    const url = "http://localhost/api/study/bookmarks";
    clearCookies();
    assert.equal((await route.GET(new Request(`${url}?courseId=${COURSE_ID}`))).status, 401);
    assert.equal((await route.POST(jsonRequest("POST", url, {}))).status, 401);
    const user = await verifiedUser(store, "bookmark-api@example.test");
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const denied = await route.GET(new Request(`${url}?courseId=${COURSE_ID}`));
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, "forbidden");
    await purchaseCourse(store, user.id);
    const read = await route.GET(new Request(`${url}?courseId=${COURSE_ID}`));
    assert.equal(read.status, 200); assert.match(read.headers.get("Cache-Control")!, /no-store/);
    const snapshot = (await read.json()).data;
    const course = (await store.getProductCourse(COURSE_ID))!;
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP)!;
    const point = lesson.contents?.find(item => item.type !== "video" && item.active !== false);
    const input = { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: point?.id || null, paragraphId: `${point?.id || "body"}:paragraph:0`, textOffset: 12, lineOffsetPx: -3, contentVersion: snapshot.versions[PREVIEW_LP].text, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "api-first" };
    const wrongOrigin = await route.POST(jsonRequest("POST", url, input, { origin: "https://untrusted.test" }));
    assert.equal(wrongOrigin.status, 403);
    assert.equal((await wrongOrigin.json()).error, "forbidden_origin");
    assert.equal((await route.POST(jsonRequest("POST", url, { ...input, userId: "someone-else" }))).status, 400);
    for (const invalid of [{ ...input, textOffset: -1 }, { ...input, lineOffsetPx: 257 }, { ...input, textOffset: undefined }, { ...input, mode: "video", paragraphId: undefined, positionMs: 3 }]) {
      assert.equal((await route.POST(jsonRequest("POST", url, invalid))).status, 400);
    }
    const previousUrl = process.env.NEXT_PUBLIC_APP_URL;
    const upstream = "http://127.0.0.1:42602/api/study/bookmarks";
    const origin = "http://127.0.0.1:42603";
    const viaProxy = () => jsonRequest("POST", upstream, input, { origin, host: new URL(origin).host });
    try {
      process.env.NEXT_PUBLIC_APP_URL = new URL(upstream).origin;
      const mismatch = await route.POST(viaProxy());
      assert.equal(mismatch.status, 403);
      assert.equal((await mismatch.json()).error, "forbidden_origin");
      process.env.NEXT_PUBLIC_APP_URL = origin;
      assert.equal((await route.POST(viaProxy())).status, 200);
    } finally {
      if (previousUrl === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
      else process.env.NEXT_PUBLIC_APP_URL = previousUrl;
    }
    assert.equal((await route.POST(jsonRequest("POST", url, input))).status, 200, "same event stays idempotent");
    const conflict = await route.POST(jsonRequest("POST", url, { ...input, textOffset: 13 }));
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).error, "event_conflict");
    const bookmark = (await (await route.GET(new Request(`${url}?courseId=${COURSE_ID}`))).json()).data.bookmarks[PREVIEW_LP].text;
    assert.equal(bookmark.textOffset, 12);
    assert.equal(bookmark.lineOffsetPx, -3);
    const courseRoute = await import("../../app/api/portal/courses/[slug]/route");
    const courseResponse = await courseRoute.GET(new Request(`http://localhost/api/portal/courses/${COURSE_ID}`), { params: Promise.resolve({ slug: COURSE_ID }) });
    assert.match(courseResponse.headers.get("Cache-Control")!, /no-store/);
    assert.equal((await courseResponse.json()).page.bookmarkRevision, 1, "restoration reads the real accepted bookmark revision through the private Course API");
    assert.equal((await route.POST(jsonRequest("POST", url, { ...input, clientEventId: "late" }))).status, 409);
    const other = await verifiedUser(store, "bookmark-api-other@example.test"); await purchaseCourse(store, other.id);
    setCookie(SESSION_COOKIE, (await store.createSession(other.id)).token);
    assert.deepEqual((await (await route.GET(new Request(`${url}?courseId=${COURSE_ID}`))).json()).data.bookmarks, {});
  } finally { await restore(); }
});

test("bookmark Route Handler accepts v2 text anchors and rejects invalid anchor versions or block indexes", async () => {
  const { restore } = await isolate("lesson-bookmark-v2-api-");
  try {
    const store = await import("../../services/productStore");
    const route = await import("../../app/api/study/bookmarks/route");
    const url = "http://localhost/api/study/bookmarks";
    const user = await verifiedUser(store, "bookmark-v2-api@example.test");
    await purchaseCourse(store, user.id);
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const snapshot = (await (await route.GET(new Request(`${url}?courseId=${COURSE_ID}`))).json()).data;
    const course = (await store.getProductCourse(COURSE_ID))!;
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP)!;
    const active = (lesson.contents || []).filter(item => item.active !== false);
    const point = active.find(item => item.type === "text" && textAnchorBlockCount(item.html) > 0) || active.find(item => item.type === "pdf");
    const contentId = point?.id ?? null;
    const prefix = `${contentId || "body"}:paragraph:`;
    const base = {
      courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId, paragraphId: `${prefix}0`,
      textOffset: 0, lineOffsetPx: 0, contentVersion: snapshot.versions[PREVIEW_LP].text,
      expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "v2-anchor", anchorVersion: 2,
    };
    for (const anchorVersion of [1, 3, "2", true]) {
      assert.equal((await route.POST(jsonRequest("POST", url, { ...base, anchorVersion }))).status, 400);
    }
    const video = active.find(item => item.type === "video");
    if (video) {
      assert.equal((await route.POST(jsonRequest("POST", url, {
        courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "video", contentId: video.id, positionMs: 0,
        contentVersion: snapshot.versions[PREVIEW_LP].video, expectedRevision: 0, expectedLessonRevision: 0,
        clientEventId: "v2-video-anchor", anchorVersion: 2,
      }))).status, 400, "video checkpoints cannot use text anchor versions");
    }
    const invalidBlock = await route.POST(jsonRequest("POST", url, { ...base, paragraphId: `${prefix}5000`, clientEventId: "v2-too-far" }));
    assert.equal(invalidBlock.status, 400);
    assert.equal((await invalidBlock.json()).error, "invalid_paragraph");
    assert.equal((await route.POST(jsonRequest("POST", url, { ...base, paragraphId: `${prefix}not-a-block` }))).status, 400);
    assert.equal((await route.POST(jsonRequest("POST", url, base))).status, 200);
    const stored = (await (await route.GET(new Request(`${url}?courseId=${COURSE_ID}`))).json()).data.bookmarks[PREVIEW_LP].text;
    assert.equal(stored.anchorVersion, 2);
    assert.equal(stored.paragraphId, `${prefix}0`);
  } finally { await restore(); }
});

test("v2 anchor bounds and LPs follow the sanitised HTML rendered by the client", async () => {
  const { restore } = await isolate("lesson-bookmark-sanitised-anchor-");
  try {
    const store = await import("../../services/productStore");
    const route = await import("../../app/api/study/bookmarks/route");
    const url = "http://localhost/api/study/bookmarks";
    const user = await verifiedUser(store, "bookmark-sanitised@example.test");
    await purchaseCourse(store, user.id);
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const data = await readProductData();
    const course = data.courses.find((item: { id: string }) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap((section: { lessons: Array<{ id: string }> }) => section.lessons)
      .find((item: { id: string }) => item.id === PREVIEW_LP);
    lesson.contents = [{
      id: "t1", type: "text", title: "Text", mode: "lecture",
      html: '<figure data-exhibit-id="id-2"></figure><h1>First LP</h1><p>x</p><h1>Second LP</h1><p>body</p>',
      nodes: [],
    }];
    lesson.body = "";
    lesson.mediaByLanguage = undefined;
    course.defaultContentLanguage = "en-GB";
    await writeProductData(data);
    const snapshot = (await (await route.GET(new Request(`${url}?courseId=${COURSE_ID}`))).json()).data;
    const base = {
      courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: "t1",
      contentVersion: snapshot.versions[PREVIEW_LP].text, anchorVersion: 2,
    };
    const secondHeading = await route.POST(jsonRequest("POST", url, { ...base, paragraphId: "t1:paragraph:2", expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "sanitised-2" }));
    assert.equal(secondHeading.status, 200);
    assert.equal((await secondHeading.json()).data.lpNumber, "1.2", "the second H1 is block index 2 after figure removal");
    const body = await route.POST(jsonRequest("POST", url, { ...base, paragraphId: "t1:paragraph:3", expectedRevision: 1, expectedLessonRevision: 1, clientEventId: "sanitised-3" }));
    assert.equal(body.status, 200);
    const outside = await route.POST(jsonRequest("POST", url, { ...base, paragraphId: "t1:paragraph:4", expectedRevision: 2, expectedLessonRevision: 2, clientEventId: "sanitised-4" }));
    assert.equal(outside.status, 400);
    assert.equal((await outside.json()).error, "invalid_paragraph");
  } finally { await restore(); }
});

test("bookmark ownership is a precondition, never authentication or a user selector", async () => {
  const { restore } = await isolate("lesson-bookmark-owner-");
  try {
    const store = await import("../../services/productStore");
    const route = await import("../../app/api/study/bookmarks/route");
    const url = "http://localhost/api/study/bookmarks?courseId=" + COURSE_ID;
    const user = await verifiedUser(store, "owner-bookmark@example.test");
    const other = { "X-LG-Expected-User": "other" };
    const current = { "X-LG-Expected-User": encodeURIComponent(user.id) };
    const read = (headers?: Record<string, string>) => route.GET(new Request(url, { headers }));
    clearCookies();
    assert.equal((await read(current)).status, 401);
    assert.equal((await route.POST(jsonRequest("POST", url, {}, current))).status, 401);
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const denial = await route.POST(jsonRequest("POST", url, {}, { ...other, origin: "https://foreign.test" }));
    assert.equal((await denial.json()).error, "forbidden_origin");
    for (const value of ["other", "", current["X-LG-Expected-User"] + ", other"]) {
      const header = { "X-LG-Expected-User": value };
      for (const response of [await read(header), await route.POST(jsonRequest("POST", url, {}, header))]) {
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { ok: false, error: "account_changed" });
        assert.match(response.headers.get("Cache-Control")!, /no-store/);
      }
    }
    for (const expected of [undefined, current]) {
      assert.equal((await (await read(expected)).json()).error, "forbidden", "owner check cannot grant entitlement");
      assert.equal((await route.POST(jsonRequest("POST", url, {}, expected))).status, 400, "existing input rules still apply");
    }
  } finally { await restore(); }
});
