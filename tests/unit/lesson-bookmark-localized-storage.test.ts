import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { LessonBookmarkInput } from "../../contracts/lesson-bookmark";
import type { LessonContent } from "../../contracts/lesson-content";
import type { ProductCourse } from "../../services/productStore";
import { resolveLessonEntry } from "../../services/lessonEntryPolicy";
import { isolate } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, PRIVATE_LP, purchaseCourse, readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";

const lessonId = PREVIEW_LP;
const video = (id: string, url: string, startSeconds?: number): LessonContent =>
  ({ id, url, startSeconds, title: id, type: "video", mode: "lecture", nodes: [] });

async function prepareCourse(contents: LessonContent[], variants?: Record<string, { contents: LessonContent[]; durationSeconds: number }>) {
  const store = await import("../../services/productStore");
  const user = await verifiedUser(store, "localized-bookmarks@example.test");
  await purchaseCourse(store, user.id);
  const updateCourse = async (next: LessonContent[], mediaByLanguage = variants) => {
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === lessonId)!;
    course.defaultContentLanguage = "en-GB";
    lesson.contents = next;
    lesson.mediaByLanguage = mediaByLanguage;
    if (mediaByLanguage) lesson.body = "";
    await writeProductData(data);
  };
  await updateCourse(contents);
  const read = (language?: LessonBookmarkInput["language"]) => store.getLessonBookmarks(user.id, COURSE_ID, language);
  const save = (input: Omit<LessonBookmarkInput, "courseId" | "lessonId">) =>
    store.saveLessonBookmark(user.id, { courseId: COURSE_ID, lessonId, ...input });
  return { read, save, store, updateCourse, userId: user.id };
}

test("localized media keeps each language's checkpoint and revisions across interleaved writes", async () => {
  const { restore } = await isolate("localized-bookmarks-");
  try {
    const en = video("en-intro", "/en.mp4");
    const zh = video("zh-intro", "/zh.mp4");
    const { read, save, store, userId } = await prepareCourse([en], {
      "en-GB": { contents: [en], durationSeconds: 10 },
      "zh-CN": { contents: [zh], durationSeconds: 10 },
    });
    const english: Omit<LessonBookmarkInput, "courseId" | "lessonId"> = {
      mode: "video", language: "en-GB", contentId: en.id, contentVersion: (await read("en-GB")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 2150, clientEventId: "en-1",
    };
    const chinese = {
      ...english, language: "zh-CN" as const, contentId: zh.id, contentVersion: (await read("zh-CN")).versions[lessonId].video!,
      positionMs: 3150, clientEventId: "zh-1",
    };
    const [savedEnglish, savedChinese] = await Promise.all([save(english), save(chinese)]);
    assert.equal(savedEnglish.revision, 1);
    assert.equal(savedChinese.revision, 1);
    assert.deepEqual((await read("en-GB")).bookmarks[lessonId].video, savedEnglish);
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId].video, savedChinese);
    const latestEnglish = await save({ ...english, expectedRevision: 1, expectedLessonRevision: 1, positionMs: 4150, clientEventId: "en-2" });
    assert.equal(latestEnglish.revision, 2);
    assert.deepEqual(await save(chinese), savedChinese);
    await assert.rejects(save({ ...english, clientEventId: "stale-en" }), /stale_bookmark/);
    for (const [locale, point] of [["en-GB", en], ["zh-CN", zh]] as const) {
      const card = (await store.getLearningDashboard(userId, locale)).overview.courses.find(item => item.courseId === COURSE_ID)!;
      const page = await store.getCoursePage(COURSE_ID, userId, locale);
      assert.equal(page.bookmarkRevision, 3);
      assert.equal(card.bookmarkRevision, 3, "revisions count all tracks while resume stays local");
      assert.equal(card.currentContentId, point.id);
      assert.equal(card.currentLessonId, page.lastViewedLessonId);
      assert.equal(page.syllabus.find(item => item.lessonId === lessonId)?.continuable, true);
      assert.ok((await read(locale)).versions[PRIVATE_LP].text, "the Lesson API must still issue versions for unsaved checkpoints");
    }
    await store.recordStudyEvent({ userId, courseId: COURSE_ID, lessonId, event: "open", seconds: 0, clientEventId: "open-after-save" });
    assert.deepEqual((await read("en-GB")).bookmarks[lessonId].video, latestEnglish);
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId].video, savedChinese);
  } finally { await restore(); }
});

test("the same fallback media keeps a shared bookmark across interface languages", async () => {
  const { restore } = await isolate("fallback-bookmarks-");
  try {
    const point = video("legacy", "/shared.mp4");
    const { read, save } = await prepareCourse([point]);
    const bookmark = await save({
      mode: "video", language: "en-GB", contentId: point.id, contentVersion: (await read("en-GB")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 5700, clientEventId: "shared-1",
    });
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId].video, bookmark);
  } finally { await restore(); }
});

test("an existing language-tagged bookmark fills only the matching localized media slot", async () => {
  const { restore } = await isolate("existing-localized-bookmark-");
  try {
    const en = video("en-root", "/english.mp4");
    const zh = video("zh-root", "/chinese.mp4");
    const { read, save, userId } = await prepareCourse([en], {
      "en-GB": { contents: [en], durationSeconds: 10 },
      "zh-CN": { contents: [zh], durationSeconds: 10 },
    });
    const contentVersion = (await read("zh-CN")).versions[lessonId].video!;
    const data = await readProductData();
    const existing = { mode: "video", language: "zh-CN", contentId: zh.id, contentVersion, positionMs: 3500,
      revision: 4, updatedAt: "2025-01-01T00:00:00.000Z", lpNumber: "1.1", clientEventId: "old-zh" };
    data.studyRecords.push({ id: "legacy-study-row", userId, courseId: COURSE_ID, accessContext: "entitled",
      startedAt: existing.updatedAt, updatedAt: existing.updatedAt, currentLessonId: lessonId,
      totalSeconds: 0, progress: 0, completedAt: null, lessonBookmarks: { [lessonId]: { video: existing } } });
    await writeProductData(data);
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId]?.video, existing);
    assert.equal((await read("en-GB")).bookmarks[lessonId]?.video, undefined);
    const firstEnglish = await save({
      mode: "video", language: "en-GB", contentId: en.id, contentVersion: (await read("en-GB")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 1700, clientEventId: "first-en",
    });
    assert.equal(firstEnglish.revision, 1);
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId]?.video, existing);
  } finally { await restore(); }
});

test("upgrading a legacy video with learning points preserves its checkpoint until the source changes", async () => {
  const { restore } = await isolate("legacy-chapter-bookmark-");
  try {
    const intro = video("L01-video-intro", "/old.mp4", 0);
    const chapter = video("L01-video-chapter", "/old.mp4", 2);
    const { read, save, store, updateCourse, userId } = await prepareCourse([intro, chapter]);
    const contentVersion = (await read("en-GB")).versions[lessonId].video!;
    await save({ mode: "video", language: "en-GB", contentId: chapter.id, contentVersion, positionMs: 3150,
      expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "legacy-chapter" });
    const segment = { id: `legacy:${lessonId}:en-GB`, index: 0, offsetSeconds: 0, durationSeconds: 5 };
    const root = { ...video("L01-video", "/old.mp4"), videoSegment: segment };
    const extra = { ...video("new-clip", "/second.mp4"),
      videoSegment: { id: "second", index: 1, offsetSeconds: 5, durationSeconds: 5 } };
    const upgraded = [root, { ...intro, videoSegment: segment }, { ...chapter, videoSegment: segment }, extra];
    await updateCourse(upgraded);
    const snapshot = await read("en-GB");
    assert.equal(snapshot.bookmarks[lessonId]?.video?.positionMs, 3150);
    assert.equal(snapshot.bookmarks[lessonId]?.video?.contentVersion, snapshot.versions[lessonId].video);
    assert.equal(snapshot.bookmarks[lessonId]?.video?.lpNumber, "1.2", "segment roots do not occupy video LP ordinals");
    assert.deepEqual(resolveLessonEntry({ lessonId, snapshot, completed: false, courseMode: "video" }),
      { preferredMode: "video", initialContentId: chapter.id, bookmarkRestore: "lp" });
    assert.equal((await store.getCoursePage(COURSE_ID, userId)).syllabus.find(item => item.lessonId === lessonId)?.continuable, true);

    await updateCourse(upgraded.map(point => point === upgraded[2] ? { ...point, id: "renamed-without-alias" } : point));
    const renamed = await read("en-GB");
    assert.equal(resolveLessonEntry({ lessonId, snapshot: renamed, completed: false, courseMode: "video" }).bookmarkRestore, "start");

    await updateCourse(upgraded.map(point => point.videoSegment?.id === segment.id ? { ...point, url: "/replacement.mp4" } : point));
    const replaced = await read("en-GB");
    assert.deepEqual(resolveLessonEntry({ lessonId, snapshot: replaced, completed: false, courseMode: "video" }),
      { preferredMode: "video", initialContentId: null, bookmarkRestore: "start" });
  } finally { await restore(); }
});

test("language-specific mode entry and completion use the requested edition", async () => {
  const { restore } = await isolate("localized-study-");
  try {
    const text: LessonContent = { id: "en", title: "Reading", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] };
    const zh = video("zh", "/chinese.mp4");
    const { store, userId } = await prepareCourse([text], {
      "en-GB": { contents: [text], durationSeconds: 0 },
      "zh-CN": { contents: [zh], durationSeconds: 8 },
    });
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    for (const section of course.sections) for (const lesson of section.lessons) lesson.durationMinutes = 0;
    await writeProductData(data);
    const result = await store.saveCourseLearningMode(userId, COURSE_ID, "video", lessonId, "entitled", "entry", "zh-CN");
    assert.deepEqual(result.position, { lessonId, contentId: zh.id });
    const record = await store.recordStudyEvent({
      userId, courseId: COURSE_ID, lessonId, event: "complete", seconds: 10,
      clientEventId: "zh-complete", learningMode: "video", contentId: zh.id, contentLanguage: "zh-CN",
    });
    assert.equal(record?.totalSeconds, 8);
    assert.equal(record?.knowledgePositionsByLanguage?.["zh-CN"]?.video?.contentId, zh.id);
    const overview = await store.getLearningOverview(userId, "zh-CN");
    assert.equal(overview.courses.find(course => course.courseId === COURSE_ID)?.mode, "video");
    assert.ok(overview.courses.find(course => course.courseId === COURSE_ID)?.completedLessonIds.includes(lessonId));
    assert.equal((await store.getLearningOverview(userId, "en-GB")).courses.find(course => course.courseId === COURSE_ID)?.completedLessonIds.includes(lessonId), false, "Chinese completion does not complete the English track");
  } finally { await restore(); }
});


test("a historical single-source root can resume after an ID upgrade when the original asset hash matches", async () => {
  const { restore } = await isolate("legacy-root-alias-");
  try {
    const en = video("en-root", "/english.mp4");
    const old = video("L01-video", "/chinese.mp4");
    const { read, save, updateCourse } = await prepareCourse([en], {
      "en-GB": { contents: [en], durationSeconds: 5 },
      "zh-CN": { contents: [old], durationSeconds: 5 },
    });
    const contentVersion = (await read("zh-CN")).versions[lessonId].video!;
    await save({ mode: "video", language: "zh-CN", contentId: old.id, contentVersion, positionMs: 3000,
      expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "legacy-root" });
    const root = { ...old, id: "localized-hash-id",
      videoSegment: { id: `legacy:${lessonId}:zh-CN`, index: 0, offsetSeconds: 0, durationSeconds: 5 } };
    const next = { ...video("new-clip", "/another.mp4"),
      videoSegment: { id: "second", index: 1, offsetSeconds: 5, durationSeconds: 5 } };
    await updateCourse([en], { "en-GB": { contents: [en], durationSeconds: 5 }, "zh-CN": { contents: [root, next], durationSeconds: 10 } });
    const snapshot = await read("zh-CN");
    assert.deepEqual(resolveLessonEntry({ lessonId, snapshot, completed: false, courseMode: "video" }),
      { preferredMode: "video", initialContentId: root.id, bookmarkRestore: "lp" });
    assert.equal(snapshot.bookmarks[lessonId]?.video?.positionMs, 3000);
  } finally { await restore(); }
});

test("bookmark media identity ignores signing refreshes but distinguishes object versions and segments", async () => {
  const { restore } = await isolate("bookmark-media-identity-");
  try {
    const root = { ...video("same-point", "/video.mp4?versionId=one&X-Amz-Signature=old"),
      videoSegment: { id: "original", index: 0, offsetSeconds: 0, durationSeconds: 5 } };
    const { read, save, updateCourse } = await prepareCourse([root]);
    const contentVersion = (await read()).versions[lessonId].video!;
    await save({ mode: "video", contentId: root.id, contentVersion, positionMs: 2200,
      expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "version-one" });

    const signedAgain = { ...root, url: "/video.mp4?versionId=one&X-Amz-Signature=new" };
    await updateCourse([signedAgain]);
    assert.equal((await read()).versions[lessonId].video, contentVersion);

    await updateCourse([{ ...signedAgain, url: "/video.mp4?versionId=two&X-Amz-Signature=new" }]);
    const replaced = await read();
    assert.notEqual(replaced.versions[lessonId].video, contentVersion);
    assert.equal(resolveLessonEntry({ lessonId, snapshot: replaced, completed: false, courseMode: "video" }).bookmarkRestore, "start");

    await updateCourse([{ ...signedAgain, videoSegment: { ...root.videoSegment, id: "replacement" } }]);
    const differentSegment = await read();
    assert.notEqual(differentSegment.versions[lessonId].video, contentVersion);
    assert.equal(resolveLessonEntry({ lessonId, snapshot: differentSegment, completed: false, courseMode: "video" }).bookmarkRestore, "start");
  } finally { await restore(); }
});

test("switching modes and reading the overview use the requested edition's point when IDs overlap", async () => {
  const { restore } = await isolate("localized-mode-cursor-");
  try {
    const en = [video("intro", "/english.mp4", 0), video("chapter", "/english.mp4", 2)];
    const zh = [video("intro", "/chinese.mp4", 0), video("chapter", "/chinese.mp4", 2)];
    const { read, save, store, userId } = await prepareCourse(en, {
      "en-GB": { contents: en, durationSeconds: 5 },
      "zh-CN": { contents: zh, durationSeconds: 5 },
    });
    await save({ mode: "video", language: "en-GB", contentId: "chapter", contentVersion: (await read("en-GB")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 3000, clientEventId: "english-chapter" });
    await save({ mode: "video", language: "zh-CN", contentId: "intro", contentVersion: (await read("zh-CN")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 1000, clientEventId: "chinese-intro" });

    const mode = await store.saveCourseLearningMode(userId, COURSE_ID, "video", lessonId, "entitled", undefined, "en-GB");
    assert.deepEqual(mode.position, { lessonId, contentId: "chapter" });
    const english = (await store.getLearningOverview(userId, "en-GB")).courses.find(course => course.courseId === COURSE_ID);
    const chinese = (await store.getLearningOverview(userId, "zh-CN")).courses.find(course => course.courseId === COURSE_ID);
    assert.equal(english?.currentContentId, "chapter");
    assert.equal(chinese?.currentContentId, "intro");
  } finally { await restore(); }
});

test("old digests only resume when the current source and segment can be verified", async () => {
  const { restore } = await isolate("old-bookmark-digest-");
  try {
    const segment = { id: "known-admin-segment", index: 0, offsetSeconds: 0, durationSeconds: 5 };
    const rootId = "video-" + createHash("sha256").update(JSON.stringify([lessonId, "en-GB", segment.id])).digest("hex");
    const path = `/api/admin-course-media/${COURSE_ID}/assets/protected-asset`;
    const root = { ...video(rootId, path + "?language=en-GB"), videoSegment: segment };
    const { read, updateCourse, userId } = await prepareCourse([root]);
    const data = await readProductData();
    const contentVersion = createHash("sha256").update(JSON.stringify({ mode: "video", points: [
      { id: rootId, type: "video", url: path },
    ] })).digest("hex");
    data.studyRecords.push({
      id: "old-digest-record", userId, courseId: COURSE_ID, accessContext: "entitled", currentLessonId: lessonId,
      startedAt: "2025-01-01T00:00:00.000Z", updatedAt: "2025-01-01T00:00:00.000Z", totalSeconds: 0, progress: 0, completedAt: null,
      lessonBookmarks: { [lessonId]: { video: {
        mode: "video", language: "en-GB", contentId: root.id, positionMs: 2150, contentVersion,
        revision: 1, lpNumber: "1.1", clientEventId: "old-digest", updatedAt: "2025-01-01T00:00:00.000Z",
      } } },
    });
    await writeProductData(data);
    const current = await read("en-GB");
    assert.equal(current.bookmarks[lessonId]?.video?.positionMs, 2150);
    assert.equal(current.bookmarks[lessonId]?.video?.contentVersion, current.versions[lessonId].video);
    await updateCourse([{ ...root, url: root.url! + "&versionId=new-object" }]);
    const ambiguous = await read("en-GB");
    assert.equal(resolveLessonEntry({ lessonId, snapshot: ambiguous, completed: false, courseMode: "video" }).bookmarkRestore, "start");
    await updateCourse([{ ...root, videoSegment: { ...segment, id: "new-segment-same-root-id" } }]);
    const changedSegment = await read("en-GB");
    assert.equal(resolveLessonEntry({ lessonId, snapshot: changedSegment, completed: false, courseMode: "video" }).bookmarkRestore, "start");
  } finally { await restore(); }
});

test("a historical timestamp or empty slot in another language cannot veto or rewrite this save", async () => {
  const { restore } = await isolate("historical-bookmarks-");
  try {
    const en = video("en", "/english.mp4");
    const zh = video("zh", "/chinese.mp4");
    const { read, save, userId } = await prepareCourse([en], {
      "en-GB": { contents: [en], durationSeconds: 10 },
      "zh-CN": { contents: [zh], durationSeconds: 10 },
    });
    const existing = await save({
      mode: "video", language: "zh-CN", contentId: zh.id, contentVersion: (await read("zh-CN")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 4700, clientEventId: "zh-history",
    });
    const data = await readProductData();
    const history = { [lessonId]: { video: { ...existing, updatedAt: "unknown" }, text: null } };
    data.studyRecords.find((r: {userId: string}) => r.userId === userId).lessonBookmarksByLanguage["zh-CN"] = history;
    await writeProductData(data);
    const saved = await save({
      mode: "video", language: "en-GB", contentId: en.id, contentVersion: (await read("en-GB")).versions[lessonId].video!,
      expectedRevision: 0, expectedLessonRevision: 0, positionMs: 1700, clientEventId: "en-next",
    });
    assert.deepEqual((await read("en-GB")).bookmarks[lessonId].video, saved);
    const persisted = (await readProductData()).studyRecords.find((r: {userId: string}) => r.userId === userId);
    assert.deepEqual(persisted.lessonBookmarksByLanguage["zh-CN"], history);
  } finally { await restore(); }
});

const text = (id: string, html: string): LessonContent =>
  ({ id, title: id, type: "text", mode: "lecture", html, nodes: [] });

test("one Lesson keeps four independent language and mode checkpoints", async () => {
  const { restore } = await isolate("four-slot-bookmarks-");
  try {
    const enVideo = video("en-video", "/en.mp4"), zhVideo = video("zh-video", "/zh.mp4");
    const enText = text("en-text", "<p>English</p>"), zhText = text("zh-text", "<p>中文</p>");
    const { read, save, store, userId } = await prepareCourse([enVideo, enText], {
      "en-GB": { contents: [enVideo, enText], durationSeconds: 8 },
      "zh-CN": { contents: [zhVideo, zhText], durationSeconds: 8 },
    });
    const enVersions = (await read("en-GB")).versions[lessonId], zhVersions = (await read("zh-CN")).versions[lessonId];
    const saved = [
      await save({ mode: "video", language: "en-GB", contentId: enVideo.id, contentVersion: enVersions.video!, positionMs: 1100, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "slot-en-video" }),
      await save({ mode: "video", language: "zh-CN", contentId: zhVideo.id, contentVersion: zhVersions.video!, positionMs: 2200, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "slot-zh-video" }),
      await save({ mode: "text", language: "en-GB", contentId: enText.id, paragraphId: "en-text:paragraph:0", contentVersion: enVersions.text!, expectedRevision: 0, expectedLessonRevision: 1, clientEventId: "slot-en-text" }),
      await save({ mode: "text", language: "zh-CN", contentId: zhText.id, paragraphId: "zh-text:paragraph:0", contentVersion: zhVersions.text!, expectedRevision: 0, expectedLessonRevision: 1, clientEventId: "slot-zh-text" }),
    ];
    assert.deepEqual(saved.map(item => item.revision), [1, 1, 1, 1]);
    const english = await read("en-GB"), chinese = await read("zh-CN");
    assert.deepEqual(english.bookmarks[lessonId]?.video, saved[0]);
    assert.deepEqual(english.bookmarks[lessonId]?.text, saved[2]);
    assert.deepEqual(chinese.bookmarks[lessonId]?.video, saved[1]);
    assert.deepEqual(chinese.bookmarks[lessonId]?.text, saved[3]);
    assert.equal((await store.getCoursePage(COURSE_ID, userId)).bookmarkRevision, 4);
  } finally { await restore(); }
});

test("an English-only Lesson keeps English checkpoints and completion on a Chinese site", async () => {
  const { restore } = await isolate("english-only-progress-");
  try {
    const enVideo = video("en", "/en.mp4");
    const { read, save, store, userId } = await prepareCourse([enVideo], { "en-GB": { contents: [enVideo], durationSeconds: 5 } });
    const versions = (await read("zh-CN")).versions[lessonId];
    assert.ok(versions.video, "the effective English edition is available through a Chinese site snapshot");
    const bookmark = await save({ mode: "video", language: "zh-CN", contentId: enVideo.id, contentVersion: versions.video!, positionMs: 2600, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "zh-site-en-bookmark" });
    assert.equal(bookmark.language, "en-GB");
    assert.deepEqual((await read("en-GB")).bookmarks[lessonId]?.video, bookmark);
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId]?.video, bookmark);
    const record = await store.recordStudyEvent({ userId, courseId: COURSE_ID, lessonId, event: "complete", seconds: 5, clientEventId: "zh-site-en-complete", learningMode: "video", contentId: enVideo.id, contentLanguage: "zh-CN" });
    assert.equal(record?.knowledgePositionsByLanguage?.["en-GB"]?.video?.contentId, enVideo.id);
    const stored = (await readProductData()).studyRecords.find((row: { userId: string }) => row.userId === userId);
    assert.ok(stored.lessonBookmarksByLanguage["en-GB"]?.[lessonId]?.video);
    assert.equal(stored.lessonBookmarksByLanguage["zh-CN"], undefined);
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const course = (await store.getLearningOverview(userId, locale)).courses.find(item => item.courseId === COURSE_ID);
      assert.ok(course?.completedLessonIds.includes(lessonId), `${locale} shows the English completion`);
      const page = await store.getCoursePage(COURSE_ID, userId, locale);
      assert.equal(page.syllabus.find(item => item.lessonId === lessonId)?.completed, true, `${locale} Course page shows the English completion`);
      assert.equal(page.recommendedLessonId, PRIVATE_LP, `${locale} recommends the next unfinished Lesson`);
      const session = await store.readLessonSession(COURSE_ID, userId, locale, lessonId);
      assert.ok(session.status === "available");
      assert.ok(session.completion?.completedLessonIds.includes(lessonId));
      assert.ok(session.bookmarkSnapshot?.versions[lessonId]?.video);
    }
  } finally { await restore(); }
});

test("a Chinese-only Lesson keeps Chinese checkpoints and completion on an English site", async () => {
  const { restore } = await isolate("chinese-only-progress-");
  try {
    const zhVideo = video("zh", "/zh.mp4");
    const { read, save, store, userId } = await prepareCourse([], { "zh-CN": { contents: [zhVideo], durationSeconds: 5 } });
    const versions = (await read("en-GB")).versions[lessonId];
    assert.ok(versions.video);
    const bookmark = await save({ mode: "video", language: "en-GB", contentId: zhVideo.id, contentVersion: versions.video!, positionMs: 1600, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "en-site-zh-bookmark" });
    assert.equal(bookmark.language, "zh-CN");
    assert.deepEqual((await read("zh-CN")).bookmarks[lessonId]?.video, bookmark);
    assert.deepEqual((await read("en-GB")).bookmarks[lessonId]?.video, bookmark);
    const record = await store.recordStudyEvent({ userId, courseId: COURSE_ID, lessonId, event: "complete", seconds: 5, clientEventId: "en-site-zh-complete", learningMode: "video", contentId: zhVideo.id, contentLanguage: "en-GB" });
    assert.equal(record?.knowledgePositionsByLanguage?.["zh-CN"]?.video?.contentId, zhVideo.id);
    assert.ok((await store.getLearningOverview(userId, "en-GB")).courses.find(item => item.courseId === COURSE_ID)?.completedLessonIds.includes(lessonId));
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await store.getCoursePage(COURSE_ID, userId, locale);
      assert.equal(page.syllabus.find(item => item.lessonId === lessonId)?.completed, true, `${locale} Course page shows the Chinese-only completion`);
      assert.equal(page.recommendedLessonId, PRIVATE_LP, `${locale} recommends the next unfinished Lesson`);
      const session = await store.readLessonSession(COURSE_ID, userId, locale, lessonId);
      assert.ok(session.status === "available");
      assert.ok(session.completion?.completedLessonIds.includes(lessonId));
      assert.ok(session.bookmarkSnapshot?.versions[lessonId]?.video);
    }
  } finally { await restore(); }
});

test("new study events keep their effective language after a translation is added while legacy events use the historical edition", async () => {
  const { restore } = await isolate("effective-marker-progress-");
  try {
    const enVideo = video("en", "/en.mp4"), zhVideo = video("zh", "/zh.mp4");
    const { store, updateCourse, userId } = await prepareCourse([enVideo], { "en-GB": { contents: [enVideo], durationSeconds: 5 } });
    await store.recordStudyEvent({ userId, courseId: COURSE_ID, lessonId, event: "complete", seconds: 5, clientEventId: "english-before-zh", learningMode: "video", contentId: enVideo.id, contentLanguage: "zh-CN" });
    let data = await readProductData();
    const before = data.studyEvents.find((event: { clientEventId: string }) => event.clientEventId === "english-before-zh");
    assert.equal(before.contentLanguage, "en-GB");
    assert.equal(before.effectiveContentLanguage, "en-GB");
    await updateCourse([enVideo], {
      "en-GB": { contents: [enVideo], durationSeconds: 5 },
      "zh-CN": { contents: [zhVideo], durationSeconds: 5 },
    });
    assert.equal((await store.getLearningOverview(userId, "zh-CN")).courses.find(item => item.courseId === COURSE_ID)?.completedLessonIds.includes(lessonId), false, "adding Chinese material does not reclassify the old English event");
    assert.ok((await store.getLearningOverview(userId, "en-GB")).courses.find(item => item.courseId === COURSE_ID)?.completedLessonIds.includes(lessonId));

    const legacyUser = await verifiedUser(store, "legacy-event@example.test");
    await purchaseCourse(store, legacyUser.id);
    data = await readProductData();
    data.studyEvents.push({ id: "legacy-study-event", userId: legacyUser.id, courseId: COURSE_ID, lessonId, event: "complete", seconds: 0, clientEventId: "legacy-event", createdAt: new Date(Date.now() + 1000).toISOString(), contentLanguage: "zh-CN", learningMode: "video", contentId: zhVideo.id });
    data.courses.find((course: ProductCourse) => course.id === COURSE_ID).sections[0].lessons.find((item: { id: string }) => item.id === lessonId).mediaByLanguage = { "en-GB": { contents: [enVideo], durationSeconds: 5 } };
    await writeProductData(data);
    assert.ok((await store.getLearningOverview(legacyUser.id, "zh-CN")).courses.find(item => item.courseId === COURSE_ID)?.completedLessonIds.includes(lessonId), "legacy event resolves through the historical effective edition");
  } finally { await restore(); }
});

test("a legacy bookmark carrying the old site locale still drives last viewed and recommendation", async () => {
  const { restore } = await isolate("legacy-bookmark-site-locale-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "legacy-site-locale@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    course.defaultContentLanguage = "en-GB";
    const [first, second] = course.sections[0].lessons;
    first.body = "First body"; first.contents = []; first.mediaByLanguage = undefined;
    second.body = "Second body"; second.contents = []; second.mediaByLanguage = undefined;
    await writeProductData(data);
    const versions = (await store.getLessonBookmarks(user.id, COURSE_ID, "en-GB")).versions[second.id];
    assert.ok(versions.text);
    const record = await readProductData();
    record.studyRecords.push({
      id: "legacy-site-locale-record", userId: user.id, courseId: COURSE_ID, accessContext: "entitled",
      startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", currentLessonId: null,
      totalSeconds: 0, progress: 0, completedAt: null,
      lessonBookmarksByLanguage: {
        "en-GB": {
          [second.id]: {
            text: {
              mode: "text", contentId: null, paragraphId: "body:paragraph:0", language: "zh-CN",
              contentVersion: versions.text, revision: 1, updatedAt: "2026-01-01T00:00:00.000Z", clientEventId: "legacy-site-locale",
            },
          },
        },
      },
    });
    await writeProductData(record);
    const page = await store.getCoursePage(COURSE_ID, user.id, "zh-CN");
    assert.equal(page.lastViewedLessonId, second.id);
    assert.equal(page.recommendedLessonId, second.id, "the bookmarked Lesson is recommended instead of the first Lesson");
    const card = (await store.getLearningOverview(user.id, "zh-CN")).courses.find(item => item.courseId === COURSE_ID)!;
    assert.equal(card.currentLessonId, second.id);
  } finally { await restore(); }
});

test("a partially translated course keeps per-Lesson effective language for cards and preferences", async () => {
  const { restore } = await isolate("partial-translation-progress-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "partial-translation@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    course.defaultContentLanguage = "en-GB";
    const [first, second] = course.sections[0].lessons;
    const enVideo1 = video("l1-en-video", "/l1-en.mp4");
    const enText1 = text("l1-en-text", "<p>One</p>");
    const enVideo2 = video("l2-en-video", "/l2-en.mp4");
    const enText2 = text("l2-en-text", "<p>Two</p>");
    const zhVideo2 = video("l2-zh-video", "/l2-zh.mp4");
    const zhText2 = text("l2-zh-text", "<p>二</p>");
    first.body = ""; first.contents = [];
    first.mediaByLanguage = { "en-GB": { contents: [enVideo1, enText1], durationSeconds: 8 } };
    second.body = ""; second.contents = [];
    second.mediaByLanguage = {
      "en-GB": { contents: [enVideo2, enText2], durationSeconds: 8 },
      "zh-CN": { contents: [zhVideo2, zhText2], durationSeconds: 8 },
    };
    await writeProductData(data);

    await store.recordStudyEvent({
      userId: user.id, courseId: COURSE_ID, lessonId: second.id, event: "open", seconds: 0,
      learningMode: "text", contentId: zhText2.id, contentLanguage: "zh-CN", clientEventId: "partial-zh-open",
    });
    const card = (await store.getLearningOverview(user.id, "zh-CN")).courses.find(item => item.courseId === COURSE_ID)!;
    assert.equal(card.currentLessonId, second.id);
    assert.equal(card.currentContentId, zhText2.id, "the card shows the Chinese content the learner opened");
    assert.ok(card.openedLearningPointCount > 0, "progress is counted on the displayed Chinese track");

    await store.saveCourseLearningMode(user.id, COURSE_ID, "video", second.id, "entitled", "entry", "zh-CN");
    assert.equal((await store.getCoursePage(COURSE_ID, user.id, "zh-CN")).preferredMode, "video");
    assert.equal((await store.getCourseLearningModeSelection(user.id, COURSE_ID, { language: "zh-CN" })).preferredMode, "video");
    const zhSession = await store.readLessonSession(COURSE_ID, user.id, "zh-CN");
    assert.ok(zhSession.status === "available");
    assert.equal(zhSession.preferredMode, "video");
    assert.equal(zhSession.mode, "video");
    const zhLessonSession = await store.readLessonSession(COURSE_ID, user.id, "zh-CN", second.id);
    assert.ok(zhLessonSession.status === "available");
    assert.equal(zhLessonSession.preferredMode, "video");
    assert.equal(zhLessonSession.mode, "video");

    const firstLesson = await store.getCourseLearningModeSelection(user.id, COURSE_ID, { language: "zh-CN", lessonId: first.id });
    assert.equal(firstLesson.preferredMode, null, "the untranslated first Lesson uses its English track");
    assert.equal(firstLesson.mode, null, "the Chinese preference does not preselect an English-only Lesson");
    assert.equal((await store.getCoursePage(COURSE_ID, user.id, "en-GB")).preferredMode, null, "a Chinese preference does not preselect the English site");
  } finally { await restore(); }
});

test("empty site-language variants keep legacy events in the effective language", async () => {
  const { restore } = await isolate("empty-variant-legacy-event-");
  try {
    const store = await import("../../services/productStore");
    const user = await verifiedUser(store, "empty-variant-event@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === lessonId)!;
    course.defaultContentLanguage = "en-GB";
    lesson.body = "Legacy body";
    lesson.contents = [];
    lesson.mediaByLanguage = { "zh-CN": { contents: [], durationSeconds: 0 } } as ProductCourse["sections"][number]["lessons"][number]["mediaByLanguage"];
    data.studyEvents.push({
      id: "legacy-empty-variant-event", userId: user.id, courseId: COURSE_ID, lessonId, event: "complete",
      seconds: 0, clientEventId: "legacy-empty-variant", createdAt: new Date(Date.now() + 1000).toISOString(), contentLanguage: "zh-CN",
    });
    await writeProductData(data);
    const chinese = await store.getCoursePage(COURSE_ID, user.id, "zh-CN");
    const english = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(chinese.syllabus.find(item => item.lessonId === lessonId)?.completed, true);
    assert.equal(english.syllabus.find(item => item.lessonId === lessonId)?.completed, true);
    for (const locale of ["zh-CN", "en-GB"] as const) {
      const card = (await store.getLearningOverview(user.id, locale)).courses.find(item => item.courseId === COURSE_ID);
      assert.ok(card?.completedLessonIds.includes(lessonId), `${locale} keeps the legacy completion`);
    }
  } finally { await restore(); }
});

test("mode preferences and entry checkpoints are scoped by effective language and bookmarks outrank preferences", async () => {  const { restore } = await isolate("localized-entry-mode-");
  try {
    const enVideo = video("en-video", "/en.mp4"), zhVideo = video("zh-video", "/zh.mp4");
    const enText = text("en-text", "<p>Read</p>"), zhText = text("zh-text", "<p>读</p>");
    const { read, save, store, userId } = await prepareCourse([enVideo, enText], {
      "en-GB": { contents: [enVideo, enText], durationSeconds: 8 },
      "zh-CN": { contents: [zhVideo, zhText], durationSeconds: 8 },
    });
    await store.saveCourseLearningMode(userId, COURSE_ID, "text", lessonId, "entitled", "entry", "zh-CN");
    assert.equal((await store.getCourseLearningModeSelection(userId, COURSE_ID, { language: "zh-CN" })).preferredMode, "text");
    assert.equal((await store.getCourseLearningModeSelection(userId, COURSE_ID, { language: "en-GB" })).preferredMode, null, "a Chinese preference does not preselect English");
    const zhSession = await store.readLessonSession(COURSE_ID, userId, "zh-CN", lessonId);
    assert.ok(zhSession.status === "available");
    assert.equal(zhSession.mode, "text");
    const enSession = await store.readLessonSession(COURSE_ID, userId, "en-GB", lessonId);
    assert.ok(enSession.status === "available");
    assert.equal(enSession.mode, null, "English still asks for a mode");
    await store.saveCourseLearningMode(userId, COURSE_ID, "video", lessonId, "entitled", "entry", "en-GB");
    assert.equal((await store.getCourseLearningModeSelection(userId, COURSE_ID, { language: "en-GB" })).preferredMode, "video");
    assert.equal((await store.getCourseLearningModeSelection(userId, COURSE_ID, { language: "zh-CN" })).preferredMode, "text");
    const versions = (await read("zh-CN")).versions[lessonId];
    await save({ mode: "video", language: "zh-CN", contentId: zhVideo.id, contentVersion: versions.video!, positionMs: 1200, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "zh-video-vs-text-pref" });
    const zh = await store.readLessonSession(COURSE_ID, userId, "zh-CN", lessonId);
    assert.ok(zh.status === "available");
    assert.equal(zh.preferredMode, "text");
    assert.equal(zh.mode, "video", "the valid bookmark mode is used instead of the saved text preference");
    assert.deepEqual(resolveLessonEntry({ lessonId, snapshot: zh.bookmarkSnapshot!, completed: false, courseMode: zh.mode, preferredCourseMode: zh.preferredMode, availableModes: ["video", "text"] }),
      { preferredMode: "video", initialContentId: zhVideo.id, bookmarkRestore: "lp" });
  } finally { await restore(); }
});

test("an older edition slot shown in the effective snapshot shares the save revision and is replaced by the effective slot", async () => {
  const { restore } = await isolate("legacy-edition-slot-revision-");
  try {
    const enVideo = video("en-video", "/en.mp4"), enText = text("en-text", "<p>English</p>");
    const { read, save, userId } = await prepareCourse([enVideo, enText], {
      "en-GB": { contents: [enVideo, enText], durationSeconds: 8 },
      // Admin projects an empty site-language variant for an untranslated Lesson.
      "zh-CN": { contents: [], durationSeconds: 0 },
    });
    const legacyTime = "2025-01-01T00:00:00.000Z";
    const data = await readProductData();
    data.studyRecords = [
      ...data.studyRecords.filter((row: { userId: string; courseId: string }) => !(row.userId === userId && row.courseId === COURSE_ID)),
      {
        id: "old-zh-edition-record", userId, courseId: COURSE_ID, accessContext: "entitled",
        startedAt: legacyTime, updatedAt: legacyTime, currentLessonId: null, totalSeconds: 0, progress: 0, completedAt: null,
        lessonBookmarksByLanguage: {
          "zh-CN": {
            [lessonId]: {
              video: {
                mode: "video", contentId: enVideo.id, positionMs: 1200, language: "zh-CN", lpNumber: "1.1",
                contentVersion: "removed-zh-edition", revision: 4, updatedAt: legacyTime, clientEventId: "old-zh-video",
              },
            },
          },
        },
      },
    ];
    await writeProductData(data);
    const snapshot = await read("zh-CN");
    assert.equal(snapshot.bookmarks[lessonId]?.video?.revision, 4, "the legacy edition checkpoint is still shown");
    const videoSave = await save({
      mode: "video", language: "zh-CN", contentId: enVideo.id, contentVersion: snapshot.versions[lessonId].video!,
      positionMs: 2200, expectedRevision: 4, expectedLessonRevision: 4, clientEventId: "effective-video",
    });
    assert.equal(videoSave.revision, 5);
    assert.equal(videoSave.language, "en-GB");
    const afterVideo = await read("zh-CN");
    assert.equal(afterVideo.bookmarks[lessonId]?.video?.revision, 5);
    const textSave = await save({
      mode: "text", language: "zh-CN", contentId: enText.id, paragraphId: "en-text:paragraph:0",
      contentVersion: afterVideo.versions[lessonId].text!, expectedRevision: 0, expectedLessonRevision: 5, clientEventId: "effective-text",
    });
    assert.equal(textSave.revision, 1);
    const afterText = await read("zh-CN");
    assert.equal(afterText.bookmarks[lessonId]?.video?.revision, 5);
    assert.equal(afterText.bookmarks[lessonId]?.text?.revision, 1);
    assert.deepEqual((await read("en-GB")).bookmarks[lessonId]?.text, textSave, "reloading the effective site keeps the saved checkpoint");

    // Primary and legacy slots can also hold different modes at the same time.
    const split = await readProductData();
    const record = split.studyRecords.find((row: { userId: string; courseId: string }) => row.userId === userId && row.courseId === COURSE_ID);
    record.lessonBookmarksByLanguage = {
      "zh-CN": { [lessonId]: { video: { ...videoSave, revision: 4, clientEventId: "old-split-video" } } },
      "en-GB": { [lessonId]: { text: { ...textSave, revision: 2, clientEventId: "primary-text" } } },
    };
    await writeProductData(split);
    const splitSnapshot = await read("zh-CN");
    assert.equal(splitSnapshot.bookmarks[lessonId]?.video?.revision, 4);
    assert.equal(splitSnapshot.bookmarks[lessonId]?.text?.revision, 2);
    const splitVideo = await save({
      mode: "video", language: "zh-CN", contentId: enVideo.id, contentVersion: splitSnapshot.versions[lessonId].video!,
      positionMs: 3200, expectedRevision: 4, expectedLessonRevision: 6, clientEventId: "split-video-save",
    });
    assert.equal(splitVideo.revision, 5);
    const splitText = await save({
      mode: "text", language: "zh-CN", contentId: enText.id, paragraphId: "en-text:paragraph:0",
      contentVersion: splitSnapshot.versions[lessonId].text!, expectedRevision: 2, expectedLessonRevision: 7, clientEventId: "split-text-save",
    });
    assert.equal(splitText.revision, 3);
    const settled = await read("zh-CN");
    assert.equal(settled.bookmarks[lessonId]?.video?.revision, 5);
    assert.equal(settled.bookmarks[lessonId]?.text?.revision, 3);
  } finally { await restore(); }
});

test("a pure renumber refreshes a text checkpoint's LP without changing the saved paragraph or revision", async () => {
  const { restore } = await isolate("renumber-text-lp-");
  try {
    const points = [text("L001-text-T1", "<h1>Start</h1><p>A</p>"), text("L001-text-T2", "<h1>End</h1><p>B</p>")];
    const { read, save } = await prepareCourse(points);
    const saved = await save({
      mode: "text", contentId: points[1].id, paragraphId: "L001-text-T2:paragraph:1", anchorVersion: 2,
      contentVersion: (await read()).versions[lessonId].text!, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "original",
    });
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === lessonId)!;
    lesson.lessonNumber = 7;
    await writeProductData(data);
    const snapshot = await read();
    assert.deepEqual(snapshot.bookmarks[lessonId].text, { ...saved, lpNumber: "7.2" });
    assert.equal(snapshot.versions[lessonId].text, saved.contentVersion);

    lesson.lessonNumber = 1;
    await writeProductData(data);
    assert.deepEqual((await read()).bookmarks[lessonId].text, saved, "round-trip renumber leaves the original checkpoint intact");
    lesson.id = "a-new-lesson-with-identical-content";
    await writeProductData(data);
    const replacement = await read();
    assert.equal(replacement.versions[lesson.id].text, saved.contentVersion, "even an identical article can belong to a new lesson");
    assert.equal(resolveLessonEntry({ lessonId: lesson.id, snapshot: replacement, completed: false, courseMode: "text" }).bookmarkRestore, "start");
  } finally { await restore(); }
});

for (const anchorVersion of [undefined, 2] as const) {
  test(`pre-split text checkpoint v${anchorVersion || 1} follows the same article to its H1, never an edited article`, async () => {
    const { restore } = await isolate("article-to-h1-");
    try {
      const first = "<p>Intro</p><h1>First</h1><p>A</p>";
      const second = "<h1>Next</h1><p>Original line</p>";
      const old = text("L001-text", first + second);
      const parts = [text("L001-text-T1", first), text("L001-text-T2", second)];
      const { read, save, updateCourse } = await prepareCourse([old]);
      const saved = await save({
        mode: "text", contentId: old.id, paragraphId: "L001-text:paragraph:4", ...(anchorVersion ? { anchorVersion } : {}),
        textOffset: 3, lineOffsetPx: -7, contentVersion: (await read()).versions[lessonId].text!,
        expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "legacy-text",
      });
      await updateCourse(parts);
      const snapshot = await read();
      const entry = () => resolveLessonEntry({ lessonId, snapshot, completed: false, courseMode: "text" });
      assert.deepEqual(entry(), { preferredMode: "text", initialContentId: parts[1].id, bookmarkRestore: "position" });
      assert.deepEqual(snapshot.bookmarks[lessonId].text, {
        ...saved, contentVersion: snapshot.versions[lessonId].text, contentId: parts[1].id,
        lpNumber: "1.2", paragraphId: "L001-text-T2:paragraph:1",
      });
      await updateCourse([text(parts[0].id, first.replace("Intro", "Edited")), parts[1]]);
      const changed = await read();
      assert.equal(resolveLessonEntry({ lessonId, snapshot: changed, completed: false, courseMode: "text" }).bookmarkRestore, "start");
      assert.deepEqual(changed.bookmarks[lessonId].text, saved, "migration never rewrites the original checkpoint");
      await updateCourse(parts);
      const next = await save({
        mode: "text", contentId: parts[0].id, paragraphId: "L001-text-T1:paragraph:1", anchorVersion: 2,
        contentVersion: snapshot.versions[lessonId].text!, expectedRevision: 1, expectedLessonRevision: 1, clientEventId: "next",
      });
      assert.equal(next.revision, 2);
    } finally { await restore(); }
  });
}

for (const source of ["localized", "untagged slot", "single legacy"] as const) {
  test(`pre-split text checkpoint from a removed language stays revision-only on fallback (${source})`, async () => {
    const { restore } = await isolate("article-language-fallback-");
    try {
      const first = "<h1>First</h1><p>A</p>";
      const second = "<h1>Next</h1><p>B</p>";
      const article = text("L001-text", first + second);
      const parts = [text("L001-text-T1", first), text("L001-text-T2", second)];
      const original = { contents: [article], durationSeconds: 0 };
      const split = { contents: parts, durationSeconds: 0 };
      const { read, save, updateCourse, userId } = await prepareCourse([article], { "en-GB": original, "zh-CN": original });
      const saved = await save({
        mode: "text", language: "zh-CN", contentId: article.id, paragraphId: "L001-text:paragraph:3", anchorVersion: 2,
        contentVersion: (await read("zh-CN")).versions[lessonId].text!, expectedRevision: 0, expectedLessonRevision: 0,
        clientEventId: "original-zh",
      });
      if (source !== "localized") {
        const data = await readProductData();
        const record = data.studyRecords.find((row: { userId: string; courseId: string }) => row.userId === userId && row.courseId === COURSE_ID);
        if (source === "single legacy") {
          record.lessonBookmarks = record.lessonBookmarksByLanguage["zh-CN"];
          delete record.lessonBookmarksByLanguage;
        } else {
          delete record.lessonBookmarksByLanguage["zh-CN"][lessonId].text.language;
        }
        await writeProductData(data);
      }

      await updateCourse(parts, { "en-GB": split, "zh-CN": split });
      const translated = (await read("zh-CN")).bookmarks[lessonId].text!;
      assert.equal(translated.contentId, parts[1].id, "the original edition can restore its own paragraph");
      assert.equal(translated.revision, saved.revision);

      // An old single-slot checkpoint is indexed by the current default when
      // its tagged edition disappears. A localized slot can survive an empty variant.
      await updateCourse(parts, source === "single legacy" ? { "en-GB": split }
        : { "en-GB": split, "zh-CN": { contents: [], durationSeconds: 0 } });
      const snapshot = await read("zh-CN");
      assert.equal(resolveLessonEntry({ lessonId, snapshot, completed: false, courseMode: "text" }).bookmarkRestore, "start");
      assert.equal(snapshot.bookmarks[lessonId].text?.contentVersion, saved.contentVersion);
      assert.equal(snapshot.bookmarks[lessonId].text?.revision, saved.revision);
      const next = await save({
        mode: "text", language: "zh-CN", contentId: parts[0].id, paragraphId: "L001-text-T1:paragraph:1", anchorVersion: 2,
        contentVersion: snapshot.versions[lessonId].text!, expectedRevision: saved.revision, expectedLessonRevision: saved.revision,
        clientEventId: "next-en",
      });
      assert.equal(next.language, "en-GB");
      assert.equal(next.revision, saved.revision + 1);
      assert.deepEqual((await read("en-GB")).bookmarks[lessonId].text, next);
    } finally { await restore(); }
  });
}
