import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { LessonBookmarkInput } from "../../contracts/lesson-bookmark";
import type { LessonContent } from "../../contracts/lesson-content";
import type { ProductCourse } from "../../services/productStore";
import { resolveLessonEntry } from "../../services/lessonEntryPolicy";
import { isolate } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, purchaseCourse, readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";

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
    assert.equal((await store.getCoursePage(COURSE_ID, userId)).bookmarkRevision, 3);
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
    assert.equal(snapshot.bookmarks[lessonId]?.video?.lpNumber, "1.3");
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
    const overview = await store.getLearningOverview(userId, "zh-CN");
    assert.equal(overview.courses.find(course => course.courseId === COURSE_ID)?.mode, "video");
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
