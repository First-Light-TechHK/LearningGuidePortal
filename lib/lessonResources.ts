import { lessonOrdinal, lessonSlots } from "@/lib/courseSyllabus";
import type { LessonResources, AssessmentAvailability } from "@/contracts/lesson-resources";
import type { ExplorationDisplay, ExplorationExhibit, ExplorationReading } from "@/contracts/exploration";
import { getKnowledgeTestSamples } from "./knowledgeTestSamples";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validReading(item: unknown): item is ExplorationReading {
  return isObject(item) && typeof item.id === "string" && Boolean(item.id)
    && typeof item.title === "string" && (item.kind === "article" || item.kind === "book");
}

function validExhibit(item: unknown): item is ExplorationExhibit {
  return isObject(item) && isObject(item.node) && item.node.active !== false
    && typeof item.node.id === "string" && Boolean(item.node.id)
    && typeof item.node.title === "string";
}

function lessonNumberLabel(lesson: unknown, index: number) {
  const ordinal = lessonOrdinal(lesson, index);
  return typeof ordinal === "number" ? String(ordinal).padStart(2, "0") : ordinal;
}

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
  lessonNumber?: number | string;
  mediaByLanguage?: Record<string, {exploration?: ExplorationDisplay}>
})[]}[]}, locale?: string): ExplorationDisplay | undefined {
  const lessons = lessonSlots(course);
  const display: ExplorationDisplay = {readings: [], exhibits: []};
  lessons.forEach((lesson, index) => {
    if (!lesson) return;
    const media = lesson.mediaByLanguage;
    const authored = (language?: string) => Boolean(language && media && Object.prototype.hasOwnProperty.call(media, language));
    const selected = authored(locale) ? locale : authored(course.defaultContentLanguage) ? course.defaultContentLanguage : undefined;
    // Readings are always the en-GB collection when a localized variant is
    // selected. Only an old projection without a selected variant may use the
    // legacy single-language exploration field.
    const enGBReadings = media && Object.prototype.hasOwnProperty.call(media, "en-GB")
      ? media["en-GB"]?.exploration?.readings : undefined;
    const legacy = selected ? undefined : lesson.exploration;
    const readings: readonly unknown[] | undefined = enGBReadings !== undefined
      ? enGBReadings : selected ? undefined : legacy?.readings;
    let exhibits: readonly unknown[] | undefined;
    if (media) {
      const languages = Array.from(new Set([locale, course.defaultContentLanguage, "en-GB"]
        .filter((language): language is string => Boolean(language))));
      for (const language of languages) {
        const candidate = media[language]?.exploration?.exhibits;
        if (Array.isArray(candidate) && candidate.some(validExhibit)) {
          exhibits = candidate;
          break;
        }
      }
    }
    if (!exhibits && !selected) exhibits = legacy?.exhibits;
    const lessonNumber = lessonNumberLabel(lesson, index);
    if (Array.isArray(readings)) for (const item of readings) {
      if (!validReading(item)) continue;
      display.readings.push({ ...item, lessonNumber,
        author: typeof item.author === "string" ? item.author : "",
        description: typeof item.description === "string" ? item.description : "" });
    }
    if (Array.isArray(exhibits)) for (const item of exhibits) {
      if (!validExhibit(item)) continue;
      display.exhibits.push({ ...item, lessonNumber, thumbnail: typeof item.thumbnail === "string" ? item.thumbnail : "" });
    }
  });
  return display;
}
