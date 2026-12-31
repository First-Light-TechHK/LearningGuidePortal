import assert from "node:assert/strict";
import { test } from "node:test";
import { SESSION_COOKIE, clearCookies, isolate, jsonRequest, setCookie } from "../io/harness";
import { COURSE_ID as courseId, PREVIEW_LP as lessonId, readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";

test("lesson actions reject stale page owners before writing, without granting access through the header", async () => {
  const { restore } = await isolate("lesson-owner-");
  try {
    const store = await import("../../services/productStore");
    const events = await import("../../app/api/study/events/route");
    const preview = await import("../../app/api/study/preview/route");
    const mode = await import("../../app/api/courses/[courseId]/learning-mode/route");
    const a = await verifiedUser(store, "lesson-a@example.test");
    const b = await verifiedUser(store, "lesson-b@example.test");
    const data = await readProductData();
    for (const userId of [a.id, b.id]) {
      data.entitlements.push({ id: "scope-" + userId, userId, courseId, state: "active", scope: "course",
        scopeId: courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
    await writeProductData(data);
    const token = (await store.createSession(b.id)).token;
    const context = { params: Promise.resolve({ courseId }) };
    const target = { lessonId, accessContext: "entitled", mode: "text" };
    const actions = {
      open: (headers: Record<string, string>) => events.POST(jsonRequest("POST", "http://localhost/api/study/events",
        { courseId, lessonId, event: "open", clientEventId: "open" }, headers)),
      complete: (headers: Record<string, string>) => preview.POST(jsonRequest("POST", "http://localhost/api/study/preview",
        { courseId, lessonId, event: "complete", completeLesson: true, learningMode: "text", contentLanguage: "en-GB", clientEventId: "manual" }, headers)),
      entry: (headers: Record<string, string>) => mode.PUT(jsonRequest("PUT", "http://localhost/api/courses/" + courseId + "/learning-mode",
        { ...target, intent: "entry" }, headers), context),
      switch: (headers: Record<string, string>) => mode.PUT(jsonRequest("PUT", "http://localhost/api/courses/" + courseId + "/learning-mode",
        target, headers), context),
    };
    for (const [name, send] of Object.entries(actions)) {
      clearCookies();
      const current = { "X-LG-Expected-User": encodeURIComponent(b.id) };
      assert.equal((await send(current)).status, 401, name);
      setCookie(SESSION_COOKIE, token);
      const before = await readProductData();
      for (const expected of [encodeURIComponent(a.id), ""]) {
        const response = await send({ "X-LG-Expected-User": expected });
        assert.equal(response.status, 403, name);
        const body = await response.json();
        assert.equal(body.error ?? body.code, "account_changed", name);
        for (const id of [a.id, b.id]) assert.ok(!JSON.stringify(body).includes(id));
      }
      const after = await readProductData();
      for (const collection of ["users", "studyRecords", "studyEvents"]) {
        assert.deepEqual(after[collection], before[collection], name);
      }
      assert.equal((await send(current)).status, 200, name);
    }
    const persisted = await readProductData();
    assert.ok(persisted.studyEvents.some((event: { userId: string }) => event.userId === b.id));
    assert.ok(!persisted.studyEvents.some((event: { userId: string }) => event.userId === a.id));
  } finally {
    await restore();
  }
});
