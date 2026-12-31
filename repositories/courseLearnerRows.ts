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

type CourseLearnerView = LearningView & Pick<ProductData, "adminCatalogueSnapshot"> & { expiryCandidates?: string[]; deliveryReady?: boolean };
const orderBy = 'ORDER BY study_position NULLS LAST, id COLLATE "C"';
const owner = "payload->>'userId'=$2 AND payload->'userId'=to_jsonb($2::text)";
const courseHistory = "AND payload->>'courseId' IN (SELECT id FROM candidates WHERE route_match)";
const tables = ["users", "courses", "subscriptions", "entitlements",
  "studyRecords", "studyEvents", "adminCatalogueSnapshot"];

function ownedRows(name: "subscriptions" | "entitlements" | "studyRecords" | "studyEvents", filter = "") {
  return `ARRAY(SELECT payload FROM orm_rows WHERE table_name='${name}' AND ${owner} ${filter} ${orderBy}) AS "${name}"`;
}

// Delivered pages need only the matching source's durable activation marker.
// Resolve it in the same snapshot as the course, including an expiry recheck.
function catalogueField(sourceParam?: "$3" | "$4" | "$5") {
  return sourceParam
    ? `EXISTS (SELECT FROM course_delivery_origin WHERE source=${sourceParam} AND ready) AS "deliveryReady"`
    : 'catalogue AS "adminCatalogueSnapshot"';
}

export async function readIndexedCourseView(userId: string, courseKey: string, client?: PoolClient, expiry = true, source?: string) {
  if (!persistenceEnabled() || !validRowKey(userId) || !validRowKey(courseKey)) return undefined;
  // One statement observes course identity, the owner and the course-specific history.
  const sql = `WITH candidates AS MATERIALIZED (${courseCandidates()})
    SELECT row_to_json(v) AS result FROM (
      SELECT ${catalogueField(source ? (expiry ? "$5" : "$4") : undefined)},
        ARRAY(SELECT payload FROM candidates ${orderBy}) AS courses,
        ARRAY(SELECT auth_user_value(u) FROM auth_users u WHERE u.id=$2) AS users,
        ${ownedRows("subscriptions")}, ${ownedRows("entitlements")}, ${ownedRows("studyRecords", courseHistory)}, ${ownedRows("studyEvents", courseHistory)} ${expiry ? dueProjection("$4") : ""}
      FROM product_row_state WHERE auth_ready AND ${rowCoverage(tables)}
    ) v`;
  const params = [requiredMigrations, userId, courseKey];
  if (expiry) params.push(new Date().toISOString());
  if (source) params.push(source);
  type Result = { result: Omit<CourseLearnerView, "orders" | "plans"> };
  const name = source ? "lg_course_delivered_expiry_v1" : "lg_course_expiry_v1";
  const { rows } = client ? await client.query<Result>(sql, params)
    : await query<Result>(sql, params, expiry ? name : undefined);
  const view = rows[0]?.result;
  if (!view) return undefined;
  bindLegacyEntitlements(view);
  // Access and learning history only use the learner's grants/subscriptions.
  return { ...view, plans: [], orders: [] };
}

export async function readCourseView(courseKey: string, userId?: string, source?: string): Promise<CourseLearnerView> {
  if (userId) return await readIndexedCourseView(userId, courseKey, undefined, false, source) ?? ensureProductData();
  if (persistenceEnabled() && validRowKey(courseKey)) {
    const params = [requiredMigrations, courseKey];
    if (source) params.push(source);
    const { rows } = await query<Pick<CourseLearnerView, "courses" | "adminCatalogueSnapshot" | "deliveryReady">>(
      `SELECT ${catalogueField(source ? "$3" : undefined)},
        to_json(ARRAY(SELECT payload FROM (${courseCandidates("$2")}) matches ${orderBy})) AS courses
       FROM product_row_state WHERE ${rowCoverage(["courses", "adminCatalogueSnapshot"])}`,
      params, source ? "lg_course_delivered_v1" : "lg_course_mirror_v1");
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
