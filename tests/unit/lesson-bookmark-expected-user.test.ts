import assert from "node:assert/strict";
import { test } from "node:test";
import { expectedUserHeaders } from "@/lib/expectedUser";
import { clearCookies, isolate, jsonRequest, SESSION_COOKIE, setCookie } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, verifiedUser } from "./helpers/my-learning";

test("a stale lesson cannot use a different learner's session for bookmark reads or writes", async () => {
  const { restore } = await isolate("bookmark-stale-session-");
  try {
    const store = await import("@/services/productStore");
    const { editProductData } = await import("@/repositories/productRepository");
    const route = await import("@/app/api/study/bookmarks/route");
    const url = "http://localhost/api/study/bookmarks";
    const a = await verifiedUser(store, "bookmark-first@example.test");
    const b = await verifiedUser(store, "bookmark-second@example.test");
    await editProductData(data => {
      for (const user of [a, b]) data.entitlements.push({
        id: "grant-" + user.id, userId: user.id, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
        state: "active", source: "purchase", validTo: "2099-01-01T00:00:00.000Z",
      });
    });
    const get = (headers?: Record<string, string>) => route.GET(new Request(`${url}?courseId=${COURSE_ID}`, { headers }));
    setCookie(SESSION_COOKIE, (await store.createSession(a.id)).token);
    const initial = (await (await get(expectedUserHeaders(a.id))).json()).data;
    const course = await store.getProductCourse(COURSE_ID);
    const lesson = course?.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP);
    assert.ok(lesson);
    const point = lesson.contents?.find(item => item.type !== "video" && item.active !== false);
    const payload = {
      courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: point?.id ?? null,
      paragraphId: `${point?.id ?? "body"}:paragraph:0`,
      contentVersion: initial.versions[PREVIEW_LP].text, textOffset: 6,
      expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "from-original-lesson",
    };
    setCookie(SESSION_COOKIE, (await store.createSession(b.id)).token);
    for (const attempt of [await get(expectedUserHeaders(a.id)),
      await route.POST(jsonRequest("POST", url, payload, expectedUserHeaders(a.id)))]) {
      assert.equal(attempt.status, 403);
      assert.deepEqual(await attempt.json(), { ok: false, error: "account_changed" });
    }
    assert.equal((await get({ "X-LG-Expected-User": "" })).status, 403);
    assert.equal((await get({ "X-LG-Expected-User": `${b.id}, ${a.id}` })).status, 403);
    assert.deepEqual((await (await get(expectedUserHeaders(b.id))).json()).data.bookmarks, {});
    const modern = await route.POST(jsonRequest("POST", url, payload, expectedUserHeaders(b.id)));
    assert.equal(modern.status, 200);
    assert.equal((await modern.json()).data.revision, 1);
    const legacy = await route.POST(jsonRequest("POST", url, payload));
    assert.equal(legacy.status, 200);
    assert.equal((await legacy.json()).data.revision, 1);
    clearCookies();
    assert.equal((await get(expectedUserHeaders(b.id))).status, 401);
  } finally {
    await restore();
  }
});
