import assert from "node:assert/strict";
import { test } from "node:test";
import { lessonForLanguage, toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { assessmentVariant } from "@/services/lessonAssessmentService";
import { buildTextLessonPreview } from "@/services/textLessonPreview";
import type { ProductCourse, ProductLesson } from "@/services/productStore";

const NOW = "2026-12-24T00:00:00.000Z";
const ADMIN_ID = "4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2";
const asset = (name: string) => `/api/portal/v1/media/${ADMIN_ID}/assets/${name}`;
const enVideo = { id: "en-video", type: "video", mode: "lecture", title: "English video", url: asset("en-video"), nodes: [] };
const enText = { id: "en-text", type: "text", mode: "lecture", title: "English text", html: "<p>English point</p>", nodes: [] };
const zhVideo = { id: "zh-video", type: "video", mode: "lecture", title: "中文视频", url: asset("zh-video"), nodes: [] };
const zhText = { id: "zh-text", type: "text", mode: "lecture", title: "中文文本", html: "<p>中文要点</p>", nodes: [] };

function detail(lessons: unknown[]) {
  return {
    id: ADMIN_ID,
    slug: "fallback-course",
    title: "Fallback course",
    defaultContentLanguage: "en-GB",
    learningLanguages: ["en-GB", "zh-CN"],
    sections: [{ id: "all", title: "Lessons", lessons }],
  } as unknown as Parameters<typeof toProductCourseDetail>[0];
}

test("an English-only Lesson on a Chinese site keeps effective en-GB and falls back per material group", () => {
  const course = toProductCourseDetail(detail([{
    id: "english-only",
    title: "English lesson",
    titlesByLanguage: { "en-GB": "English lesson", "zh-CN": "中文标题" },
    summary: "English summary",
    isPublic: true,
    trial: { videoCutoffSeconds: 7, textCutoffCode: "T1" },
    contents: [enVideo, enText],
    mediaByLanguage: {
      "en-GB": { durationSeconds: 120, videoCutoffSeconds: 7, textCutoffCode: "T1", contents: [enVideo, enText] },
    },
  }]), NOW);
  const lesson = course.sections[0].lessons[0];
  assert.equal(lessonEffectiveLanguage(course, lesson, "zh-CN"), "en-GB");
  const direct = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage);
  for (const localized of [direct, lessonForLanguage(lesson, "en-GB", course.defaultContentLanguage)]) {
    assert.deepEqual(localized.contents?.map(item => item.id), ["en-video", "en-text"]);
    assert.equal(localized.videoDurationSeconds, 120);
    assert.deepEqual(localized.preview, { videoLimitSeconds: 7, textPointCount: 1 });
  }
});

test("a Chinese variant with only a summary falls back to default study contents and duration", () => {
  const course = toProductCourseDetail(detail([{
    id: "summary-only",
    title: "English lesson",
    titlesByLanguage: { "en-GB": "English lesson", "zh-CN": "中文标题" },
    summary: "English summary",
    isPublic: true,
    trial: { videoCutoffSeconds: 7, textCutoffCode: "T1" },
    contents: [enVideo, enText],
    mediaByLanguage: {
      "en-GB": { summary: "English summary", durationSeconds: 120, videoCutoffSeconds: 7, textCutoffCode: "T1", contents: [enVideo, enText] },
      "zh-CN": { summary: "中文简介", durationSeconds: null, contents: [] },
    },
  }]), NOW);
  const lesson = course.sections[0].lessons[0];
  assert.equal(lessonEffectiveLanguage(course, lesson, "zh-CN"), "en-GB");
  const zh = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage);
  assert.equal(zh.title, "中文标题");
  assert.equal(zh.summary, "中文简介");
  assert.deepEqual(zh.contents?.map(item => item.id), ["en-video", "en-text"]);
  assert.equal(zh.videoDurationSeconds, 120);
  assert.deepEqual(zh.preview, { videoLimitSeconds: 7, textPointCount: 1 });
});

test("partial translation merges translated text with default video and falls back KT/AT independently", () => {
  const course = toProductCourseDetail(detail([{
    id: "partial",
    title: "Partial lesson",
    titlesByLanguage: { "en-GB": "Partial lesson", "zh-CN": "部分翻译" },
    summary: "English summary",
    isPublic: true,
    trial: { videoCutoffSeconds: 7, textCutoffCode: "T1" },
    contents: [enVideo, enText],
    mediaByLanguage: {
      "en-GB": { durationSeconds: 120, videoCutoffSeconds: 7, textCutoffCode: "T1", contents: [enVideo, enText] },
      "zh-CN": { durationSeconds: 60, contents: [zhText] },
    },
    assessmentByLanguage: {
      "en-GB": {
        knowledge: [{ id: "K-EN", prompt: "English question?", referenceAnswer: "English answer" }],
        application: { id: "app-en", paragraphs: ["English application"], reference: ["English reference"], revision: "r-en" },
      },
      "zh-CN": {
        knowledge: [],
        application: { id: "app-zh", paragraphs: ["中文应用题"], reference: ["中文参考"], revision: "r-zh" },
      },
    },
  }]), NOW);
  const lesson = course.sections[0].lessons[0];
  assert.equal(lessonEffectiveLanguage(course, lesson, "zh-CN"), "zh-CN");
  const zh = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage);
  assert.deepEqual(zh.contents?.map(item => [item.id, item.type]), [["en-video", "video"], ["zh-text", "text"]]);
  assert.equal(zh.videoDurationSeconds, 120, "duration follows the selected video variant");
  assert.deepEqual(zh.preview, { videoLimitSeconds: 7, textPointCount: 1 });
  assert.deepEqual(zh.assessments?.knowledge.map(question => question.id), ["K-EN"]);
  assert.equal(zh.assessments?.application?.id, "app-zh");
  assert.deepEqual(lessonAssessmentAvailability(zh), { knowledge: 1, application: true });
});

test("empty assessment subpackages fall back to the default language definition", () => {
  const course = toProductCourseDetail(detail([{
    id: "empty-assessment",
    title: "Lesson",
    isPublic: true,
    mediaByLanguage: { "zh-CN": { contents: [zhText], durationSeconds: 30 } },
    assessmentByLanguage: {
      "en-GB": {
        knowledge: [{ id: "K-EN", prompt: "Question?", referenceAnswer: "Answer" }],
        application: { id: "app-en", paragraphs: ["English application"], reference: ["English reference"] },
      },
      "zh-CN": { knowledge: [], application: null },
    },
  }]), NOW);
  const lesson = course.sections[0].lessons[0];
  const zh = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage);
  assert.deepEqual(zh.assessments?.knowledge.map(question => question.id), ["K-EN"]);
  assert.equal(zh.assessments?.application?.id, "app-en");
});

test("trial cutoffs treat null as missing, fall back to default, and preserve explicit zero", () => {
  const course = toProductCourseDetail(detail([
    {
      id: "null-cutoffs", title: "Null cutoffs", isPublic: true,
      trial: { videoCutoffSeconds: 5, textCutoffCode: "T1" },
      contents: [enVideo, zhVideo],
      mediaByLanguage: {
        "en-GB": { videoCutoffSeconds: 5, textCutoffCode: "T1", contents: [enVideo] },
        "zh-CN": { videoCutoffSeconds: null, textCutoffLearningPointId: null, textCutoffCode: null, contents: [zhVideo] },
      },
    },
    {
      id: "zero-cutoff", title: "Zero cutoff", isPublic: true,
      trial: { videoCutoffSeconds: 5, textCutoffCode: "T1" },
      contents: [enVideo, zhVideo],
      mediaByLanguage: {
        "en-GB": { videoCutoffSeconds: 5, textCutoffCode: "T1", contents: [enVideo] },
        "zh-CN": { videoCutoffSeconds: 0, textCutoffCode: null, contents: [zhVideo] },
      },
    },
  ]), NOW);
  const [nulls, zero] = course.sections[0].lessons;
  assert.deepEqual(lessonForLanguage(nulls!, "zh-CN", "en-GB").preview, { videoLimitSeconds: 5, textPointCount: 1 });
  assert.deepEqual(lessonForLanguage(zero!, "zh-CN", "en-GB").preview, { videoLimitSeconds: 0, textPointCount: 1 });
  const legacy = { id: "legacy", title: "Legacy", body: "", durationMinutes: 1, isPublic: true,
    preview: { videoLimitSeconds: 3, textPointCount: 0 }, contents: [enText] } as Parameters<typeof lessonForLanguage>[0];
  assert.deepEqual(lessonForLanguage(legacy, "en-GB", "en-GB").preview, { videoLimitSeconds: 3, textPointCount: 0 });
});

test("variant preview cutoffs fall back to the default language preview configuration", () => {
  const lesson = {
    id: "preview-fallback", title: "Preview fallback", body: "", durationMinutes: 1, isPublic: true,
    mediaByLanguage: {
      "en-GB": { contents: [enVideo], durationSeconds: 30, preview: { videoLimitSeconds: 5, textPointCount: 2 } },
      "zh-CN": { contents: [zhVideo], durationSeconds: 20 },
    },
  } as unknown as ProductLesson;
  const zh = lessonForLanguage(lesson, "zh-CN", "en-GB");
  assert.deepEqual(zh.contents?.map(item => item.id), ["zh-video"]);
  assert.deepEqual(zh.preview, { videoLimitSeconds: 5, textPointCount: 2 });
});

test("assessment variants follow the effective learning language instead of the site locale", () => {
  const course = { defaultContentLanguage: "en-GB" } as unknown as ProductCourse;
  const assessmentByLanguage = {
    "en-GB": {
      knowledge: [{ id: "K-EN", prompt: "English?", referenceAnswer: "Yes" }],
      application: { id: "app-en", paragraphs: ["English"], reference: ["Answer"] },
    },
    "zh-CN": {
      knowledge: [{ id: "K-ZH", prompt: "中文？", referenceAnswer: "是" }],
      application: { id: "app-zh", paragraphs: ["中文"], reference: ["答案"] },
    },
  };
  const englishOnly = {
    id: "english", title: "English", body: "", durationMinutes: 1, isPublic: true,
    mediaByLanguage: { "en-GB": { durationSeconds: 30, contents: [enVideo] } },
    assessmentByLanguage,
  } as unknown as ProductLesson;
  const onChineseSite = assessmentVariant(course, englishOnly, "zh-CN");
  assert.equal(onChineseSite.contentLanguage, undefined, "effective en-GB is the default bucket");
  assert.deepEqual(onChineseSite.lesson.assessments?.knowledge.map(question => question.id), ["K-EN"]);
  assert.equal(onChineseSite.lesson.assessments?.application?.id, "app-en");

  const chineseOnly = {
    ...englishOnly,
    id: "chinese",
    mediaByLanguage: { "zh-CN": { durationSeconds: 30, contents: [zhVideo] } },
  } as unknown as ProductLesson;
  const onEnglishSite = assessmentVariant(course, chineseOnly, "en-GB");
  assert.equal(onEnglishSite.contentLanguage, "zh-CN");
  assert.deepEqual(onEnglishSite.lesson.assessments?.knowledge.map(question => question.id), ["K-ZH"]);
  assert.equal(onEnglishSite.lesson.assessments?.application?.id, "app-zh");
});

test("display metadata follows the site locale while contents and assessment follow the effective language", () => {
  const course = toProductCourseDetail(detail([{
    id: "summary-only",
    title: "English lesson",
    titlesByLanguage: { "en-GB": "English lesson", "zh-CN": "中文标题" },
    summary: "English summary",
    isPublic: true,
    trial: { videoCutoffSeconds: 7, textCutoffCode: "T1" },
    contents: [enVideo, enText],
    mediaByLanguage: {
      "en-GB": { summary: "English summary", durationSeconds: 120, videoCutoffSeconds: 7, textCutoffCode: "T1", contents: [enVideo, enText] },
      "zh-CN": { summary: "中文简介", durationSeconds: null, contents: [] },
    },
  }]), NOW);
  const lesson = course.sections[0].lessons[0];
  assert.equal(lessonEffectiveLanguage(course, lesson, "zh-CN"), "en-GB");
  const zh = lessonForLanguage(lesson, "en-GB", course.defaultContentLanguage, "zh-CN");
  assert.equal(zh.title, "中文标题");
  assert.equal(zh.summary, "中文简介");
  assert.deepEqual(zh.contents?.map(item => item.id), ["en-video", "en-text"]);
  assert.deepEqual(zh.preview, { videoLimitSeconds: 7, textPointCount: 1 });
});

test("a non-default projected trial preview keeps its own cutoff and reads as the first point", () => {
  const zhTextWithPreview = {
    id: "zh-text", type: "text", mode: "lecture", title: "中文文本",
    html: '<h1 data-lp="T1-ZH">第一节</h1><p>中文一</p><h1 data-lp="T2-ZH">第二节</h1><p>中文二</p><h1 data-lp="T3-ZH">第三节</h1><p>中文三</p>',
    previewHtml: '<h1 data-lp="T1-ZH">第一节</h1><p>中文一</p><h1 data-lp="T2-ZH">第二节</h1><p>中文二</p>',
    nodes: [],
  };
  const course = toProductCourseDetail(detail([{
    id: "trial-zh",
    title: "Trial lesson",
    titlesByLanguage: { "en-GB": "Trial lesson", "zh-CN": "试看课时" },
    summary: "English summary",
    isPublic: true,
    trial: { videoCutoffSeconds: 30, textCutoffLearningPointId: "lp-zh", textCutoffCode: "T2-ZH" },
    contents: [],
    mediaByLanguage: {
      "en-GB": { durationSeconds: 120, videoCutoffSeconds: 30, textCutoffLearningPointId: "lp-en", textCutoffCode: "T1", contents: [enVideo] },
      "zh-CN": { durationSeconds: 120, videoCutoffSeconds: 30, textCutoffLearningPointId: "lp-zh", textCutoffCode: "T2-ZH", contents: [zhVideo, zhTextWithPreview] },
    },
  }]), NOW);
  const lesson = course.sections[0].lessons[0];
  assert.equal(lessonEffectiveLanguage(course, lesson, "zh-CN"), "zh-CN");
  const zh = lessonForLanguage(lesson, "zh-CN", course.defaultContentLanguage, "zh-CN");
  assert.deepEqual(zh.preview, { videoLimitSeconds: 30, textPointCount: 1 });
  assert.deepEqual(zh.contents?.map(item => item.id), ["zh-video", "zh-text"]);
  const preview = buildTextLessonPreview(zh, course.id, false, course);
  assert.equal(preview.textPreview?.points["zh-text"], "full");
  const projectedText = preview.contents.find(item => item.id === "zh-text");
  assert.match(projectedText?.html ?? "", /第一节/);
  assert.match(projectedText?.html ?? "", /中文二/);
  assert.doesNotMatch(projectedText?.html ?? "", /中文三/);
});

test("readings always follow en-GB while exhibits fall back to the default language and keep lessonNumber", () => {  const book = (id: string) => ({ id, kind: "book", title: id, author: "", description: "" });
  const exhibit = (id: string) => ({ node: { id, title: id, type: "image", triggerTime: 0, url: asset(id) }, thumbnail: "" });
  const course = {
    defaultContentLanguage: "en-GB",
    sections: [{ lessons: [
      { lessonNumber: "A1", mediaByLanguage: {
        "en-GB": { exploration: { readings: [book("en-a")], exhibits: [exhibit("en-a")] } },
        "zh-CN": { exploration: { readings: [book("zh-a")], exhibits: [] } },
      } },
      { mediaByLanguage: {
        "en-GB": { exploration: { readings: [book("en-b")], exhibits: [exhibit("en-b")] } },
        "zh-CN": { exploration: { readings: [], exhibits: [exhibit("zh-b")] } },
      } },
    ] }],
  } as unknown as Parameters<typeof courseExploration>[0];
  const display = courseExploration(course, "zh-CN");
  assert.deepEqual(display?.readings.map(item => item.id), ["en-a", "en-b"]);
  assert.deepEqual(display?.exhibits.map(item => item.node.id), ["en-a", "zh-b"]);
  assert.deepEqual(display?.exhibits.map(item => item.lessonNumber), ["A1", "02"]);
});
