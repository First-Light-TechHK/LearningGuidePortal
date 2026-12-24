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

/** Lesson number authored by Admin (0470), falling back to the slot's 1-based ordinal. */
export function lessonOrdinal(lesson: unknown, index: number): number | string {
  const value = lesson && typeof lesson === "object" ? (lesson as { lessonNumber?: unknown }).lessonNumber : undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.trunc(value);
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed) return /^\d+$/.test(trimmed) && Number(trimmed) > 0 ? Number(trimmed) : trimmed;
  }
  return index + 1;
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

export function hasCurrentSyllabus(course: ProductCourse) {
  return (course.origin !== "admin" || Boolean(course.adminDetailSyncedAt))
    && syllabusMatchesSummary(course.origin === "admin" ? course : {}, course.sections);
}
