import assert from "node:assert/strict";
import { test } from "node:test";
import { createLessonBookmarkSyncStorage } from "@/lib/lessonBookmarkSync";

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

const input = (id: string, contentId = "a") => ({ courseId: "course", lessonId: "lesson", mode: "video" as const,
  language: "en-GB" as const, contentVersion: "v1", contentId, positionMs: 1500,
  expectedRevision: 0, expectedLessonRevision: 0, clientEventId: id });

test("two unsent editions of one lesson cannot overwrite or acknowledge each other", () => {
  const storage = memoryStorage();
  const queue = (version: string) => createLessonBookmarkSyncStorage("lesson-key", () => storage, version);
  queue("v1").rememberRequest(input("old"));
  assert.equal(queue("v2").read(), null);
  const next = { ...input("new"), contentVersion: "v2" };
  queue("v2").rememberRequest(next);
  assert.equal(queue("v1").read()?.request?.clientEventId, "old");
  assert.equal(queue("v1").clearIfRequest(input("old")), true);
  assert.equal(queue("v2").read()?.request?.clientEventId, "new");
  assert.equal(queue("v2").clearIfRequest(next), true);
  assert.equal(queue("v1").read(), null);
});

test("a sampled position survives reload before the first network flush", () => {
  const storage = memoryStorage();
  const firstPage = createLessonBookmarkSyncStorage("lesson-key", () => storage);
  firstPage.rememberLatest({ contentId: "b", positionMs: 3400 }, "v1", "en-GB", 0, 0);
  const nextPage = createLessonBookmarkSyncStorage("lesson-key", () => storage);
  assert.deepEqual(nextPage.read(), { latest: { contentId: "b", positionMs: 3400 }, contentVersion: "v1", language: "en-GB", latestRevision: 0, latestLessonRevision: 0 });
});

test("an old session acknowledgement cannot clear a newer session's request", () => {
  const storage = memoryStorage();
  const key = "lesson-key";
  const oldPage = createLessonBookmarkSyncStorage(key, () => storage);
  const newPage = createLessonBookmarkSyncStorage(key, () => storage);
  oldPage.rememberRequest(input("old"));
  newPage.rememberRequest(input("new", "b"));
  assert.equal(oldPage.clearIfRequest(input("old")), false);
  assert.equal(newPage.read()?.request?.clientEventId, "new");
});

test("offline segment changes retain the idempotent request and newest position together", () => {
  const storage = memoryStorage();
  const page = createLessonBookmarkSyncStorage("lesson-key", () => storage);
  const request = input("offline-a", "a");
  page.rememberRequest(request, request);
  page.rememberLatest({ contentId: "b", positionMs: 3400 }, "v1", "en-GB", 0, 0);
  const recovered = createLessonBookmarkSyncStorage("lesson-key", () => storage).read();
  assert.equal(recovered?.request?.clientEventId, "offline-a");
  assert.deepEqual(recovered?.latest, { contentId: "b", positionMs: 3400 });
});

test("a late acknowledgement preserves a newer position attached to the same request id", () => {
  const storage = memoryStorage();
  const key = "lesson-key";
  const oldPage = createLessonBookmarkSyncStorage(key, () => storage);
  const newPage = createLessonBookmarkSyncStorage(key, () => storage);
  const request = input("same-id", "a");
  oldPage.rememberRequest(request, request);
  newPage.rememberRequest(request, { contentId: "b", positionMs: 3400 });
  assert.equal(oldPage.clearIfRequest(request), false);
  assert.deepEqual(oldPage.read()?.latest, { contentId: "b", positionMs: 3400 });
});

test("a late acknowledgement preserves a newer line within the same paragraph", () => {
  const storage = memoryStorage();
  const queue = createLessonBookmarkSyncStorage("lesson-key", () => storage);
  const request = { courseId: "course", lessonId: "lesson", mode: "text" as const, language: "en-GB" as const,
    contentVersion: "v1", contentId: "a", paragraphId: "a:paragraph:2", textOffset: 17, lineOffsetPx: 1,
    expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "first-line" };
  const latest = { contentId: request.contentId, paragraphId: request.paragraphId, textOffset: 28, lineOffsetPx: 4 };
  queue.rememberRequest(request, latest);
  assert.equal(queue.clearIfRequest(request), false);
  assert.deepEqual(queue.read()?.latest, latest);
});
