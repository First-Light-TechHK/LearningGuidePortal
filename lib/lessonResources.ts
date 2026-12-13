import type { LessonResources, AssessmentAvailability } from "@/contracts/lesson-resources";
import type { ExplorationDisplay } from "@/contracts/exploration";
import { getKnowledgeTestSamples } from "./knowledgeTestSamples";

export function lessonAssessmentAvailability(lesson: Pick<LessonResources, "assessments">): AssessmentAvailability {
  return lesson.assessments ? { knowledge: lesson.assessments.knowledge.length, application: Boolean(lesson.assessments.application) }
    : { knowledge: getKnowledgeTestSamples("en-GB").length, application: true };
}

/** Only call after server Course access checks; no authored resources are sent to previews. */
export function courseExploration(course: {defaultContentLanguage?: string; sections: {lessons: (LessonResources & {
  mediaByLanguage?: Record<string, {exploration?: ExplorationDisplay}>
})[]}[]}, locale?: string): ExplorationDisplay | undefined {
  const lessons = course.sections.flatMap(section => section.lessons);
  const display: ExplorationDisplay = {readings: [], exhibits: []};
  lessons.forEach((lesson, index) => {
    const media = lesson.mediaByLanguage;
    const variant = media?.[locale || ""] ?? media?.[course.defaultContentLanguage || ""];
    const resources = variant?.exploration ?? lesson.exploration;
    if (!resources) return;
    const lessonNumber = String(index + 1).padStart(2, "0");
    display.readings.push(...resources.readings.map(item => ({...item, lessonNumber})));
    display.exhibits.push(...resources.exhibits.map(item => ({...item, lessonNumber})));
  });
  return display;
}
