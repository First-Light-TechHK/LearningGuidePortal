import { startPaymentRead } from "./paymentWriteTiming";
import { readAccountById, readAccountNames } from "./accountRows";
import type { PortalContent } from "@/lib/portalContent";
import type { ProductData } from "@/contracts/product";
import { bindLegacyEntitlements } from "@/modules/subscription-management/legacyEntitlements";
import { ensureProductData, prepareStoredPlans } from "./productRepository";
import type { PoolClient } from "pg";
import { defaultData } from "@/services/productDefaults";
import { courseAccessCard, courseCard } from "./courseCard";
import { courseCandidates, dueProjection } from "./coursePageRows";
import { validRowKey } from "./productRowTransaction";
import { requiredMigrations as required, rowCoverage } from "./rowCoverage";
import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool, query } from "@/services/persistence/db";

// A single statement fixes the visibility of both sources. The text file still
// has to be parsed, but never carry unrelated histories through the materialized
// snapshot. The four mandatory arrays must be checked even for a profile read.
type Collection = "users" | "courses" | "studyRecords" | "entitlements" | "studyEvents" | "orders" | "subscriptions";
type SnapshotField = Collection | "portalContent" | "plans" | "adminCatalogueSnapshot";
function source(...fields: SnapshotField[]) {
  return snapshotSource(fields, false);
}

function snapshotSource(fields: SnapshotField[], onIndexMiss: boolean) {
  const document = onIndexMiss
    ? "CASE WHEN NOT EXISTS (SELECT FROM indexed) THEN portal_legacy_snapshot() END"
    : "CASE WHEN storage = 'db' THEN content::json END";
  const columns = [...new Set(["version", "users", "courses", "sessions", "plans", ...fields])];
  return `
  WITH snapshot AS MATERIALIZED (
    SELECT ${fields.map(field => `doc."${field}"`).join(", ")}
    FROM ${onIndexMiss ? "" : "app_files f CROSS JOIN LATERAL"} json_to_record(${document})
      AS doc(${columns.map(field => `"${field}" json`).join(", ")})
    WHERE ${onIndexMiss ? "" : "f.path = 'learning_guide/product.json' AND f.storage = 'db' AND"}
      doc.version::jsonb = '1'::jsonb
      AND json_typeof(doc.users) = 'array' AND json_typeof(doc.sessions) = 'array'
      AND json_typeof(doc.courses) = 'array' AND json_typeof(doc.plans) = 'array'
      AND NOT EXISTS (SELECT id FROM unnest($1::text[]) AS required(id) EXCEPT SELECT id FROM data_migrations)
      AND NOT EXISTS (SELECT 1 FROM orm_rows WHERE table_name = ANY($2::text[])
        AND (table_name LIKE 'doc:%' OR jsonb_typeof(payload) <> 'object' OR payload->>'id' IS DISTINCT FROM id))
  )`;
}

// Only the guarded ID is immutable across an overlay. Limit both join inputs
// by that key, retaining duplicate base rows and ORM-only rows. Owner and course
// can change, so test them on the winner in its native JSON/JSONB type. That
// also avoids serializing all other users' JSONB just to discover their owner.
type Selection = {
  key?: "= $3" | "= $4" | "= ANY($3::text[])";
  scope?: "user" | "bookmark";
  projection?: string;
  base?: string;
};
function collection(name: Collection, { key, scope, projection = "item", base = "base.value" }: Selection = {}) {
  const ordered = name === "studyEvents";
  // On a coverage miss the boot checkpoint extends the file. Only
  // uncheckpointed overlay rows retain the legacy ID tie-breaker.
  const saved = name === "studyRecords" && scope === "user";
  const matches = (value: string) => `${value}->>'userId' = $3${scope === "bookmark" ? ` AND ${value}->>'courseId' = $4` : ""}`;
  return `(SELECT COALESCE(json_agg(${projection} ORDER BY pos, ${ordered ? "event_position, " : saved ? "saved_pos, " : ""}overlay_id), '[]'::json) FROM (
    SELECT COALESCE(overlay.payload::json, ${base}) AS item, base.ordinality AS pos, overlay.id AS overlay_id
      ${ordered ? ", overlay.study_position AS event_position" : saved ? ", saved.ord AS saved_pos" : ""}
    FROM (SELECT value, ordinality FROM json_array_elements(snapshot."${name}") WITH ORDINALITY
          ${key ? `WHERE value->>'id' ${key}` : ""}) base
    FULL JOIN (SELECT id, payload${ordered ? ", study_position" : ""} FROM orm_rows WHERE table_name = '${name}' ${key ? `AND id ${key}` : ""}) overlay
      ON overlay.id = base.value->>'id'
    ${saved ? "LEFT JOIN unnest(saved_study_order()) WITH ORDINALITY saved(id,ord) ON saved.id=overlay.id" : ""}
    ${scope ? `WHERE CASE WHEN overlay.id IS NULL THEN ${matches("base.value")} ELSE ${matches("overlay.payload")} END` : ""}
  ) AS merged) AS "${name}"`;
}

const orderStatus = `${source("orders")} SELECT ${collection("orders", {
  key: "= $4", scope: "user",
  projection: "json_build_object('id', item->'id', 'userId', item->'userId', 'status', item->'status')",
})}
  FROM snapshot WHERE json_typeof(orders) = 'array'`;

const orderStatusRow = `SELECT o.id, o.payload->'status' AS status
  FROM product_row_state
  LEFT JOIN orm_rows o ON o.table_name = 'orders' AND o.id = $3
    AND o.payload->'userId' = to_jsonb($2::text)
  WHERE ${rowCoverage(["orders"])}`;

export async function readOrderStatus(userId: string, orderId: string) {
  if (persistenceEnabled()) {
    type Row = Pick<ProductData["orders"][number], "id" | "userId" | "status">;
    if (validRowKey(userId) && validRowKey(orderId)) {
      const { rows: [covered] } = await query<{ id: string | null; status: Row["status"] }>(
        orderStatusRow, [required, userId, orderId]);
      // A covered miss is authoritative even when another user owns this ID.
      if (covered) return covered.id === null ? null : { id: covered.id, status: covered.status };
    }
    const { rows } = await query<{ orders: Row[] }>(orderStatus, [required, ["orders", "doc:orders"], userId, orderId]);
    if (rows.length) {
      const [row] = rows[0].orders;
      return rows[0].orders.length === 1 && row.userId === userId && row.id === orderId ? { id: row.id, status: row.status } : null;
    }
  }
  const order = (await ensureProductData()).orders.find(row => row.userId === userId && row.id === orderId);
  return order ? { id: order.id, status: order.status } : null;
}
// A legacy projection may skip the aggregate only when it cannot miss a
// committed user change, even after another collection invalidates coverage.
const unchangedUser = "NOT EXISTS (SELECT FROM auth_changes WHERE table_name='users' AND id=$3)";
const profile = `${source("users")} SELECT ${collection("users", { key: "= $3" })} FROM snapshot WHERE ${unchangedUser}`;
const displayNames = `${source("users")} SELECT ${collection("users", {
  key: "= ANY($3::text[])", projection: "json_build_object('id', item->'id', 'nickname', item->'nickname')",
})} FROM snapshot WHERE NOT EXISTS (SELECT FROM auth_changes WHERE table_name='users' AND id=ANY($3::text[]))`;
const bookmarkSelection = `SELECT
  ${collection("courses", { key: "= $4" })},
  ${collection("studyRecords", { scope: "bookmark" })},
  ${collection("entitlements", { scope: "user" })},
  "adminCatalogueSnapshot"
  FROM snapshot WHERE json_typeof("studyRecords") = 'array' AND json_typeof(entitlements) = 'array'`;

const progress = `${source("courses", "studyRecords", "entitlements", "adminCatalogueSnapshot")} ${bookmarkSelection}`;

// Older or preview events may change the aggregate's recovered record. An
// overlay replacing such events is also conservatively left to that reader.
const bookmarkWrite = `${source("courses", "studyRecords", "entitlements", "adminCatalogueSnapshot", "studyEvents")}, learner AS MATERIALIZED (${bookmarkSelection})
  SELECT learner.* FROM learner CROSS JOIN snapshot
  WHERE json_typeof(snapshot."studyEvents") = 'array'
    AND NOT EXISTS (
      SELECT FROM json_array_elements(CASE WHEN json_typeof(snapshot."studyEvents") = 'array'
        THEN snapshot."studyEvents" ELSE '[]'::json END) event
        WHERE event->>'userId'=$3 AND event->>'courseId'=$4
          AND (event->>'accessContext' IS DISTINCT FROM 'entitled' OR json_array_length(learner."studyRecords")=0)
      UNION ALL
      SELECT FROM orm_rows WHERE table_name='studyEvents' AND payload->>'userId'=$3 AND payload->>'courseId'=$4
        AND (payload->>'accessContext' IS DISTINCT FROM 'entitled' OR json_array_length(learner."studyRecords")=0)
    )`;

export async function readProfile(userId: string) {
  if (!persistenceEnabled()) return undefined;
  const indexed = await readAccountById(userId);
  if (indexed !== undefined) {
    if (indexed) indexed.areasOfInterest ||= [];
    return indexed;
  }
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
  const accounts = await readAccountNames(userIds);
  if (accounts) return new Map(accounts.map(user => [user.id, user.nickname || ""]));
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
export async function readBookmarkView(userId: string, courseId: string,
  options?: { client: PoolClient; forWrite?: boolean }) {
  if (!persistenceEnabled()) return undefined;
  const tables = ["courses", "studyRecords", "entitlements", "doc:courses", "doc:studyRecords", "doc:entitlements", "doc:adminCatalogueSnapshot"];
  if (options?.forWrite) tables.push("studyEvents", "doc:studyEvents");
  const params = [required, tables, userId, courseId];
  const sql = options?.forWrite ? bookmarkWrite : progress;
  const { rows } = options ? await options.client.query<BookmarkView>(sql, params) : await query<BookmarkView>(sql, params);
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
export type LearningView = SubscriptionView & Pick<ProductData, "studyRecords" | "studyEvents" | "entitlements" | "users" | "courses"> & {
  portalCategories?: PortalContent["categories"];
};

// On a certified mirror a single SQL statement sees the same version of
// history, catalogue and grants. Only user-scoped collections have an owner.
const owner = "payload->>'userId' = $2 AND payload->'userId' = to_jsonb($2::text)";
const orderBy = 'ORDER BY study_position NULLS LAST, id COLLATE "C"';
function ownedRows(name: "studyRecords" | "studyEvents" | "entitlements" | "subscriptions" | "orders", filter = "") {
  return `ARRAY(SELECT payload FROM orm_rows WHERE table_name='${name}' AND ${owner} ${filter} ${orderBy}) AS "${name}"`;
}
const planRows = `ARRAY(SELECT payload FROM orm_rows WHERE table_name='plans' ${orderBy}) AS plans`;
const accountRows = `${ownedRows("subscriptions")}, ${ownedRows("orders")}, ${planRows}`;
const billingTables = ["subscriptions", "orders", "plans"];
const learningTables = [...billingTables, "users", "courses", "entitlements", "studyRecords", "studyEvents"];

// ORM rows already take precedence over all defaults. Only seed absent plans,
// without "normalising" a stored override's price, scope or trial eligibility.
function addMissingPlans<T extends Pick<ProductData, "plans"> | undefined>(view: T): T {
  if (view) {
    const ids = new Set(view.plans.map(p => p.id));
    for (const plan of defaultData().plans) if (!ids.has(plan.id)) view.plans.push(plan);
  }
  return view;
}

export type CheckoutView = SubscriptionView & { courses: Pick<ProductData["courses"][number], "id" | "category">[] };

// Never reuse a projection across provider calls. All ownership, order and
// coverage predicates must hold on the same statement snapshot.
export function readCheckoutView(userId: string, step: "eligibility" | "billing" | "conflicts") {
  return checkoutProjection(userId, step, true);
}

// Only the pre-price check can omit order payloads. Certification, legacy
// documents and position checks still cover orders on the same statement.
export function readPurchaseEligibility(userId: string): Promise<Omit<CheckoutView, "orders"> | undefined> {
  return checkoutProjection(userId, "eligibility", false);
}

function checkoutProjection(userId: string, step: "eligibility" | "billing" | "conflicts", orders: true): Promise<CheckoutView | undefined>;
function checkoutProjection(userId: string, step: "eligibility", orders: false): Promise<Omit<CheckoutView, "orders"> | undefined>;
async function checkoutProjection(userId: string, step: "eligibility" | "billing" | "conflicts", orders: boolean) {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const trace = startPaymentRead(step, "rows");
  try {
    const coverage = step === "billing" ? billingTables : [...billingTables, "courses"];
    const courses = step === "billing" ? "ARRAY[]::jsonb[]" :
      `ARRAY(SELECT jsonb_build_object('id',payload->'id','category',payload->'category')
        FROM orm_rows WHERE table_name='courses' ${orderBy})`;
    const columns = orders ? accountRows : `${ownedRows("subscriptions")}, ${planRows}`;
    const { rows } = await query<Omit<CheckoutView, "orders"> & Partial<Pick<CheckoutView, "orders">>>(
      `SELECT ${columns}, ${courses} AS courses FROM product_row_state
       WHERE ${rowCoverage(coverage)} AND NOT EXISTS (
         SELECT FROM orm_rows WHERE table_name=ANY($3::text[])
         AND (study_position IS NULL OR study_position <= 0 OR payload->'id' IS DISTINCT FROM to_jsonb(id)))
       AND NOT EXISTS (SELECT FROM orm_rows WHERE table_name=ANY($3::text[])
         GROUP BY table_name,study_position HAVING count(*) > 1)`,
      [required, userId, coverage]);
    const view = rows[0];
    trace?.rows(view ? view.plans.length + (view.orders?.length ?? 0) + view.subscriptions.length + view.courses.length : 0);
    const valid = view && view.courses.every(course => typeof course.id === "string" && course.id &&
      typeof course.category === "string" && course.category);
    const result = valid ? addMissingPlans(view) : undefined;
    trace?.end(true);
    return result;
  } catch (error) {
    trace?.end(false);
    throw error;
  }
}

export async function readIndexedPlans() {
  if (!persistenceEnabled()) return undefined;
  const { rows } = await query<Pick<ProductData, "plans">>(
    `SELECT ${planRows} FROM product_row_state WHERE ${rowCoverage(["plans"])}`, [required]);
  return addMissingPlans(rows[0])?.plans;
}

export async function readOrderView(userId: string, orderId?: string): Promise<Pick<ProductData, "orders" | "plans">> {
  if (persistenceEnabled() && validRowKey(userId) && (orderId === undefined || validRowKey(orderId))) {
    const { rows } = await query<Pick<ProductData, "orders" | "plans">>(
      `SELECT ${ownedRows("orders", orderId === undefined ? "" : "AND id=$3")}, ${planRows}
       FROM product_row_state WHERE ${rowCoverage(["orders", "plans"])}`,
      orderId === undefined ? [required, userId] : [required, userId, orderId]);
    if (rows.length) return addMissingPlans(rows[0]);
  }
  const { orders, plans } = await ensureProductData();
  return { orders: orders.filter(o => o.userId === userId && (orderId === undefined || o.id === orderId)), plans };
}

// The API alone discards the catalogue after resolving history and grants.
// A direct grant may use a different scopeId. Keep both keys, including for
// expired grants. Category/global access needs the whole published set, and
// local candidates need every Admin alias/tombstone for collision checks.
const overviewTargets = `, targets AS (
    SELECT id FROM history
    UNION ALL SELECT unnest(ARRAY[g->>'courseId', g->>'scopeId'])
      FROM learner, unnest(learner.entitlements) g
  )`;
const overviewFilter = `AND (id IN (SELECT id FROM targets)
    OR EXISTS (SELECT FROM learner, unnest(learner.entitlements) g
      WHERE g->>'courseId'='*' OR g->>'scope'<>'course')
    OR EXISTS (SELECT FROM orm_rows c WHERE c.table_name='courses'
      AND c.id=ANY(ARRAY(SELECT id FROM targets)) AND c.payload->>'origin' IS DISTINCT FROM 'admin'))`;

function indexedLearningSql(course: boolean, expiry: boolean, withCategories: boolean, overviewOnly = false) {
  const restrict = course ? "AND payload->>'courseId' IN (SELECT id FROM candidates WHERE route_match)" : "";
  const tables = course ? [...learningTables, "adminCatalogueSnapshot"] : learningTables;
  const learner = `SELECT ${accountRows}, ${ownedRows("entitlements")},
      ARRAY(SELECT auth_user_value(u) FROM auth_users u WHERE u.id=$2) AS users,
      ${ownedRows("studyRecords", restrict)}, ${ownedRows("studyEvents", restrict)}
      ${course ? ', catalogue AS "adminCatalogueSnapshot"' : ""}
    FROM product_row_state WHERE auth_ready AND ${rowCoverage(tables)}`;
  if (course) return `WITH candidates AS MATERIALIZED (${courseCandidates()})
    SELECT learner.*, ARRAY(SELECT payload FROM candidates ${orderBy}) AS courses ${expiry ? dueProjection("$4") : ""}
    FROM (${learner}) learner`;
  return `WITH learner AS MATERIALIZED (${learner}), history AS (
      SELECT r->>'courseId' AS id FROM learner, unnest(learner."studyRecords") r
      UNION ALL SELECT e->>'courseId' FROM learner, unnest(learner."studyEvents") e
        WHERE e->>'accessContext' IS DISTINCT FROM 'preview'
    )${overviewOnly ? overviewTargets : ""}
    SELECT learner.*, ARRAY(SELECT CASE WHEN id IN (SELECT id FROM history) THEN payload::json
      ELSE ${overviewOnly ? courseAccessCard : courseCard("payload", false)} END
      FROM orm_rows WHERE table_name='courses' ${overviewOnly ? overviewFilter : ""} ${orderBy}) AS courses
    ${withCategories ? ', portal.categories AS "portalCategories"' : ""}
    FROM learner ${withCategories ? "CROSS JOIN (SELECT count(*) AS copies, json_agg(payload->'categories')->0 AS categories FROM orm_rows WHERE table_name='doc:portalContent') portal WHERE portal.copies<=1" : ""}`;
}

type IndexedLearningView = LearningView & Pick<ProductData, "adminCatalogueSnapshot"> & { expiryCandidates?: string[] };
export async function readIndexedLearningView(userId: string, courseKey?: string, client?: PoolClient,
  expiry = courseKey !== undefined, withCategories = false): Promise<IndexedLearningView | undefined> {
  if (!persistenceEnabled() || !validRowKey(userId) || (courseKey !== undefined && !validRowKey(courseKey))) return undefined;
  // Let pg parse a JSON object once instead of walking PostgreSQL array escape
  // sequences in JS for every paragraph and event of each matching course.
  const sql = `SELECT row_to_json(v) AS result FROM (${indexedLearningSql(courseKey !== undefined, expiry, withCategories)}) v`;
  const params = courseKey === undefined ? [required, userId] : [required, userId, courseKey];
  if (expiry) params.push(new Date().toISOString());
  type Result = { result: IndexedLearningView };
  const { rows } = client ? await client.query<Result>(sql, params) : await query<Result>(sql, params);
  const view = addMissingPlans(rows[0]?.result);
  if (view) bindLegacyEntitlements(view);
  return view;
}

// A media URL names an Admin UUID, never a Portal slug. One snapshot must
// supply both the mirror and the viewer's rights. Only hidden courses need
// evidence of prior enrolment. Admin still checks live status on every Range.
export async function readAdminMediaView(adminId: string, userId: string | undefined, cover: boolean, videoUrls: string[] = []): Promise<LearningView & { videoUrl?: string }> {
  if (!persistenceEnabled() || !validRowKey(adminId) || (userId !== undefined && !validRowKey(userId))) {
    return ensureProductData();
  }
  const hidden = "$2::text IS NOT NULL AND media.payload->'adminHidden' = 'true'::jsonb";
  const sameCourse = "AND payload->>'courseId' = media.id";
  // A private video commonly shares its course with megabytes of unrelated text.
  // Keep only a positive direct reference from this very row. Older mirrors,
  // nested exhibits and hidden-course progress retain the full interpretation.
  const items = (field: string) => `jsonb_array_elements(CASE WHEN jsonb_typeof(${field})='array' THEN ${field} END)`;
  const lookup = !cover && userId !== undefined && videoUrls.length > 0;
  const video = lookup ? `LEFT JOIN LATERAL (
        SELECT content->>'url' AS url
        FROM ${items("media.payload->'sections'")} section
        CROSS JOIN ${items("section->'lessons'")} lesson
        CROSS JOIN ${items("lesson->'contents'")} content
        WHERE NOT COALESCE(media.payload->'adminHidden'='true'::jsonb, false)
          AND content->>'type'='video' AND (NOT content ? 'active' OR content->'active'='true'::jsonb)
          AND jsonb_typeof(content->'id')='string' AND content->>'id' COLLATE "C" ~ '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$'
          AND content->>'url'=ANY($4::text[])
        LIMIT 1
      ) video ON true` : "";
  const compact = cover || userId === undefined ? "TRUE" : lookup ? "video.url IS NOT NULL" : "FALSE";
  const projection = `CASE WHEN media.id IS NULL THEN NULL
    WHEN (${compact}) AND NOT COALESCE(${hidden},false) THEN ${courseCard("media.payload", false)}
    ELSE media.payload::json END`;
  type History = Pick<LearningView, "plans" | "orders" | "subscriptions" | "studyRecords" | "studyEvents">;
  const { rows: [row] } = await query<{
    course: ProductData["courses"][number] | null;
    entitlements: LearningView["entitlements"];
    history: History | null;
    videoUrl?: string;
  }>(`SELECT ${projection} AS course, ${lookup ? 'video.url AS "videoUrl",' : ""}
        ${ownedRows("entitlements", "AND media.id IS NOT NULL")},
        CASE WHEN ${hidden} THEN (SELECT row_to_json(h) FROM (
          SELECT ${accountRows}, ${ownedRows("studyRecords", sameCourse)}, ${ownedRows("studyEvents", sameCourse)}
        ) h) END AS history
      FROM product_row_state LEFT JOIN (
        SELECT id, payload FROM orm_rows WHERE table_name='courses' AND payload->>'origin'='admin'
          AND payload->>'adminCourseId'=$3 AND payload->>'status'='published'
        ${orderBy} LIMIT 1
      ) media ON true ${video}
      WHERE ${rowCoverage(userId === undefined ? ["courses"] : learningTables)}`,
    [required, userId ?? null, adminId, ...(lookup ? [videoUrls] : [])]);
  if (!row) return ensureProductData();
  const history = row.history ? addMissingPlans(row.history)
    : { orders: [], plans: [], subscriptions: [], studyRecords: [], studyEvents: [] };
  return { ...history, videoUrl: row.videoUrl, users: [], courses: row.course ? [row.course] : [], entitlements: row.entitlements };
}

// Neither guests nor lesson access requests need to settle subscription expiry.
// Even a guest must observe aliases, tombstones and the interruption boundary
// from one publication before deciding that a missing course was withdrawn.
export async function readLessonView(courseKey: string, userId?: string): Promise<IndexedLearningView> {
  if (userId) return await readIndexedLearningView(userId, courseKey, undefined, false) ?? ensureProductData();
  if (persistenceEnabled() && validRowKey(courseKey)) {
    const { rows } = await query<Pick<IndexedLearningView, "courses" | "adminCatalogueSnapshot">>(
      `SELECT catalogue AS "adminCatalogueSnapshot",
        to_json(ARRAY(SELECT payload FROM (${courseCandidates("$2")}) matches ${orderBy})) AS courses
       FROM product_row_state WHERE ${rowCoverage(["courses", "adminCatalogueSnapshot"])}`, [required, courseKey]);
    if (rows.length) return { ...rows[0], users: [], studyRecords: [], studyEvents: [], orders: [],
      subscriptions: [], entitlements: [], plans: [] };
  }
  return ensureProductData();
}

const byUser = { scope: "user" } as const;
const account = `
  ${collection("subscriptions", byUser)}, ${collection("orders", byUser)},
  plans, (SELECT COALESCE(json_agg(payload), '[]'::json) FROM orm_rows WHERE table_name='plans') AS overrides`;
const hasAccount = "json_typeof(subscriptions)='array' AND json_typeof(orders)='array'";
const billing = `${source("plans", "subscriptions", "orders")} SELECT ${account} FROM snapshot WHERE ${hasAccount}`;

// Match aggregate hydration: only the old file gets this category default.
// An ORM replacement without a category cannot grant access via a paid category.
const legacyCourse = `CASE WHEN json_typeof(base.value) = 'object' AND COALESCE(base.value->>'category', '') = ''
  THEN (base.value::jsonb || '{"category":"European Humanities"}'::jsonb)::json ELSE base.value END`;

// Preserve catalogue identities, including tombstones. For a course with no
// formal history, extract all its card fields in one pass over the JSON instead
// of scanning its entire syllabus for each field. Keep missing fields as null.
const courseProjection = `CASE WHEN item->>'id' IN (SELECT id FROM history) THEN item ELSE ${courseCard("item", false)} END`;
const learningCte = `${snapshotSource(["plans", "subscriptions", "orders", "users", "studyRecords", "studyEvents", "entitlements", "courses", "portalContent"], true)},
  learner AS MATERIALIZED (
    SELECT ${account}, ${collection("users", { key: "= $3" })},
      ${collection("studyRecords", byUser)}, ${collection("studyEvents", byUser)}, ${collection("entitlements", byUser)}
    FROM snapshot WHERE ${hasAccount} AND ${unchangedUser} AND json_typeof("studyRecords")='array'
      AND json_typeof("studyEvents")='array' AND json_typeof(entitlements)='array'
  ), history AS (
    SELECT r->>'courseId' AS id FROM learner, json_array_elements(learner."studyRecords") r
    UNION ALL SELECT e->>'courseId' FROM learner, json_array_elements(learner."studyEvents") e
      WHERE e->>'accessContext' IS DISTINCT FROM 'preview'
  )`;
const learningSelection = `SELECT learner.*, ${collection("courses", { base: legacyCourse, projection: courseProjection })}`;
const learning = `${learningCte} ${learningSelection} FROM snapshot CROSS JOIN learner`;
// Project only the category labels needed by cards. Multiple legacy document
// overlays keep the aggregate reader's original precedence.
const learningWithCategories = `${learningCte}, portal AS (
    SELECT count(*) AS documents, json_agg(payload->'categories')->0 AS categories
    FROM orm_rows WHERE table_name = 'doc:portalContent'
  ) ${learningSelection},
    CASE WHEN portal.documents = 0 THEN snapshot."portalContent"->'categories' ELSE portal.categories END AS "portalCategories"
  FROM snapshot CROSS JOIN learner CROSS JOIN portal WHERE portal.documents <= 1`;

async function selectAccount<T extends SubscriptionView>(sql: string, userId: string, related: Collection[]) {
  if (!persistenceEnabled()) return;
  const tables = ["orders", "subscriptions", "plans", ...related];
  const { rows } = await query<T & { overrides: T["plans"] }>(sql, [
    required, tables.flatMap(name => [name, "doc:" + name]), userId,
  ]);
  return prepareAccount(rows[0], userId);
}

function prepareAccount<T extends SubscriptionView>(view: (T & { overrides: T["plans"] }) | undefined, userId: string) {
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
  if (persistenceEnabled() && validRowKey(userId)) {
    const { rows } = await query<SubscriptionView>(
      `SELECT ${accountRows} FROM product_row_state WHERE ${rowCoverage(billingTables)}`, [required, userId]);
    if (rows.length) return addMissingPlans(rows[0]);
  }
  return owned(await selectAccount<SubscriptionView>(billing, userId, []) ?? await ensureProductData(), userId);
}

// Keep legacy JSON joins out of the normal overview plan. Card rendering
// still uses the combined statement, including on partially migrated stores.
const indexedOverview = {
  name: "lg_learning_indexed_overview_v1",
  text: `WITH indexed AS MATERIALIZED (${indexedLearningSql(false, false, false)})
      SELECT true AS covered, row_to_json(current_view) AS result FROM indexed current_view`,
};

type LearningProjection =
  | { covered: true; result: LearningView }
  | { covered: false; result: LearningView & { overrides: LearningView["plans"] } };

function learningProjection(withCategories: boolean) {
  // The legacy query uses $2 for its table allowlist and $3 for this learner.
  // Keep both branches on one snapshot. Only a miss can open the old file.
  const indexed = indexedLearningSql(false, false, withCategories).replaceAll("$2", "$3");
  const fallback = withCategories ? learningWithCategories : learning;
  return {
    name: withCategories ? "lg_learning_cards_v1" : "lg_learning_overview_v1",
    text: `WITH indexed AS MATERIALIZED (${indexed})
       SELECT true AS covered, row_to_json(current_view) AS result FROM indexed current_view
       UNION ALL
       SELECT false, row_to_json(legacy) FROM (${fallback}) legacy WHERE NOT EXISTS (SELECT FROM indexed)`,
  };
}
const overviewProjection = learningProjection(false);
const cardsProjection = learningProjection(true);

// Bind the publication fence and the learner snapshot to the same statement.
// Only a certified, fully indexed store may serve this fast path.
function deliveredView(name: string, cards: boolean, overviewOnly = false) {
  return {
    name,
    text: `SELECT row_to_json(v) AS result
           FROM (${indexedLearningSql(false, false, cards, overviewOnly)}) v
           WHERE EXISTS (SELECT FROM course_delivery_origin WHERE source=$3 AND ready)`,
  };
}
const deliveredCards = deliveredView("lg_delivered_cards_v1", true);
const deliveredDashboard = deliveredView("lg_delivered_overview_v1", false);
const deliveredOverview = deliveredView("lg_delivered_overview_v3", false, true);

export async function readDeliveredLearningView(userId: string, source: string, cards: boolean, overviewOnly = false) {
  if (!persistenceEnabled() || !validRowKey(userId)) return;
  const statement = cards ? deliveredCards : overviewOnly ? deliveredOverview : deliveredDashboard;
  const { rows } = await query<{ result: LearningView }>(statement.text, [required, userId, source], statement.name);
  if (!rows.length) return;
  const data = addMissingPlans(rows[0].result);
  bindLegacyEntitlements(data);
  return data;
}

export async function readLearningView(userId: string, withPortalCategories = false): Promise<LearningView> {
  let view: LearningView | undefined;
  if (persistenceEnabled() && validRowKey(userId)) {
    await ensureSchema();
    const pool = getPool();
    const current = withPortalCategories ? undefined : (await pool.query<LearningProjection>({
      ...indexedOverview, values: [required, userId],
    })).rows[0];
    // A miss supplies no data. Recheck coverage and read the winning source in
    // one fresh snapshot in case another writer restored the mirror meanwhile.
    const row = current ?? (await pool.query<LearningProjection>({
      ...(withPortalCategories ? cardsProjection : overviewProjection),
      values: [required, learningTables.flatMap(name => [name, "doc:" + name]), userId],
    })).rows[0];
    if (row?.covered) {
      const current = addMissingPlans(row.result);
      bindLegacyEntitlements(current);
      return current;
    }
    view = prepareAccount(row?.result, userId);
  }
  const data: LearningView & Pick<ProductData, "portalContent"> = view ?? await ensureProductData();
  const result = {
    portalCategories: view?.portalCategories ?? data.portalContent?.categories,
    ...owned(data, userId), users: data.users.filter(row => row.id === userId),
    courses: data.courses, studyRecords: data.studyRecords.filter(row => row.userId === userId),
    studyEvents: data.studyEvents.filter(row => row.userId === userId),
    entitlements: data.entitlements.filter(row => row.userId === userId),
  };
  if (view) bindLegacyEntitlements(result);
  return result;
}
