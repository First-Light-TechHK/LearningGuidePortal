import type { ProductCourse, ProductLesson, ProductStudyEvent } from "@/contracts/product";
import type { LessonContent } from "@/contracts/lesson-content";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { lessonEditionLanguage } from "@/lib/adminCourseAdapter";
import { lessonSlots } from "@/lib/courseSyllabus";
import { isLocale, localeFrom, type Locale } from "@/lib/i18n/config";

type LessonMaterial = Pick<ProductLesson, "contents" | "body" | "mediaByLanguage">;
type CourseLanguage = Pick<ProductCourse, "defaultContentLanguage">;

function hasLegacyBody(lesson: LessonMaterial | undefined) {
  return typeof lesson?.body === "string" && Boolean(lesson.body.trim());
}

function activeStudyContents(contents: unknown): LessonContent[] {
  return Array.isArray(contents)
    ? contents.filter((content): content is LessonContent => Boolean(content && content.active !== false
      && (content.type === "video" || content.type === "text" || content.type === "pdf")))
    : [];
}

function modeContents(contents: unknown, mode: CourseLearningMode): LessonContent[] {
  return activeStudyContents(contents).filter(content => mode === "video" ? content.type === "video" : content.type === "text" || content.type === "pdf");
}

function orderedLanguages(found: Set<Locale>, defaultLanguage: Locale, preferredOrder: Locale[]): Locale[] {
  const result: Locale[] = [];
  const add = (language: Locale) => {
    if (found.has(language) && !result.includes(language)) result.push(language);
  };
  add(defaultLanguage);
  for (const language of preferredOrder) add(language);
  for (const language of found) add(language);
  return result;
}

/** Effective learning languages with at least one active study material (video/text/PDF).
 * Legacy contents/body belong to the course's default content language. */
export function lessonStudyMaterialLanguages(lesson: LessonMaterial | undefined, defaultLanguage?: string): Locale[] {
  if (!lesson) return [];
  const fallback = localeFrom(defaultLanguage);
  const found = new Set<Locale>();
  const media = lesson.mediaByLanguage && typeof lesson.mediaByLanguage === "object" ? lesson.mediaByLanguage : undefined;
  const mediaOrder: Locale[] = [];
  if (media) {
    for (const [rawLanguage, variant] of Object.entries(media)) {
      if (!isLocale(rawLanguage)) continue;
      mediaOrder.push(rawLanguage);
      if (activeStudyContents(variant?.contents).length) found.add(rawLanguage);
    }
  }
  if (activeStudyContents(lesson.contents).length || hasLegacyBody(lesson)) found.add(fallback);
  return orderedLanguages(found, fallback, mediaOrder);
}

function chooseLanguage(materials: Locale[], site: Locale, defaultLanguage: Locale): Locale {
  if (materials.includes(site)) return site;
  if (materials.includes(defaultLanguage)) return defaultLanguage;
  if (materials.includes("en-GB")) return "en-GB";
  return materials[0] || defaultLanguage;
}

/** The single progress language for a Lesson: use the site language when this
 * Lesson has study material in it, otherwise fall back to the course default,
 * then the first available language (English first). */
export function lessonEffectiveLanguage(course: CourseLanguage, lesson: LessonMaterial | undefined, siteLocale: string): Locale {
  const site = localeFrom(siteLocale);
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  return chooseLanguage(lessonStudyMaterialLanguages(lesson, course.defaultContentLanguage), site, defaultLanguage);
}

function lessonModeMaterialLanguages(lesson: LessonMaterial | undefined, mode: CourseLearningMode, defaultLanguage?: string): Locale[] {
  if (!lesson) return [];
  const fallback = localeFrom(defaultLanguage);
  const found = new Set<Locale>();
  const media = lesson.mediaByLanguage && typeof lesson.mediaByLanguage === "object" ? lesson.mediaByLanguage : undefined;
  const mediaOrder: Locale[] = [];
  if (media) {
    for (const [rawLanguage, variant] of Object.entries(media)) {
      if (!isLocale(rawLanguage)) continue;
      mediaOrder.push(rawLanguage);
      if (modeContents(variant?.contents, mode).length) found.add(rawLanguage);
    }
  }
  if (modeContents(lesson.contents, mode).length || (mode === "text" && hasLegacyBody(lesson))) found.add(fallback);
  return orderedLanguages(found, fallback, mediaOrder);
}

/** Language for a single mode's content (used for Phase 2/3 per-item fallback). */
export function effectiveLanguageForMode(course: CourseLanguage, lesson: LessonMaterial | undefined, mode: CourseLearningMode, siteLocale: string): Locale {
  const site = localeFrom(siteLocale);
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  return chooseLanguage(lessonModeMaterialLanguages(lesson, mode, course.defaultContentLanguage), site, defaultLanguage);
}

/** New events carry their effective language explicitly. Legacy events are
 * interpreted by the edition they could have belonged to when written, but an
 * empty language variant is not a real edition: fall back to the Lesson's
 * material-based language instead of stranding the event. */
export function eventEffectiveLanguage(course: CourseLanguage, lesson: LessonMaterial | undefined, event: Pick<ProductStudyEvent, "contentLanguage" | "effectiveContentLanguage">): Locale {
  if (event.effectiveContentLanguage && isLocale(event.effectiveContentLanguage)) return event.effectiveContentLanguage;
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  const edition = lessonEditionLanguage(lesson as ProductLesson | undefined, course.defaultContentLanguage, event.contentLanguage ?? defaultLanguage);
  const materials = lessonStudyMaterialLanguages(lesson, course.defaultContentLanguage);
  if (!materials.length || materials.includes(edition)) return edition;
  return chooseLanguage(materials, defaultLanguage, defaultLanguage);
}

export function eventMatchesEffectiveLanguage(course: CourseLanguage, lesson: LessonMaterial | undefined,
  event: Pick<ProductStudyEvent, "contentLanguage" | "effectiveContentLanguage">, siteLocale: string) {
  return eventEffectiveLanguage(course, lesson, event) === lessonEffectiveLanguage(course, lesson, siteLocale);
}

/** Completion is bucketed per Lesson's effective language for the current site. */
export function completedLessonIdsForEffectiveLanguage(course: Pick<ProductCourse, "sections" | "defaultContentLanguage">,
  events: readonly ProductStudyEvent[], siteLocale?: string): string[] {
  const lessons = new Map(lessonSlots(course).filter((lesson): lesson is ProductLesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  const completed: string[] = [];
  for (const event of events) {
    if (event.event !== "complete" || completed.includes(event.lessonId)) continue;
    const lesson = lessons.get(event.lessonId);
    if (!lesson) continue;
    if (eventEffectiveLanguage(course, lesson, event) === lessonEffectiveLanguage(course, lesson, siteLocale ?? course.defaultContentLanguage ?? "en-GB")) {
      completed.push(event.lessonId);
    }
  }
  return completed;
}

/** The course's primary progress track for legacy single-language fields and Course-level preferences.
 * Use the site language when any Lesson has active study material in it, otherwise the default
 * content language, then the first available language (English first). */
export function courseTrackLanguage(course: Pick<ProductCourse, "sections" | "defaultContentLanguage">, siteLocale?: string): Locale {
  const site = localeFrom(siteLocale ?? course.defaultContentLanguage ?? "en-GB");
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  const found = new Set<Locale>();
  const order: Locale[] = [];
  for (const lesson of lessonSlots(course)) {
    if (!lesson) continue;
    for (const language of lessonStudyMaterialLanguages(lesson, course.defaultContentLanguage)) {
      if (!found.has(language)) order.push(language);
      found.add(language);
    }
  }
  return chooseLanguage(orderedLanguages(found, defaultLanguage, order), site, defaultLanguage);
}

/** Events belonging to the current site's effective track for each Lesson. */
export function eventsForEffectiveLanguage(course: Pick<ProductCourse, "sections" | "defaultContentLanguage">,
  events: readonly ProductStudyEvent[], siteLocale?: string): ProductStudyEvent[] {
  const lessons = new Map(lessonSlots(course).filter((lesson): lesson is ProductLesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  const site = siteLocale ?? course.defaultContentLanguage ?? "en-GB";
  return events.filter(event => {
    const lesson = lessons.get(event.lessonId);
    return Boolean(lesson && eventEffectiveLanguage(course, lesson, event) === lessonEffectiveLanguage(course, lesson, site));
  });
}
