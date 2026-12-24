import { formatLessonNumber, lessonSlots } from "@/lib/courseSyllabus";
import type { LessonResources, AssessmentAvailability } from "@/contracts/lesson-resources";
import type { ExplorationDisplay } from "@/contracts/exploration";
import { getKnowledgeTestSamples } from "./knowledgeTestSamples";

export function lessonAssessmentAvailability(lesson: Pick<LessonResources, "assessments">): AssessmentAvailability {
  const definition = lesson.assessments;
  if (definition === undefined) return { knowledge: getKnowledgeTestSamples("en-GB").length, application: true };
  return {
    knowledge: Array.isArray(definition?.knowledge) ? definition.knowledge.length : 0,
    application: Boolean(definition?.application),
  };
}

/** Only call after server Course access checks; no authored resources are sent to previews. */
export function courseExploration(course: {defaultContentLanguage?: string; sections: {lessons: (LessonResources & {
  lessonNumber?: number;
  mediaByLanguage?: Record<string, {exploration?: ExplorationDisplay}>
})[]}[]}, locale?: string): ExplorationDisplay | undefined {
  const lessons = lessonSlots(course);
  const display: ExplorationDisplay = {readings: [], exhibits: []};
  lessons.forEach((lesson, index) => {
    if (!lesson) return;
    const media = lesson.mediaByLanguage;
    const authored = (language?: string) => Boolean(language && media && Object.prototype.hasOwnProperty.call(media, language));
    const selected = authored(locale) ? locale : authored(course.defaultContentLanguage) ? course.defaultContentLanguage : undefined;
    const resources = selected ? media?.[selected]?.exploration : lesson.exploration;
    if (!resources) return;
    const lessonNumber = formatLessonNumber(lesson, index);
    // Older localized releases can contain just one collection. Never borrow
    // entries from a different translation to fill the missing collection.
    if (Array.isArray(resources.readings)) for (const item of resources.readings) {
      if (!item || typeof item.id !== "string" || !item.id || typeof item.title !== "string"
        || !["article", "book"].includes(item.kind)) continue;
      display.readings.push({ ...item, lessonNumber,
        author: typeof item.author === "string" ? item.author : "",
        description: typeof item.description === "string" ? item.description : "" });
    }
    if (Array.isArray(resources.exhibits)) for (const item of resources.exhibits) {
      if (!item?.node || item.node.active === false || typeof item.node.id !== "string" || !item.node.id
        || typeof item.node.title !== "string") continue;
      display.exhibits.push({ ...item, lessonNumber, thumbnail: typeof item.thumbnail === "string" ? item.thumbnail : "" });
    }
  });
  return display;
}
