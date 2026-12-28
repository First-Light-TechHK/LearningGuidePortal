import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, jsonRequest, SESSION_COOKIE, setCookie } from "../io/harness";
import { readProductData } from "./helpers/my-learning";
import type { ProductData } from "../../contracts/product";

test("a lesson left open across a session switch cannot act on the next learner's tutor data", async () => {
  const { restore } = await isolate("tutor-owner-");
  try {
    const store = await import("../../services/productStore");
    const { editProductData } = await import("../../repositories/productRepository");
    const chat = await import("../../app/api/ai-tutor/route");
    const feedback = await import("../../app/api/ai-tutor/feedback/route");
    const card = await import("../../app/api/courseware/route");
    const a = "A + 学员", b = "B + 学员", courseId = "modeling-life", lessonId = courseId + "-lesson-2";
    const at = new Date().toISOString();
    await editProductData(data => {
      for (const id of [a, b]) {
        data.users.push({ id, email: id[0] + "@example.invalid", emailVerifiedAt: at, nickname: "Learner", passwordHash: null,
          locale: "en-GB", status: "active", role: "student", createdAt: at, tutorFeedbackEnabled: true });
        data.entitlements.push({ id: "grant-" + id, userId: id, state: "active", scope: "course",
          scopeId: courseId, courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
        for (const lesson of [lessonId, "sibling"]) {
          data.conversations.push({ id: id + lesson, userId: id, courseId, lessonId: lesson, mode: "lecture",
            updatedAt: at, messages: [{ role: "user", content: "private " + id, createdAt: at }] });
        }
      }
    });
    const chatUrl = "http://localhost/api/ai-tutor";
    const reset = chatUrl + "?courseId=" + courseId + "&lessonId=" + lessonId + "&reset=1&mode=socratic";
    const prefs = chatUrl + "/feedback";
    const cardUrl = "http://localhost/api/courseware";
    const header = (id: string) => ({ "X-LG-Expected-User": encodeURIComponent(id) });
    const stale = header(a), valid = header(b);
    assert.equal((await chat.DELETE(jsonRequest("DELETE", reset, undefined, stale))).status, 401);
    setCookie(SESSION_COOKIE, (await store.createSession(b)).token);
    const { currentProductUserFromRequest } = await import("../../services/productAuth");
    assert.equal((await currentProductUserFromRequest(jsonRequest("GET", chatUrl)))?.id, b);
    const state = async () => {
      const data: ProductData = await readProductData();
      return { chats: data.conversations, prefs: data.users.map(u => [u.id, u.tutorFeedbackEnabled]) };
    };
    const before = await state();
    const body = { courseId, lessonId, message: "private", conversationId: b + lessonId, lastUserAt: at };
    const rejected = [
      await chat.GET(jsonRequest("GET", reset, undefined, stale)),
      await chat.POST(jsonRequest("POST", chatUrl, body, stale)),
      await chat.PATCH(jsonRequest("PATCH", chatUrl, body, stale)),
      await chat.DELETE(jsonRequest("DELETE", reset, undefined, stale)),
      await feedback.GET(jsonRequest("GET", prefs, undefined, stale)),
      await feedback.PATCH(jsonRequest("PATCH", prefs, { enabled: false }, stale)),
      await feedback.POST(jsonRequest("POST", prefs, {}, stale)),
      await card.GET(jsonRequest("GET", cardUrl, undefined, stale)),
      await card.PUT(jsonRequest("PUT", cardUrl, {}, stale)),
    ];
    const after = await state();
    assert.deepEqual({ statuses: rejected.map(r => r.status),
      original: after.chats.some(c => c.id === b + lessonId && c.messages.length === 1),
      preference: after.prefs.find(([id]) => id === b)?.[1] },
    { statuses: rejected.map(() => 403), original: true, preference: true });
    for (const r of rejected) assert.equal((await r.json()).code, "account_changed");
    assert.deepEqual(after, before);
    assert.equal((await chat.DELETE(jsonRequest("DELETE", reset, undefined, { ...valid, origin: "https://else.invalid" }))).status, 403);
    assert.deepEqual(await state(), before);
    // Only an omitted lesson may select the default. A retired lesson must never mutate it.
    const missing = chatUrl + "?courseId=" + courseId + "&lessonId=retired";
    const invalid = { ...body, lessonId: "retired" };
    const responses = [
      await chat.GET(jsonRequest("GET", missing, undefined, valid)),
      await chat.POST(jsonRequest("POST", chatUrl, invalid, valid)),
      await chat.PATCH(jsonRequest("PATCH", chatUrl, invalid, valid)),
      await chat.DELETE(jsonRequest("DELETE", missing, undefined, valid)),
      await chat.DELETE(jsonRequest("DELETE", missing + "&reset=1", undefined, valid)),
    ];
    assert.deepEqual(responses.map(r => r.status), [404, 404, 404, 404, 404]);
    assert.deepEqual(await state(), before);
    assert.equal((await chat.DELETE(jsonRequest("DELETE", chatUrl + "?courseId=" + courseId, undefined, valid))).status, 200);
    assert.deepEqual(await state(), before);
    assert.equal((await feedback.GET(jsonRequest("GET", prefs))).status, 200);
    assert.equal((await feedback.PATCH(jsonRequest("PATCH", prefs, { enabled: false }, valid))).status, 200);
    const ids: string[] = [];
    for (let n = 0; n < 2; n++) {
      const result = await chat.DELETE(jsonRequest("DELETE", reset, undefined, valid));
      assert.equal(result.status, 200);
      const { conversationId } = await result.json();
      assert.ok(typeof conversationId === "string" && conversationId.length > 0);
      ids.push(conversationId);
    }
    const final = await state();
    const ownLesson = final.chats.filter(c => c.userId === b && c.lessonId === lessonId);
    assert.equal(ownLesson.length, 1);
    assert.equal(ownLesson[0].id, ids[1]);
    assert.equal(ownLesson[0].mode, "socratic");
    assert.deepEqual(ownLesson[0].messages, []);
    assert.deepEqual(final.chats.filter(c => c.id !== ids[1]), before.chats.filter(c => c.id !== b + lessonId));
    assert.equal(final.prefs.find(([id]) => id === a)?.[1], true);
    assert.equal(final.prefs.find(([id]) => id === b)?.[1], false);
    const old = before.chats.find(c => c.id === b + lessonId)!;
    assert.equal(await store.saveTutorReplyIfUnchanged(old, old.messages, true), false);
    assert.deepEqual(await state(), final);
    await editProductData(data => { data.entitlements = data.entitlements.filter(e => e.userId !== b); });
    assert.equal((await chat.DELETE(jsonRequest("DELETE", reset, undefined, valid))).status, 403);
    assert.equal((await chat.GET(jsonRequest("GET", missing, undefined, valid))).status, 403);
    assert.deepEqual(await state(), final);
  } finally {
    await restore();
  }
});
