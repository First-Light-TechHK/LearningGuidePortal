import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adminAssetProxyUrl,
  lessonForLanguage,
  mapAdminCategory,
  toProductCourseDetail,
  toProductCourseSummary,
} from "../../lib/adminCourseAdapter";
import type { AdminCourseDetail } from "../../contracts/admin-portal-catalogue";

const NOW = "2026-11-25T00:00:00.000Z";

const detail: AdminCourseDetail = {
  id: "4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2",
  slug: "modeling-life",
  code: "C001",
  title: "Modeling life",
  subtitle: null,
  shortDescription: "See how mathematics models life.",
  description: "Long description",
  category: "Science",
  coverUrl: "/api/portal/v1/media/4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2/cover",
  whatYouLearn: ["Model real systems.", "Understand feedback"],
  provides: [
    { type: "video", title: "Video & text dual-mode learning" },
    "Interactive exhibits",
    { text: "AI-guided study" },
    "",
    { title: 42 },
    null,
  ],
  sections: [{
    id: "all",
    title: "Lessons",
    lessons: [{
      id: "lesson-uuid-1",
      title: "State spaces",
      summary: "A system is a collection of states.",
      durationSeconds: 1469,
      isPublic: true,
      contents: [
        { id: "L001-video", type: "video", mode: "lecture", url: "/api/portal/v1/media/4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2/assets/asset-video", nodes: [
          { id: "E0101", title: "E0101", type: "image", url: "/api/portal/v1/media/4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2/assets/asset-image", triggerTime: 12 },
        ] },
        { id: "L001-text", type: "text", mode: "lecture", html: "<p>Body</p>", nodes: [] },
      ],
    }],
  }],
};

test("a published professor belongs only to that locale and is independent of the licensor and old teaching metadata", () => {
  const source = { ...detail, professor: "Old professor", teacherName: "Old teacher" };
  const localized = toProductCourseDetail({
    ...source, detailByLanguage: {
      "en-GB": { professorName: "  Ada Lee  ", licensor: "Example Institute" },
      "zh-CN": { professorName: "李老师" },
    },
  }, NOW);
  assert.equal(localized.detailByLanguage?.["en-GB"]?.professorName, "Ada Lee");
  assert.equal(localized.detailByLanguage?.["en-GB"]?.licensor, "Example Institute");
  assert.equal(localized.detailByLanguage?.["zh-CN"]?.professorName, "李老师");
  assert.equal(localized.detailByLanguage?.["zh-CN"]?.licensor, undefined);

  for (const professorName of [undefined, null, " \t ", 42, { name: "not display text" }]) {
    const refreshed = toProductCourseDetail({
      ...source, detailByLanguage: {
        "en-GB": { professorName: professorName as string | null, licensor: "Example Institute", provides: ["Exhibits"] },
      },
    }, NOW, localized);
    assert.equal(refreshed.detailByLanguage?.["en-GB"]?.professorName, undefined);
    assert.equal(refreshed.detailByLanguage?.["en-GB"]?.licensor, "Example Institute");
    assert.deepEqual(refreshed.detailByLanguage?.["en-GB"]?.features, ["Exhibits"]);
    assert.equal(refreshed.detailByLanguage?.["zh-CN"], undefined);
  }
});

test("a list summary becomes a published, read-only ProductCourse keyed by slug", () => {
  const course = toProductCourseSummary({ ...detail, titlesByLanguage: { "en-GB": "Modeling life", "zh-CN": "建模生命" } }, NOW);
  assert.equal(course.id, "modeling-life", "Portal URL/entitlement key stays the slug");
  assert.equal(course.slug, "modeling-life");
  assert.equal(course.adminCourseId, detail.id);
  assert.equal(course.origin, "admin");
  assert.equal(course.status, "published");
  assert.equal(course.shortDescription, detail.shortDescription);
  assert.equal(toProductCourseSummary({ ...detail, shortDescription: null }, NOW).shortDescription, undefined);
  assert.equal(course.cover, `/api/admin-course-media/${detail.id}/cover`);
  assert.equal(course.category, "Science");
  assert.equal(course.shortDescription, detail.shortDescription);
  assert.equal(toProductCourseSummary({ ...detail, shortDescription: null }, NOW).shortDescription, undefined);
  assert.deepEqual(course.titlesByLanguage, { "en-GB": "Modeling life", "zh-CN": "建模生命" });
  assert.equal(course.sections.length, 0, "sections arrive with the detail fetch");
  assert.equal(course.createdAt, NOW);
});

test("a detail becomes a full syllabus with proxied media and no protected body", () => {
  const sourceSections = detail.sections as Array<{ id: string; title: string; lessons: Array<Record<string, unknown>> }>;
  const localizedDetail = { ...detail, titlesByLanguage: { "en-GB": "Modeling life", "zh-CN": "建模生命" }, sections: [{ ...sourceSections[0]!, lessons: [{ ...sourceSections[0]!.lessons[0]!, titlesByLanguage: { "en-GB": "State spaces", "zh-CN": "状态空间" } }] }] };
  const course = toProductCourseDetail(localizedDetail, NOW);
  assert.deepEqual(course.outcomes, ["Model real systems.", "Understand feedback"]);
  assert.deepEqual(
    course.features,
    ["Video & text dual-mode learning", "Interactive exhibits", "AI-guided study"],
    "string and object provides are preserved while empty/non-string entries are dropped",
  );

  const lesson = course.sections[0]!.lessons[0]!;
  assert.equal(lesson.id, "lesson-uuid-1");
  assert.equal(lesson.title, "State spaces");
  assert.deepEqual(course.titlesByLanguage, { "en-GB": "Modeling life", "zh-CN": "建模生命" });
  assert.deepEqual(lesson.titlesByLanguage, { "en-GB": "State spaces", "zh-CN": "状态空间" });
  assert.equal(lesson.body, "");
  assert.equal(lesson.durationMinutes, 25, "1469s rounds up to 25 minutes");
  assert.equal(lesson.videoDurationSeconds, 1469);
  assert.equal(lesson.isPublic, true);

  const video = lesson.contents!.find(content => content.type === "video")!;
  assert.equal(video.url, `/api/admin-course-media/${detail.id}/assets/asset-video`);
  assert.equal(video.nodes[0]!.url, `/api/admin-course-media/${detail.id}/assets/asset-image`);
  assert.equal(video.nodes[0]!.triggerTime, 12);

  const text = lesson.contents!.find(content => content.type === "text")!;
  assert.equal(text.html, "<p>Body</p>");
});

test("localized title selection falls back to the projected default title when no translation exists", async () => {
  const { localizedTitle } = await import("../../lib/courseTitles");
  assert.equal(localizedTitle("建模生命", { "en-GB": "Modeling life", "zh-CN": "建模生命" }, "en-GB"), "Modeling life");
  assert.equal(localizedTitle("Modeling life", { "en-GB": "Modeling life", "zh-CN": "   " }, "zh-CN"), "Modeling life");
});

test("a public Admin lesson maps its trial cutoffs into Portal preview configuration", () => {
  const course = toProductCourseDetail({
    ...detail,
    sections: [{ id: "all", title: "Lessons", lessons: [{
      id: "trial-lesson",
      title: "Trial lesson",
      isPublic: true,
      trial: { videoCutoffSeconds: 4, textCutoffCode: "T1" },
      contents: [
        { id: "trial-video", type: "video", url: "/video.mp4", nodes: [] },
        { id: "trial-text", type: "text", html: "<h1>First point</h1>", nodes: [] },
      ],
    }] }],
  }, NOW);

  assert.deepEqual(course.sections[0]!.lessons[0]!.preview, {
    textPointCount: 1,
    videoLimitSeconds: 4,
  });
});

test("localized media variants keep distinct assets and cutoffs even when learning point ids match", async () => {
  const { lessonForLanguage } = await import("../../lib/adminCourseAdapter");
  const course = toProductCourseDetail({
    ...detail,
    defaultContentLanguage: "en-GB",
    sections: [{ id: "all", title: "Lessons", lessons: [{
      id: "trial-lesson", title: "Trial lesson", titlesByLanguage: { "en-GB": "Trial lesson", "zh-CN": "试看课时" }, isPublic: true,
      trial: { videoCutoffSeconds: 4, textCutoffCode: "T1" },
      contents: [{ id: "L001-video-V1", type: "video", url: "/api/portal/v1/media/course/assets/en", nodes: [] }],
      mediaByLanguage: {
        "en-GB": { durationSeconds: 6, videoCutoffSeconds: 4, textCutoffCode: "T1", contents: [{ id: "L001-video-V1", type: "video", url: "/api/portal/v1/media/course/assets/en", nodes: [] }] },
        "zh-CN": { durationSeconds: 7, videoCutoffSeconds: 3, textCutoffLearningPointId: "same-point", textCutoffCode: "T1", contents: [{ id: "L001-video-V1", type: "video", url: "/api/portal/v1/media/course/assets/zh", nodes: [] }] },
      },
    }] }],
  }, NOW);
  const lesson = course.sections[0]!.lessons[0]!;
  const en = lessonForLanguage(lesson, "en-GB", course.defaultContentLanguage);
  assert.equal(en.contents![0]!.url, `/api/admin-course-media/${detail.id}/assets/en?language=en-GB`);
  assert.equal(lesson.preview!.videoLimitSeconds, 4, "legacy/default field remains EN");
  const zh = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage);
  assert.equal(zh.title, "试看课时");
  assert.equal(zh.contents![0]!.url, `/api/admin-course-media/${detail.id}/assets/zh?language=zh-CN`);
  assert.equal(zh.preview!.videoLimitSeconds, 3);
  assert.equal(zh.preview!.textPointCount, 1);
});

test("localized lesson titles work when the requested language has no media variant", async () => {
  const { lessonForLanguage } = await import("../../lib/adminCourseAdapter");
  const course = toProductCourseDetail({
    ...detail,
    sections: [{ id: "all", title: "Lessons", lessons: [{
      id: "lesson-uuid-1", title: "State spaces", titlesByLanguage: { "zh-CN": "状态空间" },
      mediaByLanguage: { "en-GB": { durationSeconds: 30, contents: [] } },
    }] }],
  }, NOW);
  assert.equal(lessonForLanguage(course.sections[0]!.lessons[0]!, "zh-CN", "en-GB").title, "状态空间");
});

test("localized study points and bookmark numbering use the requested lesson variant", async () => {
  const { courseKnowledgePoints } = await import("../../lib/knowledgeProgress");
  const { lessonBookmarkContext, resolveBookmarkLp } = await import("../../services/lessonBookmarkPolicy");
  const course = toProductCourseDetail({
    ...detail,
    defaultContentLanguage: "en-GB",
    sections: [{ id: "all", title: "Lessons", lessons: [{
      id: "localized-lesson", title: "Trial lesson", isPublic: true,
      contents: [{ id: "en-point", type: "video", url: "/en.mp4", nodes: [] }],
      mediaByLanguage: {
        "en-GB": { durationSeconds: 6, contents: [{ id: "en-point", type: "video", url: "/en.mp4", nodes: [] }] },
        "zh-CN": { durationSeconds: 7, contents: [{ id: "zh-point", type: "video", url: "/zh.mp4", nodes: [] }] },
      },
    }] }],
  }, NOW);
  const lesson = course.sections[0]!.lessons[0]!;
  assert.deepEqual(courseKnowledgePoints(course, "video", "zh-CN"), [{ lessonId: lesson.id, contentId: "zh-point" }]);
  const enVersion = lessonBookmarkContext(course, lesson.id, "video", "en-GB");
  const zhVersion = lessonBookmarkContext(course, lesson.id, "video", "zh-CN");
  assert.notEqual(zhVersion.contentVersion, enVersion.contentVersion);
  assert.equal(zhVersion.number, 1);
  assert.equal(resolveBookmarkLp(course, { courseId: course.id, lessonId: lesson.id, mode: "video", language: "zh-CN", contentId: "zh-point", contentVersion: zhVersion.contentVersion, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "localized-bookmark", positionMs: 1000 }), "1.1");
});

test("trial preview configuration keeps zero cutoffs and leaves old or private lessons unchanged", () => {
  const course = toProductCourseDetail({
    ...detail,
    sections: [{ id: "all", title: "Lessons", lessons: [
      { id: "zero-trial", title: "Zero trial", isPublic: true, trial: { videoCutoffSeconds: 0, textCutoffCode: null } },
      { id: "sparse-trial", title: "Sparse trial", isPublic: true, trial: { videoCutoffSeconds: 4 } },
      { id: "legacy-public", title: "Legacy public", isPublic: true },
      { id: "private", title: "Private", isPublic: false, trial: null },
    ] }],
  }, NOW);
  const lessons = course.sections[0]!.lessons;
  assert.deepEqual(lessons[0]!.preview, { textPointCount: 0, videoLimitSeconds: 0 });
  assert.deepEqual(lessons[1]!.preview, { textPointCount: 1, videoLimitSeconds: 4 }, "omitted text fields retain first-point behavior");
  assert.equal(lessons[2]!.preview, undefined, "old projections retain existing fallback behaviour");
  assert.equal(lessons[3]!.preview, undefined, "private lessons do not receive trial settings");
});

test("split text contents keep per-content previewHtml boundaries and their cutoff counts", async () => {
  const { buildTextLessonPreview } = await import("../../services/textLessonPreview");
  const asset = (id: string) => `/api/portal/v1/media/${detail.id}/assets/${id}`;
  const splitContents = (preview: string[]) => [
    { id: "text-1", title: "One", type: "text", mode: "lecture", html: "<h1>One</h1><p>ONE-SECRET</p>", previewHtml: preview[0] ?? "", nodes: [] },
    { id: "text-2", title: "Two", type: "text", mode: "lecture", html: "<h1>Two</h1><p>TWO-SECRET</p>", previewHtml: preview[1] ?? "", nodes: [] },
    { id: "text-3", title: "Three", type: "text", mode: "lecture", html: "<h1>Three</h1><p>THREE-SECRET</p>", previewHtml: preview[2] ?? "", nodes: [{ id: "hidden", title: "Hidden", type: "image", url: asset("hidden-asset"), triggerTime: 0 }] },
  ];
  const project = (trial: Record<string, unknown>, variant: Record<string, unknown>, contents: unknown[]) =>
    toProductCourseDetail({
      ...detail,
      defaultContentLanguage: "en-GB",
      learningLanguages: ["en-GB"],
      sections: [{ id: "all", title: "Lessons", lessons: [{
        id: "split-lesson", title: "Split lesson", isPublic: true, trial, contents,
        mediaByLanguage: { "en-GB": { durationSeconds: 60, contents, ...variant } },
      }] }],
    }, NOW);

  const cutoffContents = splitContents(["<h1>One</h1><p>ONE-SECRET</p>", "<h1>Two</h1><p>TWO-SECRET</p>", ""]);
  const cutoff = project(
    { videoCutoffSeconds: 30, textCutoffLearningPointId: "lp-2", textCutoffCode: "T2" },
    { videoCutoffSeconds: 30, textCutoffLearningPointId: "lp-2", textCutoffCode: "T2" },
    cutoffContents,
  );
  const lesson = cutoff.sections[0]!.lessons[0]!;
  assert.deepEqual(lesson.preview, { textPointCount: 1, videoLimitSeconds: 30 });
  assert.deepEqual(lesson.mediaByLanguage?.["en-GB"].preview, { textPointCount: 1, videoLimitSeconds: 30 });
  const localized = lessonForLanguage(lesson, "en-GB", cutoff.defaultContentLanguage);
  assert.equal(localized.preview?.textPointCount, 1);
  const guest = buildTextLessonPreview(localized, cutoff.id, false, cutoff);
  assert.deepEqual(guest.textPreview?.points, { "text-1": "full", "text-2": "full", "text-3": "locked" });
  assert.match(guest.contents[0]!.html!, /ONE-SECRET/);
  assert.match(guest.contents[1]!.html!, /TWO-SECRET/);
  assert.deepEqual(guest.contents[2], { id: "text-3", title: "Three", type: "text", mode: "lecture", nodes: [] });
  assert.doesNotMatch(JSON.stringify(guest), /THREE-SECRET|hidden-asset/);
  const enrolled = buildTextLessonPreview(localized, cutoff.id, true, cutoff);
  assert.equal(enrolled.textPreview, undefined);
  assert.match(enrolled.contents[2]!.html!, /THREE-SECRET/);
  assert.equal(enrolled.contents[2]!.nodes.length, 1);

  const noneContents = splitContents(["", "", ""]);
  const none = project(
    { videoCutoffSeconds: 30, textCutoffLearningPointId: null, textCutoffCode: null },
    { videoCutoffSeconds: 30, textCutoffLearningPointId: null, textCutoffCode: null },
    noneContents,
  );
  const noneLesson = none.sections[0]!.lessons[0]!;
  assert.deepEqual(noneLesson.preview, { textPointCount: 0, videoLimitSeconds: 30 });
  assert.deepEqual(noneLesson.mediaByLanguage?.["en-GB"].preview, { textPointCount: 0, videoLimitSeconds: 30 });
  const noneLocalized = lessonForLanguage(noneLesson, "en-GB", none.defaultContentLanguage);
  assert.equal(noneLocalized.preview?.textPointCount, 0);
  const locked = buildTextLessonPreview(noneLocalized, none.id, false, none);
  assert.deepEqual(locked.textPreview?.points, { "text-1": "locked", "text-2": "locked", "text-3": "locked" });
  assert.doesNotMatch(JSON.stringify(locked), /ONE-SECRET|TWO-SECRET|THREE-SECRET|hidden-asset/);
  for (const content of locked.contents) {
    assert.equal("html" in content, false);
    assert.deepEqual(content.nodes, []);
  }
});

test("localized lesson summaries prefer summariesByLanguage even without a matching media variant", () => {
  const course = toProductCourseDetail({
    ...detail,
    defaultContentLanguage: "en-GB",
    learningLanguages: ["en-GB"],
    sections: [{ id: "all", title: "Lessons", lessons: [{
      id: "summary-lesson", title: "Lesson", titlesByLanguage: { "en-GB": "Lesson", "zh-CN": "中文课时" },
      summary: "English default",
      summariesByLanguage: { "en-GB": "English description", "zh-CN": "中文简介" },
      mediaByLanguage: { "en-GB": { summary: "English media", durationSeconds: 60, contents: [] } },
    }] }],
  }, NOW);
  const lesson = course.sections[0]!.lessons[0]!;
  assert.deepEqual(lesson.summariesByLanguage, { "en-GB": "English description", "zh-CN": "中文简介" });
  const zh = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage);
  assert.equal(zh.title, "中文课时");
  assert.equal(zh.summary, "中文简介");
  assert.equal(lessonForLanguage(lesson, "en-GB", course.defaultContentLanguage).summary, "English description");
  assert.equal(lessonForLanguage(lesson, "en-GB").summary, "English description");
  for (const blank of ["", "   ", "\t\n"]) {
    assert.equal(lessonForLanguage({ ...lesson, summariesByLanguage: { "zh-CN": blank } }, "zh-CN", "en-GB").summary, "English media");
    assert.equal(lessonForLanguage({ ...lesson, summariesByLanguage: { "zh-CN": blank }, mediaByLanguage: { "en-GB": { summary: blank, durationSeconds: 60, contents: [] } } }, "zh-CN", "en-GB").summary, "English default");
    assert.equal(lessonForLanguage({ ...lesson, summariesByLanguage: { "zh-CN": blank }, mediaByLanguage: { "zh-CN": { summary: "中文媒", durationSeconds: 60, contents: [] } } }, "zh-CN", "en-GB").summary, "中文媒");
  }
});

test("unknown categories fall back to European Humanities", () => {
  assert.equal(mapAdminCategory("Science"), "Science");
  assert.equal(mapAdminCategory("science"), "Science", "case differences still match");
  assert.equal(mapAdminCategory("Society"), "Society");
  assert.equal(mapAdminCategory("社会"), "Society", "legacy Chinese value remains compatible");
  assert.equal(mapAdminCategory("Philosophy"), "European Humanities");
  assert.equal(mapAdminCategory(null), "European Humanities");
});

test("tolerates missing or non-array optional fields", () => {
  const sparse = toProductCourseDetail({ id: "uuid-9", slug: "sparse" }, NOW);
  assert.deepEqual(sparse.outcomes, []);
  assert.deepEqual(sparse.features, []);
  assert.deepEqual(sparse.sections, []);
  assert.equal(sparse.title, "sparse");
  assert.equal(sparse.category, "European Humanities");
});

test("the media URL rewrite trusts only the last path segment", () => {
  assert.equal(
    adminAssetProxyUrl("course-uuid", "/api/portal/v1/media/course-uuid/assets/asset-1?x=1"),
    "/api/admin-course-media/course-uuid/assets/asset-1",
  );
  assert.equal(adminAssetProxyUrl("course-uuid", "/api/portal/v1/media/course-uuid/cover"), undefined);
  assert.equal(adminAssetProxyUrl("course-uuid", ""), undefined);
});

test("untitled projection content and nodes remain playable after learner sanitisation", async () => {
  const { buildTextLessonPreview } = await import('../../services/textLessonPreview');
  const course = toProductCourseDetail({ ...detail, sections: [{ id: 's', title: 'Section', lessons: [{
    id: 'l', title: 'Community introduction', isPublic: true, contents: [{ id: 'v', type: 'video', url: `/api/portal/v1/media/${detail.id}/assets/0a1b2c3d-2222-4222-8222-222222222222`, nodes: [{ id: 'n', type: 'image', triggerTime: 2, url: `/api/portal/v1/media/${detail.id}/assets/0a1b2c3d-3333-4333-8333-333333333333` }] }],
  }] }] }, NOW);
  const lesson = course.sections[0]!.lessons[0]!;
  for (const entitled of [false, true]) {
    const video = buildTextLessonPreview(lesson, course.id, entitled, course).contents[0];
    assert.equal(video?.title, 'Community introduction');
    assert.match(video?.url || '', /\/api\/admin-course-media\//);
    assert.ok(video?.nodes[0]?.title);
  }
});

test("video learning points preserve startSeconds and unique nodes across playback sanitization", async () => {
  const { buildTextLessonPreview } = await import('../../services/textLessonPreview');
  const videoAsset = `/api/portal/v1/media/${detail.id}/assets/0a1b2c3d-2222-4222-8222-222222222222`;
  const imageAsset = `/api/portal/v1/media/${detail.id}/assets/0a1b2c3d-3333-4333-8333-333333333333`;
  const course = toProductCourseDetail({
    ...detail,
    sections: [{
      id: "all",
      title: "Lessons",
      lessons: [{
        id: "lesson-uuid-2",
        title: "Workplace Communication",
        isPublic: true,
        contents: [
          {
            id: "L001-video-V1",
            title: "Structured expression",
            type: "video",
            mode: "lecture",
            url: videoAsset,
            startSeconds: 0,
            nodes: [{ id: "E001", title: "Framework", type: "image", url: imageAsset, triggerTime: 15 }],
          },
          {
            id: "L001-video-V2",
            title: "Upward communication",
            type: "video",
            mode: "lecture",
            url: videoAsset,
            startSeconds: 180,
            nodes: [],
          },
          {
            id: "L001-video-V3",
            title: "Ignored negative start",
            type: "video",
            mode: "lecture",
            url: videoAsset,
            startSeconds: -5,
            nodes: [],
          },
        ],
      }],
    }],
  }, NOW);

  const lesson = course.sections[0]!.lessons[0]!;
  const sanitized = buildTextLessonPreview(lesson, course.id, true, course).contents;
  assert.equal(sanitized.length, 3);
  assert.equal(sanitized[0]!.title, "Structured expression");
  assert.equal(sanitized[0]!.startSeconds, 0);
  assert.equal(sanitized[0]!.nodes[0]!.title, "Framework");
  assert.equal(sanitized[1]!.title, "Upward communication");
  assert.equal(sanitized[1]!.startSeconds, 180);
  assert.equal(sanitized[2]!.startSeconds, undefined);
});

test("a course-level preview switch and selection take precedence over old per-lesson preview flags", () => {
  const sections = [{ lessons: [{
    id: "trial-lesson", isPublic: true, trial: { videoCutoffSeconds: 9, textCutoffCode: "T1" },
    mediaByLanguage: { "en-GB": { videoCutoffSeconds: 9, textCutoffCode: "T1", contents: [] } },
  }] }];
  for (const trial of [null, { enabled: false, lessonIds: ["trial-lesson"] }, { enabled: true, lessonIds: [] },
    { enabled: true, lessonIds: ["different"] }, { enabled: true, lessonIds: "trial-lesson" }]) {
    const lesson = toProductCourseDetail({ ...detail, trial, sections }, NOW).sections[0].lessons[0];
    assert.equal(lesson.isPublic, false);
    assert.equal(lesson.preview, undefined);
    assert.equal(lesson.mediaByLanguage?.["en-GB"].preview, undefined);
  }
  for (const trial of [undefined, { enabled: true, lessonIds: ["trial-lesson"] }]) {
    const lesson = toProductCourseDetail({ ...detail, trial, sections }, NOW).sections[0].lessons[0];
    assert.equal(lesson.isPublic, true);
    assert.equal(lesson.preview?.videoLimitSeconds, 9);
    assert.equal(lesson.mediaByLanguage?.["en-GB"].preview?.videoLimitSeconds, 9);
  }
});

test("localized authored questions map independently and old projections keep their previous fallback", () => {
  const localized = toProductCourseDetail({
    ...detail,
    sections: [{ id: "section", lessons: [{
      id: "lesson",
      titlesByLanguage: { "en-GB": "Models", "zh-CN": "模型" },
      assessmentByLanguage: {
        "en-GB": { knowledge: [{ id: "K-01", prompt: "What is a model?", referenceAnswer: "A representation." }], application: null },
        "zh-CN": { knowledge: [{ id: "K-02", prompt: "什么是模型？", referenceAnswer: "简化表示。" }], application: null },
      },
    }] }],
  }, NOW);
  const lesson = localized.sections[0].lessons[0];
  assert.deepEqual(lessonForLanguage(lesson, "en-GB", "en-GB").assessments?.knowledge.map(item => item.id), ["K-01"]);
  assert.deepEqual(lessonForLanguage(lesson, "zh-CN", "en-GB").assessments?.knowledge.map(item => item.id), ["K-02"]);
  assert.equal(lessonForLanguage(toProductCourseDetail(detail, NOW).sections[0].lessons[0], "zh-CN", "en-GB").assessments, undefined);
  const published = toProductCourseDetail({ ...detail, publishedVersionId: "published" }, NOW);
  assert.equal(published.sections[0].lessons[0].assessments?.application, null);
});

test("a course preserves its published learning languages independently of localized titles", () => {
  const projection = { ...detail, learningLanguages: ["zh-CN"], titlesByLanguage: { "en-GB": "Modeling life", "zh-CN": "建模生命" } };
  assert.deepEqual(toProductCourseDetail(projection, NOW).learningLanguages, ["zh-CN"]);
  assert.deepEqual(toProductCourseSummary(projection, NOW).learningLanguages, ["zh-CN"]);
  assert.equal(toProductCourseDetail(detail, NOW).learningLanguages, undefined);
});
