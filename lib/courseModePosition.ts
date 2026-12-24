import type { CourseLearningMode, CourseModePosition } from "@/contracts/course-learning-mode";
import type { ProductCourse, ProductStudyEvent, ProductStudyRecord } from "@/services/productStore";
import { courseKnowledgePoints } from "@/lib/knowledgeProgress";
import { lessonSlots } from "@/lib/courseSyllabus";
import { eventEffectiveLanguage, lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { localeFrom } from "@/lib/i18n/config";

function allowsLegacyCursor(course: Pick<ProductCourse, "sections"> & Partial<Pick<ProductCourse, "defaultContentLanguage">>, language?: string) {
  if (!language) return true;
  const site = localeFrom(language);
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  if (site === defaultLanguage) return true;
  return !lessonSlots(course).some(lesson => lesson !== null && lessonEffectiveLanguage(course, lesson, site) !== defaultLanguage);
}

/** Resume the mode's latest owned cursor, including deliberate backward review.
 * Explicit language buckets win; the legacy aggregate cursor is only used on
 * the default or single-track path. */
export function courseModePosition({ course, mode, userId, record, events, fallbackLessonId, accessiblePoints, language }: {
  course: Pick<ProductCourse, "id" | "sections"> & Partial<Pick<ProductCourse, "defaultContentLanguage">>;
  mode: CourseLearningMode;
  userId: string;
  record?: ProductStudyRecord;
  events: ProductStudyEvent[];
  fallbackLessonId: string;
  accessiblePoints: CourseModePosition[];
  language?: string;
}): CourseModePosition | null {
  const allPoints = courseKnowledgePoints(course, mode, language);
  const points = allPoints.filter(point => accessiblePoints.some(allowed => allowed.lessonId === point.lessonId && allowed.contentId === point.contentId));
  if (!points.length) return null;
  const available = (position?: CourseModePosition | null) => position
    ? points.find(point => point.lessonId === position.lessonId && point.contentId === position.contentId)
    : undefined;
  if (record?.userId === userId && record.courseId === course.id) {
    const languageKey = language ? localeFrom(language) : undefined;
    if (languageKey) {
      const explicit = available(record.knowledgePositionsByLanguage?.[languageKey]?.[mode]);
      if (explicit) return explicit;
    } else {
      const buckets = Object.entries(record.knowledgePositionsByLanguage || {}).filter(([, positions]) => Boolean(positions));
      if (buckets.length === 1) {
        const explicit = available(buckets[0][1]?.[mode]);
        if (explicit) return explicit;
      }
    }
    if (allowsLegacyCursor(course, language)) {
      const cursor = available(record.knowledgePositions?.[mode]);
      if (cursor) return cursor;
    }
  }
  // Legacy records can recover from server-timed events. Equal timestamps use
  // their append order, matching the atomic Study cursor update.
  const lessons = new Map(lessonSlots(course).filter(lesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  let latest: CourseModePosition | undefined;
  let latestAt = Number.NEGATIVE_INFINITY;
  for (const event of events) {
    if (event.userId !== userId || event.courseId !== course.id || event.learningMode !== mode) continue;
    if (language) {
      const lesson = lessons.get(event.lessonId);
      if (!lesson) continue;
      if (eventEffectiveLanguage(course, lesson, event) !== lessonEffectiveLanguage(course, lesson, language)) continue;
    }
    const position = available({ lessonId: event.lessonId, contentId: event.contentId || null });
    if (!position) continue;
    const timestamp = Date.parse(event.createdAt);
    const at = Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
    if (!latest || at >= latestAt) { latest = position; latestAt = at; }
  }
  return latest || points.find(point => point.lessonId === fallbackLessonId) || points[0];
}
