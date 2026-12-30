import type { ProductCourse, ProductCourseDetailCopy, ProductLesson } from "@/contracts/product";

// Project metadata in one pass. Never ship sections or archived lesson bodies
// for a course used only to resolve catalogue identity, visibility or a card.
function projectCard(item: string, shape: "access" | "card" | "description") {
  if (!/^(?:[a-zA-Z_]+\.)?(?:payload|item)$/.test(item)) throw new Error("Invalid course column");
  const source = item === "item"
    ? "json_to_record(CASE WHEN json_typeof(item) = 'object' THEN item ELSE '{}'::json END)"
    : `jsonb_to_record(${item})`;
  return `(SELECT row_to_json(card) FROM (
    SELECT fields.*, '[]'::json AS sections FROM ${source}
      AS fields(id json, slug json, status json, origin json, "adminCourseId" json, "adminConflictedId" json,
        "adminHidden" json, "adminCatalogueUnavailable" json, "categoryUnmapped" json, "categoryId" json,
        category json
        ${shape === "access" ? "" : ', title json, "titlesByLanguage" json, "thumbnailPath" json, cover json'}
        ${shape === "description" ? ', "shortDescription" json, subtitle json, description json' : ""})
  ) card)`;
}

export function courseCard(item = "payload", includeDescription = true) {
  return projectCard(item, includeDescription ? "description" : "card");
}

// Non-history courses still determine shadowed IDs, publication and category grants.
export const courseAccessCard = projectCard("payload", "access");

type CatalogueLesson = Partial<Pick<ProductLesson, "durationMinutes" | "videoDurationSeconds">>;

export type CatalogueCardCourse = Pick<ProductCourse,
  "id" | "slug" | "status" | "origin" | "adminCourseId" | "adminConflictedId" | "adminHidden" |
  "adminCatalogueUnavailable" | "categoryUnmapped" | "categoryId" | "category" | "title" |
  "titlesByLanguage" | "thumbnailPath" | "cover" | "shortDescription" | "subtitle" |
  "description" | "createdAt" | "updatedAt" | "defaultContentLanguage" |
  "catalogueLessonCount" | "catalogueDurationSeconds"
> & {
  detailByLanguage?: Record<string, Pick<ProductCourseDetailCopy, "shortDescription">>;
  sections: { lessons: CatalogueLesson[] }[];
};

const localizedSummaries = `COALESCE((SELECT jsonb_object_agg(language, jsonb_strip_nulls(jsonb_build_object('shortDescription', copy->'shortDescription')))
        FROM jsonb_each(CASE WHEN jsonb_typeof(payload->'detailByLanguage')='object' THEN payload->'detailByLanguage' END)
          AS localized(language, copy)), '{}')`;

// Reuse catalogue summaries without loading the syllabus or translated overviews.
export function coursePickerCard() {
  return `${courseCard()}::jsonb || jsonb_build_object('detailByLanguage', ${localizedSummaries})`;
}

export function catalogueCard() {
  const fields = [
    "id", "slug", "status", "origin", "adminCourseId", "adminConflictedId", "adminHidden",
    "adminCatalogueUnavailable", "categoryUnmapped", "categoryId", "category", "title",
    "titlesByLanguage", "thumbnailPath", "cover", "shortDescription", "subtitle", "description",
    "createdAt", "updatedAt", "defaultContentLanguage", "catalogueLessonCount", "catalogueDurationSeconds",
  ] as const satisfies readonly (keyof CatalogueCardCourse)[];
  const keys = fields.map(field => `'${field}'`).join(", ");
  // Project only values used by catalogue consumers, preserving absent fields,
  // explicit nulls, and lesson order for the existing JS duration calculation.
  return `(SELECT COALESCE(jsonb_object_agg(key, payload->key), '{}'::jsonb)
      FROM unnest(ARRAY[${keys}]) AS fields(key) WHERE payload ? key)
    || jsonb_build_object(
      'detailByLanguage', ${localizedSummaries},
      'sections', COALESCE((SELECT jsonb_agg(jsonb_build_object('lessons', COALESCE((
          SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('durationMinutes', lesson->'durationMinutes',
            'videoDurationSeconds', lesson->'videoDurationSeconds')) ORDER BY lesson_no)
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(section->'lessons')='array' THEN section->'lessons' END)
            WITH ORDINALITY AS lessons(lesson, lesson_no)
        ), '[]'::jsonb)) ORDER BY section_no)
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(payload->'sections')='array' THEN payload->'sections' END)
          WITH ORDINALITY AS sections(section, section_no)
      ), '[]'::jsonb))`;
}
