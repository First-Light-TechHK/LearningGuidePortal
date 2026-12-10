/** Return the published translation when present, otherwise the existing default title. */
export function localizedTitle(
  fallbackTitle: string,
  titlesByLanguage: Record<string, string> | undefined,
  locale: string,
): string {
  return titlesByLanguage?.[locale]?.trim() || fallbackTitle;
}

/** Use the published title of a course without unpacking its translation fields at each call site. */
export function localizedCourseTitle(
  course: { title: string; titlesByLanguage?: Record<string, string> },
  locale: string,
): string {
  return localizedTitle(course.title, course.titlesByLanguage, locale);
}
