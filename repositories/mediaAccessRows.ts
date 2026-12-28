import type { ProductCourse, ProductEntitlement } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type MediaAccessRows = { course: ProductCourse | null; grants: ProductEntitlement[]; directVideo: boolean };
type Collection = "courses" | "entitlements";

// The aggregate overlays these rows by ID before applying any owner or
// course filter. Keep that order so a reassignment never exposes old grants.
function merged(name: Collection) {
  return `SELECT COALESCE(overlay.payload, base.item::jsonb) AS item
    FROM ${name}_base base FULL JOIN (
      SELECT id, payload FROM orm_rows WHERE table_name='${name}'
    ) overlay ON overlay.id=base.item->>'id'`;
}

function uniqueIds(name: Collection) {
  return `NOT EXISTS (SELECT 1 FROM ${name}_base GROUP BY item->>'id'
    HAVING count(*)>1 OR bool_or(json_typeof(item->'id') IS DISTINCT FROM 'string'))`;
}

const items = (value: string) => `jsonb_array_elements(CASE WHEN jsonb_typeof(${value})='array' THEN ${value} END)`;
const mediaProjection = (grantSource: string) => `
  SELECT CASE WHEN media.item IS NULL THEN NULL
    WHEN $6::boolean AND ($5::boolean OR $2::text IS NULL OR video.found) THEN (
      SELECT row_to_json(card)::jsonb FROM (
        SELECT meta.*, '[]'::json AS sections, '' AS description
        FROM jsonb_to_record(media.item) AS meta(id json, slug json, title json,
          origin json, status json, "adminCourseId" json, "adminPublishedVersionId" json, "adminHidden" json,
          "adminCatalogueUnavailable" json, "categoryUnmapped" json, category json, "learningLanguages" json,
          "createdAt" json, "updatedAt" json)
      ) card)
    ELSE media.item END AS course,
    CASE WHEN $2::text IS NOT NULL AND media.item IS NOT NULL THEN ARRAY(
      SELECT item FROM (${grantSource}) grants
      WHERE item->'userId'=to_jsonb($2::text) AND item->>'state'='active'
    ) ELSE '{}'::jsonb[] END AS grants,
    COALESCE(video.found,false) AS "directVideo"`;

const directVideo = `
  LEFT JOIN LATERAL (
    SELECT true AS found
    FROM ${items("media.item->'sections'")} section
    CROSS JOIN ${items("section->'lessons'")} lesson
    CROSS JOIN ${items("lesson->'contents'")} content
    WHERE cardinality($4::text[])>0
      AND content->>'type'='video' AND (NOT content ? 'active' OR content->'active'='true'::jsonb)
      AND jsonb_typeof(content->'id')='string' AND content->>'id' COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
      AND content->>'url'=ANY($4::text[])
    LIMIT 1
  ) video ON true`;

const coveredSql = (fromAdmin: boolean, withGrants: boolean) => `
  ${mediaProjection("SELECT payload AS item FROM orm_rows WHERE table_name='entitlements' AND payload->>'userId'=$2")}
  FROM product_row_state
  LEFT JOIN LATERAL (
    SELECT payload AS item FROM orm_rows WHERE table_name='courses'
      AND ${fromAdmin
        ? "payload->>'origin'='admin' AND payload->>'adminCourseId'=$3 AND payload->'adminCourseId'=to_jsonb($3::text) AND payload->>'status'='published'"
        : "id=$3 AND payload->'id'=to_jsonb($3::text) AND payload->>'origin' IS DISTINCT FROM 'admin'"}
    LIMIT 2
  ) media ON true
  ${directVideo}
  WHERE ${rowCoverage(withGrants ? ["courses", "entitlements"] : ["courses"])}`;

const legacySql = `
  WITH document AS MATERIALIZED (
    SELECT doc.courses, doc.entitlements
    FROM app_files f
    CROSS JOIN LATERAL json_to_record(CASE WHEN f.storage='db' THEN f.content::json END)
      AS doc(version json, users json, sessions json, courses json, plans json, entitlements json)
    WHERE f.path='learning_guide/product.json' AND f.storage='db'
      AND doc.version::jsonb='1'::jsonb
      AND json_typeof(doc.users)='array' AND json_typeof(doc.sessions)='array'
      AND json_typeof(doc.courses)='array' AND json_typeof(doc.plans)='array'
      AND ($2::text IS NULL OR json_typeof(doc.entitlements)='array')
      AND NOT EXISTS (SELECT id FROM unnest($1::text[]) needed(id) EXCEPT SELECT id FROM data_migrations)
      AND NOT EXISTS (SELECT 1 FROM orm_rows
        WHERE table_name IN ('doc:courses','doc:dataMigrations','doc:catalogueMigrations')
          OR ($2::text IS NOT NULL AND table_name='doc:entitlements')
          OR (table_name='courses' OR ($2::text IS NOT NULL AND table_name='entitlements'))
             AND (jsonb_typeof(payload)<>'object' OR payload->'id' IS DISTINCT FROM to_jsonb(id)))
  ), courses_base AS MATERIALIZED (
    SELECT item FROM document CROSS JOIN LATERAL json_array_elements(courses) AS entry(item)
  ), entitlements_base AS MATERIALIZED (
    SELECT item FROM document CROSS JOIN LATERAL json_array_elements(
      CASE WHEN $2::text IS NOT NULL THEN entitlements END) AS entry(item)
  ), media AS MATERIALIZED (
    SELECT item FROM (${merged("courses")}) courses
    WHERE CASE WHEN $6::boolean THEN
      item->>'origin'='admin' AND item->'adminCourseId'=to_jsonb($3::text) AND item->>'status'='published'
      ELSE item->>'origin' IS DISTINCT FROM 'admin' AND item->'id'=to_jsonb($3::text)
    END
  )
  ${mediaProjection(merged("entitlements"))}
  FROM document LEFT JOIN media ON true
  ${directVideo}
  WHERE ${uniqueIds("courses")} AND ${uniqueIds("entitlements")}`;

function validKey(value: string) {
  return value.length > 0 && !value.includes("\0") && value.isWellFormed();
}

async function readMediaRows(
  courseId: string, userId: string | undefined, cover: boolean, videoUrls: string[], fromAdmin: boolean,
): Promise<MediaAccessRows | undefined> {
  if (!persistenceEnabled() || !validKey(courseId) || (userId !== undefined && !validKey(userId))) return undefined;
  const params = [requiredMigrations, userId ?? null, courseId, videoUrls, cover, fromAdmin];
  let rows: MediaAccessRows[] = [];
  try {
    ({ rows } = await query<MediaAccessRows>(coveredSql(fromAdmin, userId !== undefined), params));
  } catch (error) {
    // Older deployments can predate the coverage table. All other SQL failures
    // must propagate rather than retrying authorization against the snapshot.
    if (!(error instanceof Error && "code" in error && error.code === "42P01"
      && error.message.includes('"product_row_state"'))) throw error;
  }
  // A covered miss has a row with a null course. Only missing coverage may
  // consult the legacy document, never a row-authoritative denial.
  if (!rows.length) ({ rows } = await query<MediaAccessRows>(legacySql, params));
  const [row] = rows;
  // Hidden and interrupted catalogue reads need the aggregate policy and its
  // enrolment evidence. Preserve those paths and ambiguous legacy mirrors.
  if (rows.length !== 1 || row.course?.adminHidden || row.course?.adminCatalogueUnavailable) return undefined;
  return row;
}

/** Read the public mirror and current viewer's grants in the same SQL snapshot. */
export function readAdminMediaRows(adminId: string, userId: string | undefined, cover: boolean, videoUrls: string[]) {
  return readMediaRows(adminId, userId, cover, videoUrls, true);
}

/** Keep local references and grants together without loading study history. */
export async function readLocalMediaRows(courseId: string, userId?: string) {
  const view = await readMediaRows(courseId, userId, false, [], false);
  // The legacy aggregate can assign a default category to old base rows.
  return view?.course && !view.course.category ? undefined : view;
}
