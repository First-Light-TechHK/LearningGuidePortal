import type { ProductCourse, ProductStudyEvent, ProductStudyRecord } from "@/contracts/product";
import { courseKnowledgePoints } from "./knowledgeProgress";
import { lessonSlots } from "./courseSyllabus";
import { eventEffectiveLanguage } from "./effectiveLanguage";
import { localeFrom } from "./i18n/config";

export function courseStudyDurationSeconds(course: ProductCourse) {
  return course.sections.flatMap(section => section.lessons).reduce((sum, lesson) => sum + Math.max(
    lesson.durationMinutes * 60,
    ...Object.values(lesson.mediaByLanguage || {}).map(variant => variant.durationSeconds ?? 0),
  ), 0);
}

/** Preview history never becomes entitled progress. Legacy rows are projected without deleting events. */
export function entitledStudyHistory(course: ProductCourse, record: ProductStudyRecord | undefined, events: ProductStudyEvent[],
  evidence: { hasAccessHistory: boolean; firstAccessAt: number | null }) {
  const accepted = events.filter(event => event.accessContext === "entitled" || event.accessContext !== "preview"
    && evidence.hasAccessHistory && (evidence.firstAccessAt === null || Date.parse(event.createdAt) >= evidence.firstAccessAt));
  if (record && accepted.length === events.length && (record.accessContext === "entitled"
    || evidence.hasAccessHistory && (evidence.firstAccessAt === null || Date.parse(record.startedAt) >= evidence.firstAccessAt))) {
    const projected = { ...record, progress: 0, completedAt: null };
    delete projected.highestProgress;
    return { record: projected, events: accepted };
  }
  if (!accepted.length) return { record: undefined, events: accepted };
  const ordered = accepted.map((event, index) => ({ event, index })).sort((a, b) => Date.parse(a.event.createdAt) - Date.parse(b.event.createdAt) || a.index - b.index).map(item => item.event);
  const rebuilt: ProductStudyRecord = { id: record?.id || `study_recovered_${ordered[0].id}`, userId: ordered[0].userId, courseId: course.id,
    accessContext: "entitled", startedAt: ordered[0].createdAt, updatedAt: ordered[0].createdAt, currentLessonId: null,
    totalSeconds: 0, progress: 0, completedAt: null, lessonBookmarks: record?.lessonBookmarks, lessonBookmarksByLanguage: record?.lessonBookmarksByLanguage,
    ...(record?.selectedMode ? { selectedMode: record.selectedMode } : {}),
    ...(record?.selectedModeByLanguage ? { selectedModeByLanguage: record.selectedModeByLanguage } : {}) };
  const lessons = lessonSlots(course).filter(lesson => lesson !== null), opened = new Set<string>();
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  for (const event of ordered) {
    const lesson = lessons.find(item => item.id === event.lessonId);
    if (!lesson) continue;
    opened.add(event.lessonId); rebuilt.updatedAt = event.createdAt;
    rebuilt.totalSeconds += Math.max(0, event.seconds);
    let contentId = event.contentId || null;
    const effectiveLanguage = eventEffectiveLanguage(course, lesson, event);
    const mirrorLegacy = effectiveLanguage === defaultLanguage;
    if (mirrorLegacy) rebuilt.currentLessonId = event.lessonId;
    if (event.learningMode) {
      if (event.completeLesson) contentId = courseKnowledgePoints(course, event.learningMode, effectiveLanguage).filter(point => point.lessonId === event.lessonId).at(-1)?.contentId || null;
      if (mirrorLegacy) {
        rebuilt.currentMode = event.learningMode;
        rebuilt.knowledgePositions = { ...rebuilt.knowledgePositions, [event.learningMode]: { lessonId: event.lessonId, contentId } };
      }
      rebuilt.knowledgePositionsByLanguage = {
        ...rebuilt.knowledgePositionsByLanguage,
        [effectiveLanguage]: { ...rebuilt.knowledgePositionsByLanguage?.[effectiveLanguage], [event.learningMode]: { lessonId: event.lessonId, contentId } },
      };
    }
    rebuilt.lastViewedByLanguage = {
      ...rebuilt.lastViewedByLanguage,
      [effectiveLanguage]: { lessonId: event.lessonId, contentId, at: event.createdAt },
    };
  }
  rebuilt.totalSeconds = Math.min(rebuilt.totalSeconds, courseStudyDurationSeconds(course));
  return { record: rebuilt, events: accepted };
}
