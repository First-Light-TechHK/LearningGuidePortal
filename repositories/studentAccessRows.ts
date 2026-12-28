import type { PoolClient } from "pg";
import type { FeatureAccessState, ProductData, StudentAdminEvent } from "@/contracts/product";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { exclusiveProductTransaction, productRowTransaction, validRowKey } from "./productRowTransaction";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

type AccessSource = Pick<ProductData, "featureAccess" | "studentAdminEvents">;
type AccessView = { data: ProductData; revision: string | null };
type Read = typeof query;
const stateProjection = (userFilter: string) => `jsonb_build_object(
  'version',s.version,
  'globals',ARRAY(SELECT jsonb_build_object('feature',feature,'enabled',enabled,'emergencyOff',emergency_off,'updated',updated)
    FROM student_access_globals ORDER BY feature),
  'overrides',ARRAY(SELECT jsonb_build_object('userId',user_id,'feature',feature,'value',value,'reason',reason,'updated',updated)
    FROM student_access_overrides ${userFilter} ORDER BY user_id,feature))`;

export async function readStudentAccess(read: Read = query, userId?: string) {
  if (!persistenceEnabled()) return undefined;
  const { rows: [row] } = await read<{ state: FeatureAccessState; revision: string | null }>(`
    SELECT ${stateProjection("WHERE $1::text IS NULL OR user_id=$1")} AS state,
      (SELECT revision::text FROM student_access_user_versions WHERE user_id=$1) AS revision
    FROM student_access_state s`, [userId ?? null]);
  return row;
}

export async function hasStudentAccess(read: Read = query) {
  return (await read("SELECT 1 FROM student_access_state")).rows.length > 0;
}

export async function readStudentAccessAudit(read: Read) {
  const { rows } = await read<StudentAdminEvent>(`SELECT id,user_id AS "userId",action,actor,
    before_value AS "before",after_value AS "after",reason,reference,created_at AS "createdAt"
    FROM student_access_audit ORDER BY ordinal`);
  return rows;
}

// A prior binary could append to the legacy list after activation. Preserve
// those distinct historical events at the next exclusive checkpoint. A stale
// copy must never overwrite a record that is already owned by 064.
export async function unimportedStudentAudit(read: Read, history: StudentAdminEvent[]) {
  if (!history.length) return [];
  const { rows } = await read<{ id: string }>(
    "SELECT id FROM student_access_audit WHERE id=ANY($1::text[])", [history.map(event => event.id)]);
  const present = new Set(rows.map(row => row.id));
  return history.filter(event => !present.has(event.id));
}

export async function appendStudentAccessAudit(read: Read, events: StudentAdminEvent[]) {
  if (!events.length) return;
  await read(`INSERT INTO student_access_audit(id,user_id,action,actor,before_value,after_value,reason,reference,created_at)
    SELECT item->>'id', item->>'userId', item->>'action', item->'actor', item->'before', item->'after',
      item->>'reason', item->>'reference', item->>'createdAt'
    FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY AS batch(item, ordinal) ORDER BY ordinal`, [JSON.stringify(events)]);
}

async function writeGlobals(read: Read, globals: FeatureAccessState["globals"]) {
  if (!globals.length) return;
  await read(`INSERT INTO student_access_globals(feature,enabled,emergency_off,updated)
    SELECT feature,enabled,"emergencyOff",updated
    FROM jsonb_to_recordset($1::jsonb) AS t(feature text,enabled boolean,"emergencyOff" jsonb,updated jsonb)
    ON CONFLICT (feature) DO UPDATE SET enabled=EXCLUDED.enabled,
      emergency_off=EXCLUDED.emergency_off,updated=EXCLUDED.updated`, [JSON.stringify(globals)]);
}

async function writeOverrides(read: Read, overrides: FeatureAccessState["overrides"]) {
  if (!overrides.length) return;
  await read(`INSERT INTO student_access_overrides(user_id,feature,value,reason,updated)
    SELECT "userId",feature,value,reason,updated
    FROM jsonb_to_recordset($1::jsonb) AS t("userId" text,feature text,value text,reason text,updated jsonb)
    ON CONFLICT (user_id,feature) DO UPDATE SET value=EXCLUDED.value,reason=EXCLUDED.reason,updated=EXCLUDED.updated`,
  [JSON.stringify(overrides)]);
}

function clientRead(client: PoolClient): Read {
  return (text, values) => client.query(text, values);
}

// The caller holds the exclusive barrier and has verified an empty target.
export async function importStudentAccess(read: Read, data: AccessSource) {
  const legacy = data.featureAccess ?? { globals: [], overrides: [], version: 0 };
  await writeGlobals(read, legacy.globals);
  await writeOverrides(read, legacy.overrides);
  await appendStudentAccessAudit(read, data.studentAdminEvents ?? []);
  await read("INSERT INTO student_access_state(version) VALUES ($1)", [legacy.version]);
}

// Import the old snapshot exactly once, while legacy writers are excluded.
// Keep the unmodified historical JSON until the next ordinary checkpoint.
export async function activateStudentAccess(load: (read: Read) => Promise<AccessSource>) {
  if (!persistenceEnabled() || await hasStudentAccess()) return;
  await exclusiveProductTransaction(async client => {
    const read = clientRead(client);
    if (await hasStudentAccess(read)) return true;
    await importStudentAccess(read, await load(read));
    return true;
  });
}

async function readStudentScope(userId: string, read: Read = query, details: boolean): Promise<AccessView | undefined> {
  if (!persistenceEnabled() || !validRowKey(userId)) return undefined;
  const tables = details ? ["users", "subscriptions", "plans", "accounts", "orders", "courses"]
    : ["users", "subscriptions", "plans"];
  const account = details ? "auth_user_value(u)" :
    "jsonb_build_object('id',u.id,'status',u.status,'deactivatedAt',u.extra->'deactivatedAt')";
  const detailColumns = details ? `,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='accounts' AND payload->>'userId'=$2 ORDER BY id COLLATE "C") AS accounts,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='orders' AND payload->>'userId'=$2 ORDER BY study_position NULLS LAST,id COLLATE "C") AS orders,
      ARRAY(SELECT payload FROM orm_rows c WHERE c.table_name='courses' AND c.id IN
        (SELECT COALESCE(NULLIF(payload->>'scopeId',''),payload->>'courseId') FROM subscriptions)) AS courses` : "";
  const { rows: [row] } = await read<{
    data: Pick<ProductData, "users" | "plans" | "subscriptions"> & Partial<Pick<ProductData, "accounts" | "orders" | "courses">>;
    state: FeatureAccessState; revision: string | null;
  }>(`WITH subscriptions AS MATERIALIZED (
    SELECT payload FROM orm_rows WHERE table_name='subscriptions' AND payload->>'userId'=$2
    ORDER BY study_position NULLS LAST,id COLLATE "C"
  ) SELECT ${stateProjection("WHERE user_id=$2")} AS state,
    (SELECT revision::text FROM student_access_user_versions WHERE user_id=$2) AS revision,
    (SELECT row_to_json(x) FROM (
      SELECT ARRAY(SELECT ${account} FROM auth_users u WHERE u.id=$2) AS users,
        ARRAY(SELECT payload FROM subscriptions) AS subscriptions,
        ARRAY(SELECT payload FROM orm_rows WHERE table_name='plans' ORDER BY study_position NULLS LAST,id COLLATE "C") AS plans ${detailColumns}
    ) x) AS data
    FROM (SELECT version FROM student_access_state) s CROSS JOIN product_row_state WHERE auth_ready AND ${rowCoverage(tables)}`,
  [requiredMigrations,userId]);
  return row ? { revision:row.revision, data:{ ...defaultData(), ...row.data, featureAccess:row.state, studentAdminEvents:[] } } : undefined;
}

export function readStudentFeatureRows(userId: string, details = false) {
  return readStudentScope(userId, query, details);
}

export function changeStudentOverrides<T>(userId: string, keys: string[],
  load: (read: Read) => Promise<ProductData>,
  apply: (data: ProductData, version: string | null) => (revision: string | null) => T) {
  return productRowTransaction("user", userId, async client => {
    const read = clientRead(client);
    const scoped = await readStudentScope(userId, read, true);
    const data = scoped?.data ?? await load(read);
    const revision = scoped ? scoped.revision : (await readStudentAccess(read, userId))?.revision ?? null;
    data.studentAdminEvents = [];
    const result = apply(data, revision);
    const events = data.studentAdminEvents;
    if (!events.length) return result(revision);
    const touched = keys.filter(key => events.some(event => (event.after as { feature: string }).feature === key));
    const rows = data.featureAccess!.overrides.filter(row => row.userId === userId && touched.includes(row.feature));
    const removed = touched.filter(key => !rows.some(row => row.feature === key));
    if (removed.length) {
      await read("DELETE FROM student_access_overrides WHERE user_id=$1 AND feature=ANY($2::text[])", [userId, removed]);
    }
    await writeOverrides(read, rows);
    const { rows: [next] } = await read<{ revision: string }>(`INSERT INTO student_access_user_versions(user_id,revision) VALUES ($1,1)
      ON CONFLICT (user_id) DO UPDATE SET revision=student_access_user_versions.revision+1 RETURNING revision::text`, [userId]);
    await appendStudentAccessAudit(read, events);
    return result(next.revision);
  });
}

export function recordStudentAuditRows<T>(userId: string, load: (read: Read) => Promise<ProductData>,
  apply: (data: ProductData, revision: string | null) => T) {
  return productRowTransaction("user", userId, async client => {
    const read = clientRead(client);
    const scoped = await readStudentScope(userId, read, true);
    const data = scoped?.data ?? await load(read);
    const revision = scoped ? scoped.revision : (await readStudentAccess(read, userId))?.revision ?? null;
    data.studentAdminEvents = [];
    const result = apply(data, revision);
    await appendStudentAccessAudit(read, data.studentAdminEvents);
    return result;
  });
}

export async function readStudentSettingsRows(read: Read = query): Promise<ProductData | undefined> {
  if (!persistenceEnabled()) return undefined;
  const { rows: [row] } = await read<Pick<ProductData, "users" | "plans" | "subscriptions" | "featureAccess">>(`
    WITH learners AS MATERIALIZED (
      SELECT id, jsonb_build_object('id',id,'role',role,'status',status,
        'deactivatedAt',extra->'deactivatedAt','mergedIntoUserId',extra->'mergedIntoUserId') AS account
      FROM auth_users WHERE role='student' AND status='active'
    ) SELECT ${stateProjection("")} AS "featureAccess",
      ARRAY(SELECT account FROM learners) AS users,
      ARRAY(SELECT payload FROM orm_rows WHERE table_name='plans' ORDER BY study_position NULLS LAST,id COLLATE "C") AS plans,
      ARRAY(SELECT n.payload FROM orm_rows n JOIN learners u ON n.payload->>'userId'=u.id
        WHERE n.table_name='subscriptions' AND n.payload->>'state' IN ('active','cancel_at_period_end','grace')) AS subscriptions
    FROM (SELECT version FROM student_access_state) s CROSS JOIN product_row_state
    WHERE auth_ready AND ${rowCoverage(["users", "subscriptions", "plans"])}`, [requiredMigrations]);
  return row ? { ...defaultData(), ...row } : undefined;
}

export function changeStudentGlobals<T>(load: (read: Read) => Promise<ProductData>, apply: (data: ProductData) => T) {
  return productRowTransaction("user", "student-access:settings", async client => {
    const read = clientRead(client);
    // Only global writes need an all-learner projection, to return the
    // existing counts. Serialize global version checks, not individual saves.
    const data = await readStudentSettingsRows(read) ?? await load(read);
    data.studentAdminEvents = [];
    const result = apply(data);
    const events = data.studentAdminEvents;
    if (!events.length) return result;
    const changed = new Set(events.map(event => (event.after as { feature: string }).feature));
    await writeGlobals(read, data.featureAccess!.globals.filter(row => changed.has(row.feature)));
    await read("UPDATE student_access_state SET version=$1", [data.featureAccess!.version]);
    await appendStudentAccessAudit(read, events);
    return result;
  });
}
