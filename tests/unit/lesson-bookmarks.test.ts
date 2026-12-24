import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, PRIVATE_LP, verifiedUser, purchaseCourse, readProductData, writeProductData } from "./helpers/my-learning";
import { lessonBookmarkContext } from "../../services/lessonBookmarkPolicy";
import { latestLessonBookmark } from "../../lib/lessonBookmarkDisplay";
import { resolveLessonEntry } from "../../services/lessonEntryPolicy";
import type { ProductCourse } from "../../services/productStore";

test("independent Lesson bookmarks keep exact positions, derive LPs, reject stale and unentitled writes", async () => {
  const { restore } = await isolate("lesson-bookmarks-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "bookmarks@example.test");
    const other = await verifiedUser(store, "bookmark-other@example.test");
    await assert.rejects(store.getLessonBookmarks(user.id, COURSE_ID));
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP)!;
    lesson.contents = [
      { id: "v1", type: "video", title: "One", mode: "lecture", url: "/lesson.mp4", startSeconds: 10, nodes: [] },
      { id: "v2", type: "video", title: "Two", mode: "lecture", url: "/lesson.mp4", startSeconds: 20, nodes: [] },
      { id: "t1", type: "text", title: "Text", mode: "lecture", html: "<p>First</p><p>Second</p>", nodes: [] },
    ];
    await writeProductData(data);
    const base = { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "video" as const, contentId: "v1", contentVersion: lessonBookmarkContext(course, PREVIEW_LP, "video").contentVersion, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "video-1", positionMs: 20_125 };
    assert.deepEqual((await store.getLessonBookmarks(user.id, COURSE_ID)).bookmarks, {});
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).syllabus.some(lesson => lesson.continuable), false);
    const first = await store.saveLessonBookmark(user.id, base);
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).bookmarkRevision, 1);
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).syllabus.find(lesson => lesson.lessonId === PREVIEW_LP)?.continuable, true);
    assert.equal(first.positionMs, 20_125); assert.equal(first.lpNumber, "1.2");
    assert.equal(await store.getCourseLearningMode(user.id, COURSE_ID), "video");
    assert.deepEqual(await store.saveLessonBookmark(user.id, base), first);
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).bookmarkRevision, 1, "idempotent replay does not invent a newer display revision");
    await assert.rejects(store.saveLessonBookmark(user.id, { ...base, clientEventId: "stale" }), /stale_bookmark/);
    await assert.rejects(store.saveLessonBookmark(user.id, { ...base, positionMs: 100 }), /event_conflict/);
    const backwards = await store.saveLessonBookmark(user.id, { ...base, expectedRevision: 1, expectedLessonRevision: 1, clientEventId: "video-2", positionMs: 100 });
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).bookmarkRevision, 2, "position-only changes advance the Course display revision");
    assert.equal(backwards.lpNumber, "1.1");
    const text = await store.saveLessonBookmark(user.id, { ...base, mode: "text", expectedLessonRevision: 2, positionMs: undefined, paragraphId: "t1:paragraph:1", contentId: "t1", contentVersion: lessonBookmarkContext(course, PREVIEW_LP, "text").contentVersion, clientEventId: "text-1" });
    assert.equal(text.lpNumber, "1.1");
    assert.equal(await store.getCourseLearningMode(user.id, COURSE_ID), "text", "a new Lesson inherits the Course's most recently used mode");
    const saved = (await store.getLessonBookmarks(user.id, COURSE_ID)).bookmarks[PREVIEW_LP];
    assert.equal(saved.video?.positionMs, 100); assert.equal(saved.text?.paragraphId, "t1:paragraph:1");
    assert.ok(saved.text!.updatedAt > saved.video!.updatedAt);
    assert.equal(latestLessonBookmark({ [PREVIEW_LP]: saved }, PREVIEW_LP, { video: base.contentVersion, text: 'changed' })?.mode, 'video');
    assert.equal(latestLessonBookmark({ [PREVIEW_LP]: saved }, PREVIEW_LP, { video: 'deleted', text: 'changed' }), undefined);
    await assert.rejects(store.saveLessonBookmark(other.id, base), /forbidden/);
    await assert.rejects(store.saveLessonBookmark(user.id, { ...base, lessonId: PRIVATE_LP }), /mode_unavailable|content_changed|invalid_content/);
    await assert.rejects(store.saveLessonBookmark(user.id, { ...base, expectedRevision: 2, contentVersion: "old", clientEventId: "old-content" }), /content_changed/);
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "complete", seconds: 0, clientEventId: "complete" });
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).syllabus.find(lesson => lesson.lessonId === PREVIEW_LP)?.continuable, undefined, "completed Lessons are not labelled Continue");
    assert.equal((await store.getCoursePage(COURSE_ID,user.id)).syllabus.find(lesson=>lesson.lessonId===PREVIEW_LP)?.completed,true);
    assert.deepEqual((await store.getLessonBookmarks(user.id, COURSE_ID)).bookmarks[PREVIEW_LP], saved);
    const reviewed = await store.saveLessonBookmark(user.id, { ...base, expectedRevision: 2, expectedLessonRevision: 3, clientEventId: "completed-review-halfway", positionMs: 50_555 });
    const reviewSnapshot = await store.getLessonBookmarks(user.id, COURSE_ID);
    assert.equal(reviewSnapshot.bookmarks[PREVIEW_LP].video?.positionMs, 50_555);
    assert.deepEqual(resolveLessonEntry({ lessonId: PREVIEW_LP, snapshot: reviewSnapshot, completed: true, courseMode: "text" }), { preferredMode: "video", initialContentId: reviewed.contentId, bookmarkRestore: "lp" });
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).syllabus.find(lesson => lesson.lessonId === PREVIEW_LP)?.completed, true, "saving a review checkpoint retains completion");
    const expired = await readProductData();
    expired.entitlements.filter((item: { userId: string }) => item.userId === user.id).forEach((item: { validTo: string }) => { item.validTo = "2000-01-01"; });
    await writeProductData(expired);
    await assert.rejects(store.saveLessonBookmark(user.id, { ...base, expectedRevision: 2 }), /forbidden/);
    assert.equal((await store.getCoursePage(COURSE_ID, user.id)).syllabus.some(lesson => lesson.continuable), false, "expired access never exposes Continue");
  } finally { await restore(); }
});

test("legacy video checkpoints with a matching content version display the current LP without a root", async () => {
  const { restore } = await isolate("lesson-bookmark-legacy-lp-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "legacy-lp@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP)!;
    const segment = { id: "segment", index: 0, offsetSeconds: 0, durationSeconds: 20 };
    lesson.contents = [
      { id: "root", type: "video", title: "Root", mode: "lecture", url: "/clip.mp4", videoSegment: segment, nodes: [] },
      { id: "v1", type: "video", title: "One", mode: "lecture", url: "/clip.mp4", startSeconds: 0, videoSegment: segment, nodes: [] },
      { id: "v2", type: "video", title: "Two", mode: "lecture", url: "/clip.mp4", startSeconds: 10, videoSegment: segment, nodes: [] },
    ];
    lesson.body = "";
    const context = lessonBookmarkContext(course, PREVIEW_LP, "video", "en-GB");
    data.studyRecords.push({
      id: "legacy-root-lp-record", userId: user.id, courseId: COURSE_ID, accessContext: "entitled",
      startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", currentLessonId: PREVIEW_LP,
      totalSeconds: 0, progress: 0, completedAt: null,
      lessonBookmarksByLanguage: {
        "en-GB": {
          [PREVIEW_LP]: {
            video: {
              mode: "video", contentId: "v1", positionMs: 12_000, language: "en-GB", lpNumber: "1.3",
              contentVersion: context.contentVersion, revision: 1, updatedAt: "2026-01-01T00:00:00.000Z", clientEventId: "legacy-root-lp",
            },
          },
        },
      },
    });
    await writeProductData(data);
    const snapshot = await store.getLessonBookmarks(user.id, COURSE_ID, "en-GB");
    assert.equal(snapshot.versions[PREVIEW_LP].video, context.contentVersion, "the legacy checkpoint still matches current content");
    assert.equal(snapshot.bookmarks[PREVIEW_LP]?.video?.contentId, "v1");
    assert.equal(snapshot.bookmarks[PREVIEW_LP]?.video?.lpNumber, "1.2", "root-inclusive legacy LPs are converted for display");
  } finally { await restore(); }
});

test("video LP excludes segment roots while text LP follows H1 learning points and supports anchor v2", async () => {
  const { restore } = await isolate("lesson-bookmark-lp-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "lp@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP)!;
    lesson.contents = [
      { id: "root", type: "video", title: "Root", mode: "lecture", url: "/clip.mp4", videoSegment: { id: "segment", index: 0, offsetSeconds: 0, durationSeconds: 10 }, nodes: [] },
      { id: "v1", type: "video", title: "One", mode: "lecture", url: "/clip.mp4", startSeconds: 0, videoSegment: { id: "segment", index: 0, offsetSeconds: 0, durationSeconds: 10 }, nodes: [] },
      { id: "v2", type: "video", title: "Two", mode: "lecture", url: "/clip.mp4", startSeconds: 5, videoSegment: { id: "segment", index: 0, offsetSeconds: 0, durationSeconds: 10 }, nodes: [] },
      { id: "t1", type: "text", title: "Reading", mode: "lecture", html: "<h1>First</h1><p>a</p><h1>Second</h1><p>b</p>", nodes: [] },
      { id: "t2", type: "text", title: "Empty reading", mode: "lecture", html: "", nodes: [] },
    ];
    await writeProductData(data);
    const context = lessonBookmarkContext(course, PREVIEW_LP, "video");
    const rootBookmark = await store.saveLessonBookmark(user.id, { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "video", contentId: "v2", contentVersion: context.contentVersion, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "root-lp", positionMs: 6000 });
    assert.equal(rootBookmark.lpNumber, "1.2", "segment roots do not occupy video LP ordinals");

    const textContext = lessonBookmarkContext(course, PREVIEW_LP, "text");
    const secondH1 = await store.saveLessonBookmark(user.id, { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: "t1", contentVersion: textContext.contentVersion, expectedRevision: 0, expectedLessonRevision: 1, clientEventId: "text-v2", paragraphId: "t1:paragraph:3", anchorVersion: 2 });
    assert.equal(secondH1.lpNumber, "1.2", "the block after the second H1 maps to the second learning point");
    assert.equal(secondH1.anchorVersion, 2);
    const oldAnchor = await store.saveLessonBookmark(user.id, { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: "t1", contentVersion: textContext.contentVersion, expectedRevision: 1, expectedLessonRevision: 2, clientEventId: "text-old", paragraphId: "t1:paragraph:1" });
    assert.equal(oldAnchor.lpNumber, "1.1", "old text anchors keep the content-ordinal LP");
    assert.equal(oldAnchor.anchorVersion, undefined);
    await assert.rejects(store.saveLessonBookmark(user.id, { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: "t1", contentVersion: textContext.contentVersion, expectedRevision: 2, expectedLessonRevision: 3, clientEventId: "text-out-of-range", paragraphId: "t1:paragraph:9", anchorVersion: 2 }), /invalid_paragraph/);
    const emptyReading = await store.saveLessonBookmark(user.id, { courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "text", contentId: "t2", contentVersion: textContext.contentVersion, expectedRevision: 2, expectedLessonRevision: 3, clientEventId: "text-empty-reading", paragraphId: "t2:paragraph:0", anchorVersion: 2 });
    assert.equal(emptyReading.paragraphId, "t2:paragraph:0", "empty text points keep the client's content-level v2 anchor");
  } finally { await restore(); }
});

test("course page exposes recommendation, last viewed and entitlement scope for the requested language", async () => {
  const { restore } = await isolate("course-page-recommendation-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "recommendation@example.test");
    await purchaseCourse(store, user.id);
    const initial = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(initial.recommendedLessonId, PREVIEW_LP);
    assert.equal(initial.lastViewedLessonId, null);
    assert.equal(initial.entitlementScope, "course");
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PRIVATE_LP, event: "open", seconds: 0, clientEventId: "recommend-open" });
    const opened = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(opened.recommendedLessonId, PRIVATE_LP);
    assert.equal(opened.lastViewedLessonId, PRIVATE_LP);
    assert.equal(opened.actionLessonId, PRIVATE_LP);
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PRIVATE_LP, event: "complete", seconds: 0, clientEventId: "recommend-complete" });
    const next = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(next.lastViewedLessonId, PRIVATE_LP);
    assert.equal(next.recommendedLessonId, PREVIEW_LP, "a completed last-viewed Lesson wraps to the first unfinished Lesson");
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "complete", seconds: 0, clientEventId: "recommend-complete-first" });
    const complete = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(complete.recommendedLessonId, null, "all completed Lessons have no recommendation");
    assert.equal(complete.actionLessonId, PREVIEW_LP, "actionLessonId remains a compatibility fallback");
  } finally { await restore(); }
});

test("a completed Lesson without a valid bookmark starts from the beginning in its recently used mode", async () => {
  const { restore } = await isolate("completed-recent-mode-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "completed-mode@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === PREVIEW_LP)!;
    lesson.contents = [
      { id: "recent-video", type: "video", title: "Video", mode: "lecture", url: "/recent.mp4", startSeconds: 0, nodes: [] },
      { id: "recent-text", type: "text", title: "Text", mode: "lecture", html: "<p>Reading</p>", nodes: [] },
    ];
    await writeProductData(data);
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PREVIEW_LP, learningMode: "text", contentId: "recent-text", event: "complete", seconds: 0, clientEventId: "completed-in-text" });
    const session = await store.readLessonSession(COURSE_ID, user.id, "en-GB", PREVIEW_LP);
    assert.ok(session.status === "available");
    assert.equal(session.preferredMode, null, "no explicit language preference was saved");
    assert.equal(session.mode, "text", "completion without a checkpoint starts in the most recently used mode");
    assert.deepEqual(session.bookmarkSnapshot?.bookmarks, {});
    assert.deepEqual(resolveLessonEntry({ lessonId: PREVIEW_LP, snapshot: session.bookmarkSnapshot!, completed: true, courseMode: session.mode, availableModes: ["video", "text"] }),
      { preferredMode: "text", initialContentId: null, bookmarkRestore: "start" });
  } finally { await restore(); }
});
