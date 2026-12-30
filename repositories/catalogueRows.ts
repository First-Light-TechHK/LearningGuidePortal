import type { PoolClient } from "pg";
import type { ProductCourse, ProductData } from "@/contracts/product";
import type { PortalCategory } from "@/lib/portalContent";
import { persistenceEnabled } from "@/services/persistence/config";
import { defaultData } from "@/services/productDefaults";
import { query } from "@/services/persistence/db";
import { catalogueCard, courseCard, coursePickerCard, type CatalogueCardCourse } from "./courseCard";
import { exclusiveProductTransaction, productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type Catalogue = Pick<ProductData, "courses" | "adminCatalogueSnapshot">;
type Picker = Pick<ProductData, "courses" | "entitlements">;
const coverage = rowCoverage(["courses", "adminCatalogueSnapshot"]);
const courseRows = (cards: boolean, picker = false) => `to_json(ARRAY(SELECT ${!cards ? "payload" : picker ? coursePickerCard() : courseCard()}
  FROM orm_rows WHERE table_name='courses' ORDER BY study_position NULLS LAST, id COLLATE "C")) AS courses`;

export async function readCatalogueRows(cards: boolean, userId?: string) {
  if (!persistenceEnabled() || userId !== undefined && !validRowKey(userId)) return undefined;
  const withGrants = userId !== undefined;
  const cardStatement = withGrants ? "lg_catalogue_granted_cards_v1" : "lg_catalogue_cards_v1";
  const { rows } = await query<Picker>(`SELECT ${courseRows(cards, withGrants)},
    ${withGrants ? "ARRAY(SELECT payload FROM orm_rows WHERE table_name='entitlements' AND payload->>'userId'=$2 ORDER BY study_position NULLS LAST, id COLLATE \"C\")" : "ARRAY[]::jsonb[]"} AS entitlements
    FROM product_row_state WHERE ${rowCoverage(withGrants ? ["courses", "entitlements"] : ["courses"])}`,
    withGrants ? [requiredMigrations, userId] : [requiredMigrations],
    cards ? cardStatement : undefined);
  return rows[0];
}

/** All course identities, including tombstones, in the same order as the full view. */
export async function readCatalogueCardRows() {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<{ courses: CatalogueCardCourse[] }>(`SELECT
    to_json(ARRAY(SELECT ${catalogueCard()} FROM orm_rows WHERE table_name='courses'
      ORDER BY study_position NULLS LAST, id COLLATE "C")) AS courses
    FROM product_row_state WHERE ${rowCoverage(["courses"])}`, [requiredMigrations]);
  return rows[0];
}

/** Category labels are the only PortalContent fields the catalogue renders. */
export async function readCatalogueCategoryLabels() {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<{ categories: PortalCategory[] }>(`SELECT portal.payload->'categories' AS categories
    FROM product_row_state
    JOIN orm_rows AS portal ON portal.table_name='doc:portalContent' AND portal.id='portalContent'
    WHERE ${rowCoverage([])}
      AND jsonb_typeof(portal.payload->'categories')='array'
      AND NOT EXISTS (SELECT 1 FROM orm_rows WHERE table_name='doc:portalContent' AND id<>'portalContent')`,
    [requiredMigrations]);
  return rows[0]?.categories;
}

export async function readCatalogueRevision() {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<Pick<Catalogue, "adminCatalogueSnapshot">>(
    `SELECT catalogue AS "adminCatalogueSnapshot" FROM product_row_state WHERE ${coverage}`,
    [requiredMigrations], "lg_catalogue_revision_v1");
  return rows[0];
}

// A digest change is rare. Serialize catalogue identity allocation with legacy
// writes, but never hold this barrier across an upstream request.
export function changeCatalogue(adminIds: string[], apply: (view: Catalogue, reserved: string[]) => boolean) {
  return exclusiveProductTransaction(async client => {
    const { rows: [view] } = await client.query<Catalogue>(
      `SELECT catalogue AS "adminCatalogueSnapshot", ${courseRows(false)}
       FROM product_row_state WHERE ${rowCoverage(["courses", "adminCatalogueSnapshot",
         "studyRecords", "studyEvents", "entitlements", "subscriptions", "plans"])}`, [requiredMigrations]);
    if (!view) return undefined;
    const known = new Set(view.courses.filter(c => c.origin === "admin").map(c => c.adminCourseId));
    // Existing Admin IDs never need a fresh key. Only new IDs must account
    // for orphaned grants, plans and study records from older slug renames.
    const reserved = adminIds.some(id => !known.has(id)) ? await reservedCourseKeys(client) : [];
    const revision = view.adminCatalogueSnapshot?.revision;
    const before = view.courses.map(row => JSON.stringify(row));
    if (!apply(view, reserved)) return false;
    if (revision === view.adminCatalogueSnapshot?.revision) return true;

    const changed = view.courses.flatMap((course, i) => {
      const value = JSON.stringify(course);
      return value === before[i] ? [] : [{ value, ordinal: i + 1 }];
    });
    if (changed.length) await client.query(`INSERT INTO orm_rows(table_name,id,payload,study_position,updated_at)
      SELECT 'courses', item->>'id', item, ordinal, NOW()
      FROM unnest($1::jsonb[], $2::bigint[]) AS changes(item, ordinal)
      ON CONFLICT(table_name,id) DO UPDATE SET payload=EXCLUDED.payload, updated_at=NOW()
        WHERE orm_rows.payload IS DISTINCT FROM EXCLUDED.payload`,
      [changed.map(c => c.value), changed.map(c => c.ordinal)]);
    // Old aggregate readers hydrate doc:* over the file. Publish the marker
    // and the same revision together so neither reader can see a torn change.
    await client.query(`WITH stamp AS (
        INSERT INTO orm_rows(table_name,id,payload,updated_at)
        VALUES ('doc:adminCatalogueSnapshot','adminCatalogueSnapshot',$1::jsonb,NOW())
        ON CONFLICT(table_name,id) DO UPDATE SET payload=EXCLUDED.payload, updated_at=NOW()
        RETURNING payload)
      UPDATE product_row_state SET catalogue=stamp.payload FROM stamp WHERE singleton`,
      [JSON.stringify(view.adminCatalogueSnapshot)]);
    return true;
  });
}

export function changeSyllabus(adminId: string, apply: (course: ProductCourse) => boolean) {
  return productRowTransaction("course", adminId, async client => {
    const { rows: [view] } = await client.query<{ course: ProductCourse | null }>(`SELECT
      (SELECT payload FROM orm_rows WHERE table_name='courses' AND payload->>'origin'='admin'
        AND payload->>'adminCourseId'=$2 ORDER BY study_position NULLS LAST, id COLLATE "C" LIMIT 1 FOR UPDATE) AS course
      FROM product_row_state WHERE ${coverage}`, [requiredMigrations, adminId]);
    if (!view) return undefined;
    if (!view.course || !apply(view.course)) return false;
    await client.query(`UPDATE orm_rows SET payload=$2::jsonb, updated_at=NOW()
      WHERE table_name='courses' AND id=$1 AND payload IS DISTINCT FROM $2::jsonb`,
      [view.course.id, JSON.stringify(view.course)]);
    return true;
  });
}

type GroupCourse = Pick<ProductCourse, "id" | "slug" | "title" | "titlesByLanguage" | "status" | "origin" |
  "adminCourseId" | "adminConflictedId" | "adminHidden" | "adminCatalogueUnavailable">;

// Keep the whole identity set, including hidden and retired aliases. A group
// label needs neither the course copy and artwork nor a viewer's grants.
const groupCourses = `SELECT (
    SELECT COALESCE(json_agg(fields ORDER BY r.study_position NULLS LAST, r.id COLLATE "C"), '[]'::json)
    FROM orm_rows r CROSS JOIN LATERAL jsonb_to_record(r.payload) AS fields(
      id json, slug json, title json, "titlesByLanguage" json, status json, origin json, "adminCourseId" json,
      "adminConflictedId" json, "adminHidden" json, "adminCatalogueUnavailable" json)
    WHERE r.table_name='courses'
  ) AS courses FROM product_row_state WHERE ${rowCoverage(["courses"])}`;

export async function readGroupCourseRows() {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<{ courses: GroupCourse[] }>(groupCourses, [requiredMigrations], "lg_group_courses_v1");
  return rows[0];
}

export async function reservedCourseKeys(client: PoolClient) {
  return (await client.query<{ key: string }>(`SELECT DISTINCT key FROM orm_rows
          CROSS JOIN LATERAL (VALUES (payload->>'courseId'),
            (CASE WHEN payload->>'scope'='course' OR (COALESCE(payload->>'scope','')=''
                AND payload->>'courseId' IS DISTINCT FROM '*') THEN payload->>'scopeId' END)) refs(key)
          WHERE table_name IN ('studyRecords','studyEvents','entitlements','subscriptions','plans')
            AND key IS NOT NULL
          UNION SELECT plan->>'courseId' FROM jsonb_array_elements($1::jsonb) plan
            WHERE NOT EXISTS (SELECT FROM orm_rows WHERE table_name='plans' AND id=plan->>'id')`,
          [JSON.stringify(defaultData().plans)])).rows.map(row => row.key);
}
