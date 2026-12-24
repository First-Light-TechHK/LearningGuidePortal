import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, setCookie, clearCookies, SESSION_COOKIE, jsonRequest } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, verifiedUser, purchaseCourse } from "./helpers/my-learning";
import { createMemoryOrm } from "../../services/migrationOrm";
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
