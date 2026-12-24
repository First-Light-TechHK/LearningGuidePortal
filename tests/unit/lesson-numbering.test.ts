import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, PRIVATE_LP, purchaseCourse, readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";
import type { ProductCourse, ProductLesson } from "../../contracts/product";
import { toProductCourseDetail } from "../../lib/adminCourseAdapter";
import { previewLessonOutline } from "../../lib/previewLessonPresentation";
import { nextLessonHref } from "../../lib/lessonContinuation";
import { courseExploration } from "../../lib/lessonResources";
import { lessonBookmarkContext, resolveBookmarkLp } from "../../services/lessonBookmarkPolicy";
import { buildCoursePage } from "../../lib/coursePage";

test("effectiveLessonNumber and formatLessonNumber fall back to positional numbering", async () => {
  const { effectiveLessonNumber, formatLessonNumber } = await import("../../lib/courseSyllabus");
  assert.equal(effectiveLessonNumber({ lessonNumber: 3 }, 1), 3);
  assert.equal(effectiveLessonNumber({}, 2), 2);
  assert.equal(effectiveLessonNumber(undefined, 2), 2);
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null, undefined]) {
    assert.equal(effectiveLessonNumber({ lessonNumber: invalid } as { lessonNumber?: number }, 2), 2, String(invalid));
  }
  assert.equal(formatLessonNumber({ lessonNumber: 1 }, 0), "01");
  assert.equal(formatLessonNumber({ lessonNumber: 3 }, 1), "03");
  assert.equal(formatLessonNumber({}, 4), "05");
  assert.equal(formatLessonNumber(undefined, 99), "100");
});

test("admin projection lessonNumber is retained only for positive integers", () => {
  const course = toProductCourseDetail({
    id: "course-uuid", slug: "numbered", title: "Numbered", category: "Science",
    sections: [{ id: "section", title: "Section", lessons: [
      { id: "one", title: "One", lessonNumber: 1 },
      { id: "three", title: "Three", lessonNumber: 3 },
      { id: "untitled", lessonNumber: 5 },
      { id: "missing", title: "Missing" },
      { id: "zero", title: "Zero", lessonNumber: 0 },
      { id: "negative", title: "Negative", lessonNumber: -2 },
      { id: "fraction", title: "Fraction", lessonNumber: 1.5 },
      { id: "text", title: "Text", lessonNumber: "3" },
      { id: "null", title: "Null", lessonNumber: null },
    ] }],
  }, "2026-12-24T00:00:00.000Z");
  const lessons = course.sections[0]!.lessons;
  assert.equal(lessons[0]!.lessonNumber, 1);
  assert.equal(lessons[1]!.lessonNumber, 3);
  assert.equal(lessons[2]!.lessonNumber, 5);
  assert.equal(lessons[2]!.title, "Lesson 5");
  assert.equal(lessons[3]!.lessonNumber, undefined);
  assert.equal("lessonNumber" in lessons[3]!, false);
  for (const index of [4, 5, 6, 7, 8]) {
    assert.equal(lessons[index]!.lessonNumber, undefined, lessons[index]!.id);
    assert.equal("lessonNumber" in lessons[index]!, false, lessons[index]!.id);
  }
});

test("preview outline and Next Lesson follow effective lesson numbers", () => {
  const lessons = [
    { id: "lesson-1", title: "First", lessonNumber: 1, isPublic: true, body: "", contents: [] },
    { id: "lesson-3", title: "Third", lessonNumber: 3, isPublic: false, body: "", contents: [] },
  ];
  const course = { id: "numbering-course", sections: [{ id: "section", title: "Section", lessons }] } as unknown as ProductCourse;
  const outline = previewLessonOutline(course, "en-GB", true);
  assert.deepEqual(outline.map(item => item.number), ["01", "03"]);
  assert.equal(outline[1]!.href, "/en-GB/account/learn/numbering-course?lessonId=lesson-3");
  const nextHref = nextLessonHref("en-GB", course.id, lessons, "lesson-1");
  assert.equal(nextHref, "/en-GB/account/learn/numbering-course?lessonId=lesson-3");
  const nextLessonId = new URLSearchParams(nextHref!.split("?")[1]).get("lessonId");
  assert.equal(outline.find(item => item.id === nextLessonId)?.number, "03");
  assert.equal(nextLessonHref("en-GB", course.id, lessons, "lesson-3"), null);
});

test("lessons without lessonNumber keep the existing index + 1 outline", () => {
  const legacy = { id: "legacy-course", sections: [{ lessons: [
    { id: "a", title: "A", isPublic: true, body: "", contents: [] },
    { id: "b", title: "B", isPublic: false, body: "", contents: [] },
  ] }] } as unknown as ProductCourse;
  assert.deepEqual(previewLessonOutline(legacy, "en-GB", true).map(item => item.number), ["01", "02"]);
});

test("course exploration resources use the lesson's effective number", () => {
  const reading = (id: string) => ({ id, kind: "book" as const, title: id, author: "", description: "", lessonNumber: "legacy" });
  const exhibit = (id: string) => ({ node: { id, title: id, type: "image" as const, url: "/image.jpg", triggerTime: 0 }, lessonNumber: "legacy", thumbnail: "" });
  const course = { sections: [{ lessons: [
    { lessonNumber: 3, exploration: { readings: [reading("r3")], exhibits: [exhibit("e3")] } },
    { exploration: { readings: [reading("r2")], exhibits: [exhibit("e2")] } },
  ] }] } as unknown as Parameters<typeof courseExploration>[0];
  const display = courseExploration(course)!;
  assert.deepEqual(display.readings.map(item => [item.id, item.lessonNumber]), [["r3", "03"], ["r2", "02"]]);
  assert.deepEqual(display.exhibits.map(item => [item.node.id, item.lessonNumber]), [["e3", "03"], ["e2", "02"]]);
});

test("bookmark context and LP prefixes use the effective lesson number", () => {
  const video = (id: string) => ({ id, type: "video" as const, title: "Point", mode: "lecture" as const, url: `/api/course-media/numbering/${id}.mp4`, nodes: [] });
  const course = { id: "numbering-course", sections: [{ lessons: [
    { id: "lesson-1", title: "First", lessonNumber: 1, body: "", contents: [video("p1")] },
    { id: "lesson-5", title: "Fifth", lessonNumber: 5, body: "", contents: [video("p5")] },
    { id: "legacy", title: "Legacy", body: "", contents: [video("p6")] },
  ] }] } as unknown as ProductCourse;
  const first = lessonBookmarkContext(course, "lesson-1", "video");
  const fifth = lessonBookmarkContext(course, "lesson-5", "video");
  const legacy = lessonBookmarkContext(course, "legacy", "video");
  assert.deepEqual([first.number, fifth.number, legacy.number], [1, 5, 3]);
  const base = { courseId: course.id, lessonId: "lesson-5", mode: "video" as const, contentId: "p5", contentVersion: fifth.contentVersion, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "lp-number", positionMs: 1000 };
  assert.equal(resolveBookmarkLp(course, base), "5.1");
  assert.equal(resolveBookmarkLp(course, { ...base, lessonId: "legacy", contentId: "p6", contentVersion: legacy.contentVersion }), "3.1");
});

test("course page syllabus carries effective integer lesson numbers", () => {
  const page = buildCoursePage({
    course: {
      title: "Numbered", status: "published",
      sections: [{ lessons: [
        { id: "one", title: "One", isPublic: true, lessonNumber: 1 },
        { id: "three", title: "Three", isPublic: false, lessonNumber: 3 },
      ] }],
    },
    locale: "en-GB", hasLiveEntitlement: true, accessEnded: false, accessState: "active",
    openedLessonIds: [], completedLessonIds: [],
  });
  assert.deepEqual(page.syllabus.map(item => [item.lessonId, item.number]), [["one", 1], ["three", 3]]);
  const legacy = buildCoursePage({
    course: {
      title: "Legacy", status: "published",
      sections: [{ lessons: [
        { id: "a", title: "A", isPublic: true },
        { id: "b", title: "B", isPublic: false },
      ] }],
    },
    hasLiveEntitlement: false, accessEnded: false, accessState: "none",
    openedLessonIds: [], completedLessonIds: [],
  });
  assert.deepEqual(legacy.syllabus.map(item => item.number), [1, 2]);
});

test("Understanding, Course page and My Learning displays derive currentLesson from effective numbers", async () => {
  const { restore } = await isolate("lg-lesson-numbering-");
  try {
    const store = await import("../../services/productStore");
    const { getUnderstandingOverview } = await import("../../services/understandingOverview");
    const { getOverviewDisplay } = await import("../../services/overviewDisplay");
    const { getLearningOverviewDisplay, sampleLearningOverview } = await import("../../services/learningOverviewDisplay");
    const user = await verifiedUser(store, "lesson-numbering@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course = data.courses.find((item: { id: string }) => item.id === COURSE_ID);
    const lessons = course.sections[0].lessons;
    lessons[0].lessonNumber = 1;
    lessons[1].lessonNumber = 3;
    await writeProductData(data);

    const understanding = await getUnderstandingOverview(user.id, COURSE_ID, "en-GB");
    assert.deepEqual(understanding.lessons.map(lesson => lesson.number), ["01", "03"]);

    const coursePage = await store.getCoursePage(COURSE_ID, user.id);
    assert.deepEqual(coursePage.syllabus.map(lesson => lesson.number), [1, 3]);

    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "complete", seconds: 0, clientEventId: "numbering-complete-first" });
    const overview = await getOverviewDisplay(user.id, user.nickname, "en-GB");
    const card = overview.courses.find(item => item.courseId === COURSE_ID)!;
    assert.equal(card.lessonId, PRIVATE_LP);
    assert.equal(card.currentLesson, 3);

    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PRIVATE_LP, event: "open", seconds: 0, clientEventId: "numbering-open-second" });
    const learning = await getLearningOverviewDisplay(user.id);
    const learningCard = learning.learning.find(item => item.courseId === COURSE_ID)!;
    assert.equal(learningCard.currentLessonId, PRIVATE_LP);
    assert.equal(learningCard.currentLesson, 3);

    const sample = sampleLearningOverview([{
      ...course,
      sections: [{ id: "sample-section", title: "Sample", lessons: [
        { id: "only", title: "Only", body: "", durationMinutes: 1, isPublic: true, lessonNumber: 3 } as ProductLesson,
      ] }],
    }]);
    assert.equal(sample.learning[0]!.currentLesson, 3);
    assert.equal(sample.learning[0]!.currentLessonId, "only");
  } finally {
    await restore();
  }
});
