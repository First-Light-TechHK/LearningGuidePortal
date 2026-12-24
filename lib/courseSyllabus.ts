import type { ProductCourse, ProductSection } from "@/contracts/product";

function isRecord(item: unknown) {
  return item !== null && typeof item === "object" && !Array.isArray(item);
}

/** Display and progress readers can skip a damaged slot but must keep its
 * ordinal. In particular, a missing first lesson never promotes lesson two. */
export function lessonSlots<T>(course: { sections: { lessons: T[] }[] }): (T | null)[] {
  const slots: (T | null)[] = [];
  if (!Array.isArray(course.sections)) return slots;
  for (const section of course.sections) {
    if (!Array.isArray(section?.lessons)) {
      slots.push(null);
      continue;
    }
    for (const lesson of section.lessons) slots.push(isRecord(lesson) ? lesson : null);
  }
  return slots;
}

/** Access checks require complete structure even for projections that predate counts. */
export function syllabusMatchesSummary(course: Pick<ProductCourse, "catalogueLessonCount">, sections: ProductSection[]) {
  if (!Array.isArray(sections)) return false;
  let count = 0;
  for (const section of sections) {
    if (!Array.isArray(section?.lessons)) return false;
    for (const lesson of section.lessons) {
      if (!isRecord(lesson) || typeof lesson.id !== "string" || !lesson.id.trim()) return false;
    }
    if (!section.archivedAt) count += section.lessons.length;
  }
  return course.catalogueLessonCount === undefined || course.catalogueLessonCount === count;
}

/** Positive integer Lesson Number from Admin, or the existing positional fallback. */
export function effectiveLessonNumber(lesson: { lessonNumber?: number } | null | undefined, fallback: number): number {
  const number = lesson?.lessonNumber;
  return typeof number === "number" && Number.isSafeInteger(number) && number >= 1 ? number : fallback;
}

/** Two-digit Lesson Number string (e.g. "01", "03"); 100 stays "100". */
export function formatLessonNumber(lesson: { lessonNumber?: number } | null | undefined, index: number): string {
  return String(effectiveLessonNumber(lesson, index + 1)).padStart(2, "0");
}

export function hasCurrentSyllabus(course: ProductCourse) {
  return (course.origin !== "admin" || Boolean(course.adminDetailSyncedAt))
    && syllabusMatchesSummary(course.origin === "admin" ? course : {}, course.sections);
}
