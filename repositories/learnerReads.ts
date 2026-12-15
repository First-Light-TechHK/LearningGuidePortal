import type { ProductData } from "@/contracts/product";
import { dataMigrations } from "@/db/data-migrations";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";

// Only fully migrated SQL snapshots can use these shortcuts. Older documents,
// nonstandard ORM payloads and missing collections keep the aggregate reader.
// One statement sees one snapshot of both sources, even during a concurrent write.
const source = `
  WITH snapshot AS MATERIALIZED (
    SELECT doc.*
    FROM app_files f
    CROSS JOIN LATERAL json_to_record(CASE WHEN storage = 'db' THEN content::json END)
      AS doc(version json, users json, courses json, sessions json, plans json,
             "studyRecords" json, entitlements json, "adminCatalogueSnapshot" json)
    WHERE f.path = 'learning_guide/product.json' AND f.storage = 'db'
      AND doc.version::jsonb = '1'::jsonb
      AND json_typeof(doc.users) = 'array' AND json_typeof(doc.sessions) = 'array'
      AND json_typeof(doc.courses) = 'array' AND json_typeof(doc.plans) = 'array'
      AND NOT EXISTS (SELECT id FROM unnest($1::text[]) AS required(id) EXCEPT SELECT id FROM data_migrations)
      AND NOT EXISTS (SELECT 1 FROM orm_rows WHERE table_name = ANY($2::text[])
        AND (table_name LIKE 'doc:%' OR jsonb_typeof(payload) <> 'object' OR payload->>'id' IS DISTINCT FROM id))
  )`;

// Named collections are closed over here. Only values are supplied by callers.
// Filter after replacing an overridden row, so a reassigned row cannot leak
// from the base document. Keep the original ordering for first-match reads.
type Collection = "users" | "courses" | "studyRecords" | "entitlements";
function collection(name: Collection, predicate: string, projection = "item") {
  return `(SELECT COALESCE(json_agg(${projection} ORDER BY pos, item->>'id'), '[]'::json) FROM (
    SELECT COALESCE(overlay.payload::json, base.value) AS item, base.ordinality AS pos
    FROM json_array_elements(snapshot."${name}") WITH ORDINALITY AS base
    FULL JOIN (SELECT id, payload FROM orm_rows WHERE table_name = '${name}') overlay
      ON overlay.id = base.value->>'id'
  ) AS merged WHERE ${predicate}) AS "${name}"`;
}

const required = dataMigrations.map(migration => migration.id);
const profile = `${source} SELECT ${collection("users", "item->>'id' = $3")} FROM snapshot`;
const displayNames = `${source} SELECT ${collection(
  "users", "item->>'id' = ANY($3::text[])", "json_build_object('id', item->'id', 'nickname', item->'nickname')"
)} FROM snapshot`;
const progress = `${source} SELECT
  ${collection("courses", "item->>'id' = $4")},
  ${collection("studyRecords", "item->>'userId' = $3 AND item->>'courseId' = $4")},
  ${collection("entitlements", "item->>'userId' = $3")},
  "adminCatalogueSnapshot"
  FROM snapshot WHERE json_typeof("studyRecords") = 'array' AND json_typeof(entitlements) = 'array'`;

export async function readProfile(userId: string) {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<Pick<ProductData, "users">>(profile, [required, ["users", "doc:users"], userId]);
  if (!rows.length || rows[0].users.length > 1) return undefined;
  const user = rows[0].users[0];
  if (!user) return null;
  if (user.id !== userId) return undefined;
  user.areasOfInterest ||= [];
  return user;
}

/** Undefined keeps the caller's existing single-user path. Missing IDs have no entry. */
export async function readUserDisplayNames(userIds: readonly string[]) {
  if (userIds.length === 0) return new Map<string, string>();
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<{ users: Array<{ id: unknown; nickname?: string | null }> }>(
    displayNames, [required, ["users", "doc:users"], userIds]
  );
  if (!rows.length) return undefined;
  const names = new Map<string, string>();
  for (const user of rows[0].users) {
    // Keep the individual reader's strict ID comparison and its handling of
    // overlapping rows. SQL compares text here only to select candidates.
    if (typeof user.id !== "string" || names.has(user.id)) return undefined;
    names.set(user.id, user.nickname || "");
  }
  return names;
}

export type BookmarkView = Pick<ProductData, "courses" | "entitlements" | "studyRecords" | "adminCatalogueSnapshot">;
export async function readBookmarkView(userId: string, courseId: string) {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<BookmarkView>(progress, [
    required, ["courses", "studyRecords", "entitlements", "doc:adminCatalogueSnapshot"], userId, courseId,
  ]);
  const view = rows[0];
  const course = view?.courses[0];
  // Hidden access depends on historical enrolment. Preserve the original policy
  // and all of its evidence. Ambiguous and shadowed aliases need the full list.
  if (!course || course.id !== courseId || !course.category || view.courses.length !== 1 || course.adminHidden ||
      view.studyRecords.length > 1 || view.studyRecords.some(r => r.userId !== userId || r.courseId !== courseId) ||
      view.entitlements.some(g => g.userId !== userId)) return undefined;
  return view;
}
