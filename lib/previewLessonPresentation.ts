import { lessonOrdinal, lessonSlots } from "@/lib/courseSyllabus";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import type { ProductCourse, ProductLesson } from "@/services/productStore";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { localizedTitle } from "@/lib/courseTitles";

export function lessonLearningModes(lesson: Pick<ProductCourse["sections"][number]["lessons"][number], "contents" | "body">): CourseLearningMode[] {
  const active = Array.isArray(lesson.contents) ? lesson.contents.filter(content => content && content.active !== false) : [];
  const modes: CourseLearningMode[] = [];
  if (active.some(content => content.type === "video")) modes.push("video");
  if (active.some(content => content.type === "text" || content.type === "pdf") || (!active.length && typeof lesson.body === "string" && Boolean(lesson.body.trim()))) modes.push("text");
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
  return lessonSlots(course).flatMap((lesson, index) => {
    if (!lesson?.id || typeof lesson.id !== "string") return [];
    const ordinal = lessonOrdinal(lesson, index);
    return [{
      id: lesson.id,
      title: localizedTitle(lesson.title, lesson.titlesByLanguage, locale),
      number: typeof ordinal === "number" ? String(ordinal).padStart(2, "0") : ordinal,
      modes: localizedLessonModes(lesson, lessonEffectiveLanguage(course, lesson, locale), course.defaultContentLanguage),
      href: entitled ? `/${locale}/account/learn/${course.id}?lessonId=${encodeURIComponent(lesson.id)}` : index === 0 && lesson.isPublic === true
        ? `/${locale}/portal/courses/${course.id}/public-lesson?lessonId=${encodeURIComponent(lesson.id)}`
        : null,
    }];
  });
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
