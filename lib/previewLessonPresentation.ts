import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import type { ProductCourse, ProductLesson } from "@/services/productStore";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { localizedTitle } from "@/lib/courseTitles";

export function lessonLearningModes(lesson: Pick<ProductCourse["sections"][number]["lessons"][number], "contents" | "body">): CourseLearningMode[] {
  const active = (lesson.contents || []).filter(content => content.active !== false);
  const modes: CourseLearningMode[] = [];
  if (active.some(content => content.type === "video")) modes.push("video");
  if (active.some(content => content.type === "text" || content.type === "pdf") || (!active.length && Boolean(lesson.body?.trim()))) modes.push("text");
  return modes;
}

export function localizedLessonModes(lesson: ProductLesson, language?: string, defaultLanguage?: string) {
  return lessonLearningModes(lessonForLanguage(lesson, language || defaultLanguage || "", defaultLanguage));
}

export function availableLessonMode(modes: CourseLearningMode[] | undefined, preferred: CourseLearningMode) {
  return modes?.length && !modes.includes(preferred) ? modes[0] : preferred;
}

// Only public outline metadata crosses into the preview client component.
export function previewLessonOutline(course: ProductCourse, locale: string, entitled: boolean) {
  const previewLessonId = course.sections.flatMap(section => section.lessons)[0]?.isPublic
    ? course.sections.flatMap(section => section.lessons)[0]?.id : null;
  return course.sections.flatMap(section => section.lessons).map((lesson, index) => ({
    id: lesson.id,
    title: localizedTitle(lesson.title, lesson.titlesByLanguage, locale),
    number: String(index + 1).padStart(2, "0"),
    modes: localizedLessonModes(lesson, locale, course.defaultContentLanguage),
    href: entitled ? `/${locale}/account/learn/${course.id}?lessonId=${encodeURIComponent(lesson.id)}` : lesson.id === previewLessonId
      ? `/${locale}/portal/courses/${course.id}/public-lesson?lessonId=${encodeURIComponent(lesson.id)}`
      : null,
  }));
}

/** Keep every lesson in the menu; choose a mode supported by the destination. */
export function lessonOutlineDestination(item: { href: string | null; modes?: CourseLearningMode[] }, preferredMode: CourseLearningMode) {
  if (!item.href || item.modes?.length === 0) return null;
  const mode = availableLessonMode(item.modes, preferredMode);
  const url = new URL(item.href, "https://learning-guide.invalid");
  url.searchParams.set("viewMode", mode);
  url.searchParams.set("modeSwitch", "1");
  url.searchParams.delete("contentId");
  return { href: url.pathname + url.search + url.hash, mode };
}
