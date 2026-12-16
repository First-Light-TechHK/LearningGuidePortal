import type { ProductCourse, ProductSection } from "@/contracts/product";

export function syllabusMatchesSummary(course: Pick<ProductCourse, "catalogueLessonCount">, sections: ProductSection[]) {
  return course.catalogueLessonCount === undefined || course.catalogueLessonCount === sections.reduce(
    (count, section) => count + (section.archivedAt ? 0 : section.lessons.length), 0,
  );
}

export function hasCurrentSyllabus(course: ProductCourse) {
  return course.origin !== "admin" || Boolean(course.adminDetailSyncedAt && syllabusMatchesSummary(course, course.sections));
}
