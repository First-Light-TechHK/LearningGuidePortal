import type { ProductData } from "@/contracts/product";
import { bindLegacyEntitlements } from "@/modules/subscription-management/legacyEntitlements";
import { ensureProductData, prepareStoredPlans } from "./productRepository";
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
             "studyRecords" json, "studyEvents" json, subscriptions json, orders json, entitlements json, "adminCatalogueSnapshot" json)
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
type Collection = "users" | "courses" | "studyRecords" | "entitlements" | "studyEvents" | "orders" | "subscriptions";
function collection(name: Collection, predicate: string, projection = "item") {
  return `(SELECT COALESCE(json_agg(${projection} ORDER BY pos, item->>'id'), '[]'::json) FROM (
    SELECT COALESCE(overlay.payload::json, base.value) AS item, base.ordinality AS pos
    FROM json_array_elements(snapshot."${name}") WITH ORDINALITY AS base
    FULL JOIN (SELECT id, payload FROM orm_rows WHERE table_name = '${name}') overlay
      ON overlay.id = base.value->>'id'
  ) AS merged WHERE ${predicate}) AS "${name}"`;
}

const required = dataMigrations.map(migration => migration.id);
const orderStatus = `${source} SELECT ${collection("orders", "item->>'userId' = $3 AND item->>'id' = $4",
  "json_build_object('id', item->'id', 'userId', item->'userId', 'status', item->'status')")}
  FROM snapshot WHERE json_typeof(orders) = 'array'`;

export async function readOrderStatus(userId: string, orderId: string) {
  if (persistenceEnabled()) {
    type Row = Pick<ProductData["orders"][number], "id" | "userId" | "status">;
    const { rows } = await query<{ orders: Row[] }>(orderStatus, [required, ["orders", "doc:orders"], userId, orderId]);
    if (rows.length) {
      const [row] = rows[0].orders;
      return rows[0].orders.length === 1 && row.userId === userId && row.id === orderId ? { id: row.id, status: row.status } : null;
    }
  }
  const order = (await ensureProductData()).orders.find(row => row.userId === userId && row.id === orderId);
  return order ? { id: order.id, status: order.status } : null;
}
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

export type SubscriptionView = Pick<ProductData, "orders" | "subscriptions" | "plans">;
export type LearningView = SubscriptionView & Pick<ProductData, "studyRecords" | "studyEvents" | "entitlements" | "users" | "courses">;

const byUser = "item->>'userId' = $3";
const account = `
  ${collection("subscriptions", byUser)}, ${collection("orders", byUser)},
  plans, (SELECT COALESCE(json_agg(payload), '[]'::json) FROM orm_rows WHERE table_name='plans') AS overrides`;
const hasAccount = "json_typeof(subscriptions)='array' AND json_typeof(orders)='array'";
const billing = `${source} SELECT ${account} FROM snapshot WHERE ${hasAccount}`;
// Retain catalogue identities (including tombstones) for visibility and grant
// checks. Only the learner's courses need a syllabus, never other learners' rows.
const courseProjection = `CASE WHEN item->>'id' IN (
    SELECT r->>'courseId' FROM json_array_elements(learner."studyRecords") r
    UNION SELECT e->>'courseId' FROM json_array_elements(learner."studyEvents") e
      WHERE e->>'accessContext' IS DISTINCT FROM 'preview'
  ) THEN item ELSE json_build_object(
    'id', item->'id', 'slug', item->'slug', 'status', item->'status', 'origin', item->'origin',
    'adminCourseId', item->'adminCourseId', 'adminConflictedId', item->'adminConflictedId',
    'adminHidden', item->'adminHidden', 'adminCatalogueUnavailable', item->'adminCatalogueUnavailable',
    'categoryUnmapped', item->'categoryUnmapped', 'categoryId', item->'categoryId', 'category', item->'category', 'title', item->'title',
    'titlesByLanguage', item->'titlesByLanguage', 'thumbnailPath', item->'thumbnailPath',
    'cover', item->'cover', 'sections','[]'::json) END`;
const learning = `${source}, learner AS MATERIALIZED (
    SELECT ${account}, ${collection("users", "item->>'id' = $3")},
      ${collection("studyRecords", byUser)}, ${collection("studyEvents", byUser)}, ${collection("entitlements", byUser)}
    FROM snapshot WHERE ${hasAccount} AND json_typeof("studyRecords")='array'
      AND json_typeof("studyEvents")='array' AND json_typeof(entitlements)='array'
  ) SELECT learner.*, ${collection("courses", "true", courseProjection)} FROM snapshot CROSS JOIN learner`;

async function selectAccount<T extends SubscriptionView>(sql: string, userId: string, related: Collection[]) {
  if (!persistenceEnabled()) return;
  const tables = ["orders", "subscriptions", "plans", ...related];
  const { rows } = await query<T & { overrides: T["plans"] }>(sql, [
    required, tables.flatMap(name => [name, "doc:" + name]), userId,
  ]);
  const view = rows[0];
  if (!view || [...view.subscriptions, ...view.orders].some(row => row.userId !== userId)) return;
  // Preserve aggregate semantics: defaults apply before ORM overrides.
  prepareStoredPlans(view);
  for (const plan of view.overrides) {
    const i = view.plans.findIndex(p => p.id === plan.id);
    if (i < 0) view.plans.push(plan);
    else view.plans[i] = plan;
  }
  return view;
}

function owned(data: SubscriptionView, id: string): SubscriptionView {
  return { plans: data.plans, subscriptions: data.subscriptions.filter(row => row.userId === id),
    orders: data.orders.filter(row => row.userId === id) };
}

export async function readSubscriptionView(userId: string): Promise<SubscriptionView> {
  return owned(await selectAccount<SubscriptionView>(billing, userId, []) ?? await ensureProductData(), userId);
}

export async function readLearningView(userId: string): Promise<LearningView> {
  const view = await selectAccount<LearningView>(learning, userId, ["users", "courses", "studyRecords", "studyEvents", "entitlements"]);
  const data = view ?? await ensureProductData();
  const result = {
    ...owned(data, userId), users: data.users.filter(row => row.id === userId),
    courses: data.courses, studyRecords: data.studyRecords.filter(row => row.userId === userId),
    studyEvents: data.studyEvents.filter(row => row.userId === userId),
    entitlements: data.entitlements.filter(row => row.userId === userId),
  };
  if (view) {
    for (const course of result.courses) course.category ||= "European Humanities";
    bindLegacyEntitlements(result);
  }
  return result;
}
