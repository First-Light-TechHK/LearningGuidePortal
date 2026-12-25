import assert from "node:assert/strict";
import { test } from "node:test";
import type { LessonContent } from "../../contracts/lesson-content";
import type { ProductCourse, ProductLesson, ProductStudyEvent } from "../../contracts/product";
import {
  completedLessonIdsForEffectiveLanguage,
  courseTrackLanguage,
  effectiveLanguageForMode,
  eventEffectiveLanguage,
  eventMatchesEffectiveLanguage,
  lessonEffectiveLanguage,
  lessonStudyMaterialLanguages,
} from "../../lib/effectiveLanguage";

const video = (id: string, url: string, extra: Record<string, unknown> = {}): LessonContent =>
  ({ id, title: id, type: "video", mode: "lecture", url, nodes: [], ...extra });

const lesson = (
  mediaByLanguage: ProductLesson["mediaByLanguage"],
  contents: ProductLesson["contents"] = [],
  body = "",
  extra: Partial<ProductLesson> = {},
) => ({ id: "lesson", title: "Lesson", body, durationMinutes: 1, isPublic: false, contents, mediaByLanguage, ...extra }) as unknown as ProductLesson;

const course = (defaultContentLanguage?: string) => ({ defaultContentLanguage }) as Pick<ProductCourse, "defaultContentLanguage">;

const event = (extra: Partial<ProductStudyEvent>): ProductStudyEvent => ({
  id: "event", userId: "user", courseId: "course", lessonId: "lesson", event: "complete",
  seconds: 0, clientEventId: "event", createdAt: "2026-12-24T00:00:00.000Z", ...extra,
});

test("an English-only lesson keeps English progress on a Chinese site", () => {
  const english = lesson({ "en-GB": { contents: [video("v", "/en.mp4")], durationSeconds: 5 } });
  assert.deepEqual(lessonStudyMaterialLanguages(english, "en-GB"), ["en-GB"]);
  assert.equal(lessonEffectiveLanguage(course("en-GB"), english, "zh-CN"), "en-GB");
  assert.equal(lessonEffectiveLanguage(course("en-GB"), english, "en-GB"), "en-GB");
});

test("a Chinese-only lesson uses Chinese progress on an English site", () => {
  const chinese = lesson({ "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 } });
  assert.deepEqual(lessonStudyMaterialLanguages(chinese, "zh-CN"), ["zh-CN"]);
  assert.equal(lessonEffectiveLanguage(course("zh-CN"), chinese, "en-GB"), "zh-CN");
  assert.equal(lessonEffectiveLanguage(course("en-GB"), chinese, "en-GB"), "zh-CN");
});

test("partial translation uses the site language when that edition has study material and otherwise falls back to the default", () => {
  const translated = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 },
  });
  assert.deepEqual(lessonStudyMaterialLanguages(translated, "en-GB"), ["en-GB", "zh-CN"]);
  assert.equal(lessonEffectiveLanguage(course("en-GB"), translated, "zh-CN"), "zh-CN");
  assert.equal(lessonEffectiveLanguage(course("en-GB"), translated, "en-GB"), "en-GB");

  const emptyChinese = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [], durationSeconds: 0 },
  });
  assert.deepEqual(lessonStudyMaterialLanguages(emptyChinese, "en-GB"), ["en-GB"]);
  assert.equal(lessonEffectiveLanguage(course("en-GB"), emptyChinese, "zh-CN"), "en-GB");

  const inactiveChinese = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh-hidden", "/zh.mp4", { active: false })], durationSeconds: 5 },
  });
  assert.equal(lessonEffectiveLanguage(course("en-GB"), inactiveChinese, "zh-CN"), "en-GB");
});

test("default content language is used when the site variant is absent, and legacy contents/body belong to the default language", () => {
  const defaultOnly = lesson({ "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 } });
  assert.equal(lessonEffectiveLanguage(course("zh-CN"), defaultOnly, "en-GB"), "zh-CN");

  const legacyEnglish = lesson(undefined, [video("legacy", "/legacy.mp4")]);
  assert.deepEqual(lessonStudyMaterialLanguages(legacyEnglish, "en-GB"), ["en-GB"]);
  assert.equal(lessonEffectiveLanguage(course("en-GB"), legacyEnglish, "zh-CN"), "en-GB");

  const legacyChineseBody = lesson(undefined, [], "中文正文", {});
  assert.deepEqual(lessonStudyMaterialLanguages(legacyChineseBody, "zh-CN"), ["zh-CN"]);
  assert.equal(lessonEffectiveLanguage(course("zh-CN"), legacyChineseBody, "en-GB"), "zh-CN");

  const empty = lesson({}, []);
  assert.deepEqual(lessonStudyMaterialLanguages(empty, "en-GB"), []);
  assert.equal(lessonEffectiveLanguage(course("en-GB"), empty, "zh-CN"), "en-GB");
});

test("effective language for a mode falls back per mode", () => {
  const mixed = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [{ id: "zh-text", title: "中文", type: "text", mode: "lecture", html: "<p>文</p>", nodes: [] }], durationSeconds: null },
  });
  assert.equal(effectiveLanguageForMode(course("en-GB"), mixed, "video", "zh-CN"), "en-GB");
  assert.equal(effectiveLanguageForMode(course("en-GB"), mixed, "text", "zh-CN"), "zh-CN");
});

test("old events are read by their historical edition while new events keep their effective-language marker", () => {
  const englishOnly = lesson({ "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 } });
  assert.equal(eventEffectiveLanguage(course("en-GB"), englishOnly, event({ contentLanguage: "zh-CN" })), "en-GB");
  assert.equal(eventEffectiveLanguage(course("en-GB"), englishOnly, event({ contentLanguage: undefined })), "en-GB");

  const bilingual = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 },
  });
  assert.equal(eventEffectiveLanguage(course("en-GB"), bilingual, event({ contentLanguage: "zh-CN" })), "zh-CN");
  assert.equal(eventEffectiveLanguage(course("en-GB"), bilingual, event({ contentLanguage: "zh-CN", effectiveContentLanguage: "en-GB" })), "en-GB");

  // A new event recorded while the lesson was English-only is not reclassified
  // after a Chinese edition is added later.
  const laterTranslated = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 },
  });
  assert.equal(eventEffectiveLanguage(course("en-GB"), laterTranslated, event({ contentLanguage: "zh-CN", effectiveContentLanguage: "en-GB" })), "en-GB");
  assert.equal(eventMatchesEffectiveLanguage(course("en-GB"), laterTranslated, event({ contentLanguage: "zh-CN", effectiveContentLanguage: "en-GB" }), "zh-CN"), false);
  assert.equal(eventMatchesEffectiveLanguage(course("en-GB"), laterTranslated, event({ contentLanguage: "zh-CN", effectiveContentLanguage: "en-GB" }), "en-GB"), true);
});

test("a partially translated course tracks the site language when any Lesson has material in it", () => {
  const englishOnly = lesson({ "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 } }, [], "", { id: "english-only" });
  const translated = lesson({
    "en-GB": { contents: [video("en2", "/en2.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh2", "/zh2.mp4")], durationSeconds: 5 },
  }, [], "", { id: "translated" });
  const partial = {
    id: "course", defaultContentLanguage: "en-GB",
    sections: [{ id: "s", title: "S", lessons: [englishOnly, translated] }],
  } as unknown as ProductCourse;
  assert.equal(courseTrackLanguage(partial, "zh-CN"), "zh-CN");
  assert.equal(courseTrackLanguage(partial, "en-GB"), "en-GB");

  const emptyVariant = lesson({
    "en-GB": { contents: [video("en3", "/en3.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [], durationSeconds: 0 },
  }, [], "", { id: "empty-variant" });
  const untranslated = {
    id: "course", defaultContentLanguage: "en-GB",
    sections: [{ id: "s", title: "S", lessons: [englishOnly, emptyVariant] }],
  } as unknown as ProductCourse;
  assert.equal(courseTrackLanguage(untranslated, "zh-CN"), "en-GB", "an empty translation variant is not translated material");
});

test("legacy events ignore empty mediaByLanguage variants and stay on the effective language", () => {
  const emptyChinese = lesson({ "zh-CN": { contents: [], durationSeconds: 0 } }, [], "Legacy body", { id: "empty-chinese" });
  const fixtures = {
    id: "course", defaultContentLanguage: "en-GB",
    sections: [{ id: "s", title: "S", lessons: [emptyChinese] }],
  } as unknown as ProductCourse;
  assert.equal(lessonEffectiveLanguage(fixtures, emptyChinese, "zh-CN"), "en-GB");
  assert.equal(lessonEffectiveLanguage(fixtures, emptyChinese, "en-GB"), "en-GB");
  const legacy = event({ lessonId: "empty-chinese", contentLanguage: "zh-CN" });
  assert.equal(eventEffectiveLanguage(fixtures, emptyChinese, legacy), "en-GB");
  assert.deepEqual(completedLessonIdsForEffectiveLanguage(fixtures, [legacy], "en-GB"), ["empty-chinese"]);
  assert.deepEqual(completedLessonIdsForEffectiveLanguage(fixtures, [legacy], "zh-CN"), ["empty-chinese"]);

  const activeChinese = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 },
  }, [], "", { id: "active-chinese" });
  const activeFixtures = {
    id: "course", defaultContentLanguage: "en-GB",
    sections: [{ id: "s", title: "S", lessons: [activeChinese] }],
  } as unknown as ProductCourse;
  assert.equal(eventEffectiveLanguage(activeFixtures, activeChinese, event({ lessonId: "active-chinese", contentLanguage: "zh-CN" })), "zh-CN");
});

test("completion is bucketed by each lesson's effective language", () => {
  const bilingual = lesson({
    "en-GB": { contents: [video("en", "/en.mp4")], durationSeconds: 5 },
    "zh-CN": { contents: [video("zh", "/zh.mp4")], durationSeconds: 5 },
  });
  const englishOnly = lesson({ "en-GB": { contents: [video("en2", "/en2.mp4")], durationSeconds: 5 } }, [], "", { id: "english-only" });
  const fixtures = {
    id: "course",
    defaultContentLanguage: "en-GB",
    sections: [{ id: "s", title: "S", lessons: [{ ...bilingual, id: "bilingual" }, englishOnly] }],
  } as unknown as ProductCourse;
  const events = [
    event({ lessonId: "bilingual", contentLanguage: "en-GB", effectiveContentLanguage: "en-GB" }),
    event({ lessonId: "english-only", contentLanguage: "zh-CN", effectiveContentLanguage: "en-GB" }),
  ];
  assert.deepEqual(completedLessonIdsForEffectiveLanguage(fixtures, events, "zh-CN"), ["english-only"]);
  assert.deepEqual(completedLessonIdsForEffectiveLanguage(fixtures, events, "en-GB"), ["bilingual", "english-only"]);
  assert.deepEqual(completedLessonIdsForEffectiveLanguage(fixtures, [event({ lessonId: "bilingual", contentLanguage: "zh-CN", effectiveContentLanguage: "zh-CN" }), ...events], "zh-CN"), ["bilingual", "english-only"]);
  assert.equal(courseTrackLanguage(fixtures, "zh-CN"), "zh-CN");
  assert.equal(courseTrackLanguage({ defaultContentLanguage: "en-GB", sections: [{ id: "s", title: "S", lessons: [englishOnly] }] } as unknown as ProductCourse, "zh-CN"), "en-GB");
});
