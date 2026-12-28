import type { PoolClient } from "pg";
import type { ProductData } from "@/contracts/product";
import { bindLegacyEntitlements } from "@/modules/subscription-management/legacyEntitlements";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { courseCard } from "./courseCard";
import { courseCandidates, dueProjection } from "./coursePageRows";
import type { LearningView } from "./learnerReads";
import { ensureProductData } from "./productRepository";
import { validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type CourseLearnerView = LearningView & Pick<ProductData, "adminCatalogueSnapshot"> & { expiryCandidates?: string[] };
const orderBy = 'ORDER BY study_position NULLS LAST, id COLLATE "C"';
const owner = "payload->>'userId'=$2 AND payload->'userId'=to_jsonb($2::text)";
const courseHistory = "AND payload->>'courseId' IN (SELECT id FROM candidates WHERE route_match)";
const tables = ["users", "courses", "subscriptions", "entitlements",
  "studyRecords", "studyEvents", "adminCatalogueSnapshot"];

function ownedRows(name: "subscriptions" | "entitlements" | "studyRecords" | "studyEvents", filter = "") {
  return `ARRAY(SELECT payload FROM orm_rows WHERE table_name='${name}' AND ${owner} ${filter} ${orderBy}) AS "${name}"`;
}

export async function readIndexedCourseView(userId: string, courseKey: string, client?: PoolClient, expiry = true) {
  if (!persistenceEnabled() || !validRowKey(userId) || !validRowKey(courseKey)) return undefined;
  // One statement observes course identity, the owner and the course-specific history.
  const sql = `WITH candidates AS MATERIALIZED (${courseCandidates()})
    SELECT row_to_json(v) AS result FROM (
      SELECT catalogue AS "adminCatalogueSnapshot",
        ARRAY(SELECT payload FROM candidates ${orderBy}) AS courses,
        ARRAY(SELECT auth_user_value(u) FROM auth_users u WHERE u.id=$2) AS users,
        ${ownedRows("subscriptions")}, ${ownedRows("entitlements")}, ${ownedRows("studyRecords", courseHistory)}, ${ownedRows("studyEvents", courseHistory)} ${expiry ? dueProjection("$4") : ""}
      FROM product_row_state WHERE auth_ready AND ${rowCoverage(tables)}
    ) v`;
  const params = [requiredMigrations, userId, courseKey];
  if (expiry) params.push(new Date().toISOString());
  type Result = { result: Omit<CourseLearnerView, "orders" | "plans"> };
  const { rows } = client ? await client.query<Result>(sql, params) : await query<Result>(sql, params);
  const view = rows[0]?.result;
  if (!view) return undefined;
  bindLegacyEntitlements(view);
  // Access and learning history only use the learner's grants/subscriptions.
  return { ...view, plans: [], orders: [] };
}

export async function readCourseView(courseKey: string, userId?: string): Promise<CourseLearnerView> {
  if (userId) return await readIndexedCourseView(userId, courseKey, undefined, false) ?? ensureProductData();
  if (persistenceEnabled() && validRowKey(courseKey)) {
    const { rows } = await query<Pick<CourseLearnerView, "courses" | "adminCatalogueSnapshot">>(
      `SELECT catalogue AS "adminCatalogueSnapshot",
        to_json(ARRAY(SELECT payload FROM (${courseCandidates("$2")}) matches ${orderBy})) AS courses
       FROM product_row_state WHERE ${rowCoverage(["courses", "adminCatalogueSnapshot"])}`, [requiredMigrations, courseKey]);
    if (rows.length) return { ...rows[0], users: [], studyRecords: [], studyEvents: [], orders: [],
      subscriptions: [], entitlements: [], plans: [] };
  }
  return ensureProductData();
}

// The local entitlement route uses canonical IDs. The only fields consumed
// here are catalogue identity/visibility and this learner's ordered grants.
export async function readStoreCourseGrants(userId: string, courseId: string) {
  if (!persistenceEnabled() || !validRowKey(userId) || !validRowKey(courseId)) return undefined;
  const { rows } = await query<Pick<CourseLearnerView, "courses" | "entitlements">>(
    `SELECT ARRAY(SELECT ${courseCard("payload", false)} FROM orm_rows
        WHERE table_name='courses' AND id=$3) AS courses,
        ${ownedRows("entitlements")}
      FROM product_row_state WHERE ${rowCoverage(["courses", "entitlements"])}`, [requiredMigrations, userId, courseId]);
  return rows[0];
}
