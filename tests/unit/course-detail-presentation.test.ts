import assert from "node:assert/strict";
import { test } from "node:test";
import { courseCategoryPlan, courseDurationParts, courseLessonDuration, coursePrimaryLessonId } from "../../lib/courseDetailPresentation";
import type { CourseSyllabusItem } from "../../lib/coursePage";
import type { ProductPlan } from "../../services/productStore";
import en from "../../messages/en-GB.json";
import zh from "../../messages/zh-CN.json";

test("curriculum highlights only the server-recommended entitled Lesson and shows no primary when complete", () => {
  const syllabus: CourseSyllabusItem[] = Array.from({ length: 5 }, (_, index) => ({
    lessonId: String(index + 1), number: index + 1, title: `Lesson ${index + 1}`, access: "entitled", openable: true,
  }));
  const page = { syllabus, recommendedLessonId: "1" as string | null };
  assert.equal(coursePrimaryLessonId(page), "1");
  page.recommendedLessonId = "4";
  assert.equal(coursePrimaryLessonId(page), "4", "the recommended Lesson is the only primary entry");
  page.recommendedLessonId = "2";
  syllabus[1].openable = false;
  assert.equal(coursePrimaryLessonId(page), null, "a non-openable Lesson cannot be primary");
  syllabus[1].openable = true;
  syllabus[1].access = "locked";
  assert.equal(coursePrimaryLessonId(page), null, "a locked Lesson cannot be primary");
  syllabus[1].access = "entitled";
  assert.equal(coursePrimaryLessonId(page), "2");
  for (const lesson of syllabus) lesson.completed = true;
  page.recommendedLessonId = null;
  assert.equal(coursePrimaryLessonId(page), null, "an all-complete course has no primary action");
  page.recommendedLessonId = "missing";
  assert.equal(coursePrimaryLessonId(page), null);
  assert.equal(coursePrimaryLessonId({ syllabus: [], recommendedLessonId: null }), null);
});

test("course detail shows real video duration or the lesson's configured minutes", () => {
  assert.equal(courseLessonDuration({ durationMinutes: 33, videoDurationSeconds: 1941 }), "32:21");
  assert.equal(courseLessonDuration({ durationMinutes: 25 }), "25:00");
  assert.equal(courseLessonDuration({ durationMinutes: 1.5, videoDurationSeconds: null }), "1:30");
  assert.equal(courseLessonDuration({ durationMinutes: 25, videoDurationSeconds: 0 }), "0:00");
  assert.equal(courseLessonDuration(), "—");
});

test("course detail splits total duration into whole hours and minutes", () => {
  assert.deepEqual(courseDurationParts(0), { hours: 0, minutes: 0 });
  assert.deepEqual(courseDurationParts(60), { hours: 1, minutes: 0 });
  assert.deepEqual(courseDurationParts(125), { hours: 2, minutes: 5 });
  assert.deepEqual(courseDurationParts(61.4), { hours: 1, minutes: 1 });
  assert.deepEqual(courseDurationParts(-1), { hours: 0, minutes: 0 });
});

test("category card selects the trusted available six-month desktop category plan", () => {
  const matching: ProductPlan = { id: "science-pc-6", name: "Science", courseId: "*", scope: "category", scopeId: "Science", device: "pc", termMonths: 6, amountMinor: 4900, currency: "usd", available: true };
  const plans: ProductPlan[] = [
    { ...matching, id: "unavailable", available: false },
    { ...matching, id: "year", termMonths: 12 },
    { ...matching, id: "mobile", device: "mobile" },
    { ...matching, id: "different", scopeId: "Chinese Humanities" },
    { ...matching, id: "everything", scope: "everything" },
    matching,
  ];
  assert.equal(courseCategoryPlan(plans, "Science"), matching);
  assert.equal(courseCategoryPlan(plans, "Science")?.amountMinor, 4900);
  assert.equal(courseCategoryPlan(plans, "European Humanities"), undefined);
  assert.equal(courseCategoryPlan([{ ...matching, available: false }], "Science"), undefined);
  assert.equal(courseCategoryPlan([{ ...matching, scopeId: null, category: "Science" }], "Science")?.id, matching.id);
});

test("course detail fixed copy follows Figma with matching locale keys", () => {
  assert.deepEqual(Object.keys(en.courseDetailDesign), Object.keys(zh.courseDetailDesign));
  assert.equal(en.courseDetailDesign.overview, "Overview");
  assert.equal(en.courseDetailDesign.curriculum, "Course Curriculum");
  assert.equal(en.courseDetailDesign.outcomes.length, 6);
  assert.equal(en.courseDetailDesign.features.length, 5);
  assert.equal(en.courseDetailDesign.outcomes[4], "Explore dynamics across disciplines");
  assert.equal(en.courseDetailDesign.outcomes[5], "Build the competencies future physicians and researchers need");
});
