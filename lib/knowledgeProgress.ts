import { lessonSlots } from "@/lib/courseSyllabus";
import type { ProductCourse } from "@/services/productStore";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import type { KnowledgePosition, KnowledgeProgress } from "@/contracts/knowledge-progress";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";

export function courseKnowledgePoints(course: Pick<ProductCourse, "sections"> & Partial<Pick<ProductCourse, "defaultContentLanguage">>, mode: CourseLearningMode, language?: string) {
  return lessonSlots(course).flatMap(lesson => {
    if (!lesson) return [];
    const localized = lessonForLanguage(lesson, language || course.defaultContentLanguage || "", course.defaultContentLanguage);
    const active = (localized.contents || []).filter(content => content.active !== false);
    const points: KnowledgePosition[] = active.filter(content => mode === "video" ? content.type === "video" : content.type === "text" || content.type === "pdf")
      .map(content => ({ lessonId: lesson.id, contentId: content.id }));
    if (mode === "text" && !active.length && localized.body?.trim()) points.push({ lessonId: lesson.id, contentId: null });
    return points;
  });
}

export function pointPercentage(current: number, total: number) {
  return total ? current === total ? 100 : Math.min(99, Math.round(current / total * 100)) : 0;
}

/** Invert the same rounded outline percentage, including 6/7 = 86%. */
export function knowledgePositionAtProgress(course: Pick<ProductCourse, "sections"> & Partial<Pick<ProductCourse, "defaultContentLanguage">>, mode: CourseLearningMode, progress: number, language?: string): KnowledgePosition | null {
  const points = courseKnowledgePoints(course, mode, language);
  return points.find((_, index) => pointPercentage(index + 1, points.length) >= progress) || points.at(-1) || null;
}

/** Current ordered point / all active points of the same course presentation. */
export function knowledgeProgress(course: Pick<ProductCourse, "sections"> & Partial<Pick<ProductCourse, "defaultContentLanguage">>, mode: CourseLearningMode, position?: KnowledgePosition, language?: string): KnowledgeProgress {
  return knowledgeProgressForPoints(courseKnowledgePoints(course, mode, language), mode, position);
}

export function knowledgeProgressForPoints(points: readonly KnowledgePosition[], mode: CourseLearningMode, position?: KnowledgePosition): KnowledgeProgress {
  const index = position ? points.findIndex(point => point.lessonId === position.lessonId && point.contentId === position.contentId) : -1;
  const current = index + 1;
  return { mode, current, total: points.length, progress: pointPercentage(current, points.length),
    lessonId: index >= 0 ? points[index].lessonId : null, contentId: index >= 0 ? points[index].contentId : null };
}
