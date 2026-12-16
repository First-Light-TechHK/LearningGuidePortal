/** Return the published translation when present, otherwise the existing default title. */
export function localizedTitle(
  fallbackTitle: string,
  titlesByLanguage: Record<string, string> | undefined,
  locale: string,
): string {
  const translation = titlesByLanguage?.[locale];
  return (typeof translation === "string" && translation.trim()) || (typeof fallbackTitle === "string" ? fallbackTitle : "");
}

/** Use the published title of a course without unpacking its translation fields at each call site. */
export function localizedCourseTitle(
  course: { title: string; titlesByLanguage?: Record<string, string> },
  locale: string,
): string {
  return localizedTitle(course.title, course.titlesByLanguage, locale);
}

type CourseCopy = Pick<import("@/contracts/product").ProductCourse,
  "detailByLanguage" | "defaultContentLanguage" | "description" | "subtitle" | "outcomes">;

/** Fallback is restricted to the same course. An explicitly empty list clears older copy. */
export function localizedCourseCopy(course: CourseCopy | undefined, locale: string, surface: "catalogue" | "detail" = "catalogue") {
  const selected = course?.detailByLanguage?.[locale];
  const fallback = course?.detailByLanguage?.[course.defaultContentLanguage ?? "en-GB"];
  // Legacy detail pages use the subtitle above the full description. Cards use the description.
  const legacySummary = surface === "detail"
    ? course?.subtitle?.trim() || course?.description || ""
    : course?.description ?? course?.subtitle ?? "";
  return {
    summary: selected?.shortDescription ?? fallback?.shortDescription ?? legacySummary,
    outcomes: selected?.outcomes ?? fallback?.outcomes ?? course?.outcomes ?? [],
  };
}
