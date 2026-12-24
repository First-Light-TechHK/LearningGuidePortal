import assert from "node:assert/strict";
import { test } from "node:test";
import type { LessonBookmark, LessonBookmarks } from "../../contracts/lesson-bookmark";
import type { ProductStudyEvent } from "../../contracts/product";
import {
  latestValidBookmarkForLesson,
  recommendContinueLesson,
  resolveLastViewedLesson,
} from "../../lib/learningRecommendation";

const lessons = [{ id: "one" }, { id: "two" }, { id: "three" }];

const bookmark = (mode: "video" | "text", contentVersion: string, updatedAt: string, extra: Partial<LessonBookmark> = {}): LessonBookmark => ({
  mode,
  contentId: mode === "video" ? "v1" : "t1",
  ...(mode === "video" ? { positionMs: 5000 } : { paragraphId: "t1:paragraph:0" }),
  language: "en-GB",
  contentVersion,
  revision: 1,
  clientEventId: `${mode}-${updatedAt}`,
  updatedAt,
  lpNumber: "1.1",
  ...extra,
});

const event = (lessonId: string, extra: Partial<ProductStudyEvent> = {}): ProductStudyEvent => ({
  id: `e-${lessonId}-${extra.clientEventId ?? "x"}`,
  userId: "user",
  courseId: "course",
  lessonId,
  event: "open",
  seconds: 0,
  clientEventId: `e-${lessonId}`,
  createdAt: "2026-12-24T00:00:00.000Z",
  ...extra,
});

test("recommendation picks the first unfinished lesson without a last-viewed lesson", () => {
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: [], lastViewedLessonId: null })?.lessonId, "one");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one"], lastViewedLessonId: null })?.lessonId, "two");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one", "two", "three"], lastViewedLessonId: null }), null);
  assert.equal(recommendContinueLesson({ lessons: [], completedLessonIds: [] }), null);
});

test("an unfinished last-viewed lesson is recommended with its latest valid bookmark", () => {
  const bookmarks: LessonBookmarks = {
    two: {
      video: bookmark("video", "v-valid", "2026-12-24T01:00:00.000Z", { positionMs: 1000 }),
      text: bookmark("text", "t-valid", "2026-12-24T02:00:00.000Z", { contentId: "t2", paragraphId: "t2:paragraph:1" }),
    },
  };
  const chosen = recommendContinueLesson({
    lessons, completedLessonIds: [], lastViewedLessonId: "two", bookmarks,
    versions: { two: { video: "v-valid", text: "t-valid" } },
  });
  assert.deepEqual(chosen, {
    lessonId: "two",
    bookmark: bookmarks.two!.text,
    mode: "text",
    lpNumber: "1.1",
  });
  const withoutBookmark = recommendContinueLesson({ lessons, completedLessonIds: [], lastViewedLessonId: "two" });
  assert.deepEqual(withoutBookmark, { lessonId: "two", bookmark: null, mode: null, lpNumber: null });
});

test("a completed last-viewed lesson moves to the next unfinished lesson and wraps to the start", () => {
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one"], lastViewedLessonId: "one" })?.lessonId, "two");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one", "two"], lastViewedLessonId: "two" })?.lessonId, "three");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["two"], lastViewedLessonId: "two" })?.lessonId, "three", "skip a completed last-viewed Lesson to the next unfinished one");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one", "three"], lastViewedLessonId: "three" })?.lessonId, "two", "wrap to the first unfinished Lesson from the start");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one", "two", "three"], lastViewedLessonId: "three" }), null);
  const target = recommendContinueLesson({ lessons, completedLessonIds: ["one"], lastViewedLessonId: "one" });
  assert.equal(target?.bookmark, null, "a completed lesson without a bookmark still recommends the next unfinished lesson as Not started");
});

test("a deleted or hidden last-viewed lesson falls back to the first unfinished lesson", () => {
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: ["one"], lastViewedLessonId: "gone" })?.lessonId, "two");
  assert.equal(recommendContinueLesson({ lessons, completedLessonIds: [], lastViewedLessonId: "gone" })?.lessonId, "one");
});

test("bookmark selection ignores invalid content versions and later updatedAt wins across modes", () => {
  const bookmarks: LessonBookmarks = {
    two: {
      video: bookmark("video", "old-version", "2026-12-24T09:00:00.000Z", { lpNumber: "9.9" }),
      text: bookmark("text", "t-valid", "2026-12-24T03:00:00.000Z"),
    },
  };
  assert.equal(latestValidBookmarkForLesson(bookmarks, { video: "current", text: "t-valid" }, "two")?.mode, "text");
  assert.equal(latestValidBookmarkForLesson(bookmarks, { video: "current", text: "other" }, "two"), undefined);
  assert.equal(latestValidBookmarkForLesson(bookmarks, undefined, "two")?.mode, "video", "callers without versions accept any stored bookmark");
  assert.equal(latestValidBookmarkForLesson(bookmarks, { video: "old-version", text: "t-valid" }, "two")?.mode, "video");
});

test("last-viewed resolution prefers an explicit visible cursor and otherwise uses language-filtered events and bookmarks", () => {
  assert.equal(resolveLastViewedLesson({ lessons, language: "en-GB" }), null);
  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB",
    lastViewedByLanguage: { "en-GB": { lessonId: "two", at: "2026-12-24T01:00:00.000Z" } },
    events: [event("three", { createdAt: "2026-12-24T05:00:00.000Z" })],
  }), "two", "a valid explicit cursor takes priority");

  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB",
    lastViewedByLanguage: { "en-GB": { lessonId: "deleted", at: "2026-12-24T06:00:00.000Z" } },
    events: [
      event("one", { createdAt: "2026-12-24T01:00:00.000Z" }),
      event("two", { createdAt: "2026-12-24T02:00:00.000Z" }),
    ],
  }), "two");
  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB",
    lastViewedByLanguage: { "en-GB": { lessonId: "deleted", at: "2026-12-24T06:00:00.000Z" } },
  }), null);

  assert.equal(resolveLastViewedLesson({
    lessons, language: "zh-CN",
    events: [
      event("one", { contentLanguage: "en-GB", createdAt: "2026-12-24T03:00:00.000Z" }),
      event("two", { contentLanguage: "zh-CN", createdAt: "2026-12-24T01:00:00.000Z" }),
      event("three", { effectiveContentLanguage: "zh-CN", event: "complete", createdAt: "2026-12-24T04:00:00.000Z" }),
    ],
  }), "three");
  assert.equal(resolveLastViewedLesson({
    lessons, language: "zh-CN",
    events: [event("one", { contentLanguage: "en-GB" })],
  }), null, "events from another learning language do not leak into this language");

  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB",
    events: [event("one", { createdAt: "2026-12-24T01:00:00.000Z" })],
    bookmarks: { two: { text: bookmark("text", "t-valid", "2026-12-24T02:00:00.000Z") } },
    versions: { two: { text: "t-valid" } },
  }), "two", "a newer valid bookmark counts as a last-viewed record");
  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB",
    events: [event("one", { createdAt: "2026-12-24T01:00:00.000Z" })],
    bookmarks: { two: { text: bookmark("text", "stale", "2026-12-24T02:00:00.000Z") } },
    versions: { two: { text: "current" } },
  }), "one", "an outdated bookmark cannot replace the latest visible record");
});

test("legacy bookmarks whose stored language is the old site locale remain last-viewed candidates", () => {
  // A pre-upgrade bookmark on an English-only Lesson viewed at zh-CN was keyed
  // under en-GB but carried language:"zh-CN". The snapshot is already scoped to
  // the Lesson's track, so a stored site-locale label must not discard it.
  const legacy = bookmark("text", "t-legacy", "2026-12-24T02:00:00.000Z", { language: "zh-CN", contentId: "t1", paragraphId: "t1:paragraph:0" });
  const bookmarks: LessonBookmarks = { two: { text: legacy } };
  const versions = { two: { text: "t-legacy" } };
  assert.equal(resolveLastViewedLesson({
    lessons, language: "zh-CN",
    lessonLanguage: () => "en-GB",
    bookmarks, versions,
  }), "two");
  assert.equal(resolveLastViewedLesson({
    lessons, language: "zh-CN",
    lessonLanguage: () => "en-GB",
    events: [event("one", { contentLanguage: "en-GB", createdAt: "2026-12-24T01:00:00.000Z" })],
    bookmarks, versions,
  }), "two");
  assert.equal(recommendContinueLesson({
    lessons, completedLessonIds: [], lastViewedLessonId: "two", bookmarks, versions,
  })?.lessonId, "two");
});

test("a visible legacy cursor is a last-viewed fallback only when no current record exists", () => {
  assert.equal(resolveLastViewedLesson({ lessons, language: "en-GB", legacyLessonId: "two" }), "two");
  assert.equal(resolveLastViewedLesson({ lessons, language: "en-GB", legacyLessonId: "gone" }), null,
    "a hidden or deleted legacy cursor is not a last-viewed Lesson");
  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB", legacyLessonId: "three",
    lastViewedByLanguage: { "en-GB": { lessonId: "one", at: "2026-12-24T01:00:00.000Z" } },
  }), "one", "an explicit cursor wins over the legacy aggregate cursor");
  assert.equal(resolveLastViewedLesson({
    lessons, language: "en-GB", legacyLessonId: "three",
    bookmarks: { two: { text: bookmark("text", "t-valid", "2026-12-24T02:00:00.000Z") } },
    versions: { two: { text: "t-valid" } },
  }), "two", "a current-version checkpoint wins over the legacy aggregate cursor");
});

test("last-viewed resolution supports per-lesson effective languages on a mixed course", () => {
  const events = [
    event("one", { contentLanguage: "zh-CN", effectiveContentLanguage: "zh-CN", createdAt: "2026-12-24T01:00:00.000Z" }),
    event("two", { contentLanguage: "zh-CN", effectiveContentLanguage: "en-GB", createdAt: "2026-12-24T02:00:00.000Z" }),
  ];
  const resolve = (overrides: Partial<Parameters<typeof resolveLastViewedLesson>[0]> = {}) => resolveLastViewedLesson({
    lessons, language: "zh-CN", events,
    lessonLanguage: id => (id === "two" ? "en-GB" : "zh-CN"),
    eventLanguage: e => e.effectiveContentLanguage ?? e.contentLanguage ?? "zh-CN",
    ...overrides,
  });
  assert.equal(resolve(), "two");
  assert.equal(resolve({
    events,
    lastViewedByLanguage: { "zh-CN": { lessonId: "one", at: "2026-12-24T05:00:00.000Z" } },
  }), "one");
  assert.equal(resolve({
    events,
    lastViewedByLanguage: { "en-GB": { lessonId: "two", at: "2026-12-24T04:00:00.000Z" } },
  }), "two", "a cursor from another track cannot replace records for the current track");
});
