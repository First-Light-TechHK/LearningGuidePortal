import type { PoolClient } from "pg";
import { omittedFields, overlayQuotes, pendingQuotes, quoteDeltaLab, type QuoteProbe } from "./quoteDeltaRepository";
import { readStudentAccess, readStudentAccessAudit, unimportedStudentAudit } from "./studentAccessRows";
import { needsLegacySessionRegion, readOrderedSessionRows, readSessionRows, type SessionRows } from "./sessionRead";
import type { ProductData } from "@/contracts/product";
import { productTransaction } from "@/repositories/productTransactionRepository";
import { paymentLease } from "./paymentLease";
import type { CheckoutOrderCheck } from "./checkoutOrders";
import { startPaymentRead, startPaymentWrite, type CheckoutDelta, type PaymentRead, type PaymentReadTiming, type PaymentStep } from "./paymentWriteTiming";
import { readPrivateText } from "@/repositories/readPrivateText";
import { constants as fsConstants } from "fs";
import { open as openFile, unlink } from "fs/promises";
import { atomicWriteJson, ensureDir, systemRoot } from "@/services/fileStore";
import { persistenceEnabled } from "@/services/persistence/config";
import { ensureSchema, getPool, type query } from "@/services/persistence/db";
import { vfsReadText } from "@/services/persistence/vfs";
import { hydrateOrmFromSql } from "@/services/ormRuntime";
import { PRODUCT_TABLES } from "@/services/migrationOrm";
import { withLegacySessionRegion } from "@/services/sessionRegionCompatibility";
import { applyDataMigrations } from "@/services/dataMigrations";
import { ensureNotificationTemplatesInData } from "@/services/notifications/core";
import path from "node:path";
import { defaultData, defaultPaymentSettings } from "@/services/productDefaults";
import { bindLegacyEntitlements } from "@/modules/subscription-management/legacyEntitlements";

export function productDir() { return path.join(systemRoot(), "learning_guide"); }
function productFile() { return path.join(productDir(), "product.json"); }
function productLock() { return `${productFile()}.lock`; }
type ProductReadOptions = { delta?: CheckoutDelta; paymentRead?: PaymentRead; defaultMissingCategories?: boolean; read?: typeof query; orderCheck?: CheckoutOrderCheck };

async function saveData(data: ProductData) {
  await ensureDir(productDir());
  await atomicWriteJson(productFile(), data);
}

export const AUTH_PRODUCT_TABLES = ["auth_users", "auth_sessions", "auth_verification", "auth_password_resets", "auth_changes", "auth_provider_identities"] as const;
const authRows = AUTH_PRODUCT_TABLES.map(table => `SELECT 1 FROM ${table}`).join(" UNION ALL ");

let editQueue = Promise.resolve();

function parseSnapshot(raw: string): ProductData {
  let data: ProductData;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Stored product snapshot is unreadable");
  }
  if (data?.version !== 1 || !Array.isArray(data.users) || !Array.isArray(data.sessions) || !Array.isArray(data.courses)) {
    throw new Error("Stored product snapshot is incomplete");
  }
  return data;
}

// A full save can compact the file and remove revoked session rows in one
// commit. Reading the old file with the new overlay would undo a revocation.
// Ordinary MVCC snapshots do not take a writer lock.
export async function withProductSnapshot<T>(load: (read: typeof query, client: PoolClient) => Promise<T>, existingSchemaOnly = false): Promise<T> {
  if (!existingSchemaOnly) await ensureSchema();
  const client = await getPool().connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const data = await load((text, values) => client.query(text, values), client);
    await client.query("COMMIT");
    return data;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => { discard = true; });
    throw error;
  } finally {
    client.release(discard);
  }
}

export class ProductSnapshotPrerequisite extends Error {
  constructor(message: "PostgreSQL product.json required." | "Apply migration 009 to the empty destination."
    | "Product destination is not empty." | "Restore readback mismatch. Changes rolled back.") {
    super(message);
  }
}

export async function readStoredProduct(read: typeof query, databaseOnly = false): Promise<ProductData> {
  // An external object could change independently of the SQL snapshot.
  const raw = databaseOnly
    ? (await read<{ content: string }>("SELECT content FROM app_files WHERE path='learning_guide/product.json' AND storage='db'")).rows[0]?.content
    : await vfsReadText(systemRoot(), productFile(), read);
  if (raw == null) throw new ProductSnapshotPrerequisite("PostgreSQL product.json required.");
  const data = parseSnapshot(raw);
  if (quoteDeltaLab()) await overlayQuotes(read, data, raw);
  await hydrateOrmFromSql(data as unknown as Record<string, unknown>, { query: read });
  // databaseOnly exports may inspect a pre-cutover database without DDL.
  const { rows: [schema] } = await read<{ available: boolean }>(
    "SELECT to_regclass('student_access_state') IS NOT NULL AS available");
  if (schema?.available) await hydrateStudentAccess(read, data, true);
  return data;
}

/** Read the existing store without running seed or repair writes. */
export async function readPersistedProductSnapshot(options?: { databaseOnly?: boolean }): Promise<ProductData> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  return withProductSnapshot(read => readStoredProduct(read, options?.databaseOnly), options?.databaseOnly);
}

/** Read only the existing viewer. An ambiguous lookup falls back within the
 * same snapshot, without bootstrapping a schema or seeding a product. */
export async function readPersistedSession(tokenHash: string): Promise<SessionRows> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  return withProductSnapshot(async (read, client) => {
    const { rows: [schema] } = await client.query<{ auth_sessions: boolean }>(
      "SELECT to_regclass('auth_sessions') IS NOT NULL AS auth_sessions");
    if (schema?.auth_sessions) {
      const rows = await readSessionRows(tokenHash, { client }) ?? await readOrderedSessionRows(tokenHash, client);
      if (rows) return rows;
    }
    return readStoredProduct(read);
  }, true);
}

/** Resolve only the device list and fill missing historical regions without hydrating the product. */
export async function readSettingsSessionRows(tokenHash: string): Promise<SessionRows | undefined> {
  const rows = await readSessionRows(tokenHash, { settings: true });
  if (!rows?.sessions.some(needsLegacySessionRegion)) return rows;

  // A concurrent logout or snapshot publication must not pair new relations
  // with an old file. Recheck the owner and peers inside the file's snapshot.
  return withProductSnapshot(async (read, client) => {
    const current = await readSessionRows(tokenHash, { settings: true, client });
    if (!current) return undefined;
    const missing = new Set(current.sessions.filter(needsLegacySessionRegion).map(session => session.id));
    if (!missing.size) return current;

    type Session = SessionRows["sessions"][number];
    const { rows: [file] } = await read<{ storage: string; sessions: Session[] | null }>(`
      SELECT f.storage, CASE WHEN doc.version::jsonb='1'::jsonb
        AND json_typeof(doc.users)='array' AND json_typeof(doc.courses)='array'
        AND json_typeof(doc.plans)='array' AND json_typeof(doc.sessions)='array'
        THEN ARRAY(SELECT old::jsonb FROM json_array_elements(doc.sessions) old
          WHERE old->>'id'=ANY($1::text[])) END AS sessions
      FROM app_files f LEFT JOIN LATERAL json_to_record(CASE WHEN f.storage='db' THEN f.content::json END)
        AS doc(version json, users json, courses json, plans json, sessions json) ON true
      WHERE f.path='learning_guide/product.json'`, [[...missing]]);
    if (!file) throw new Error("Stored product snapshot is missing while product rows remain");
    const historical = file.storage === "db" ? file.sessions
      : parseSnapshot(await vfsReadText(systemRoot(), productFile(), read)).sessions;
    if (!historical) throw new Error("Stored product snapshot is incomplete");

    const matches = new Map<string, Session | null>();
    for (const old of historical) {
      if (old && missing.has(old.id)) matches.set(old.id, matches.has(old.id) ? null : old);
    }
    const at = Date.now();
    const sessions = current.sessions.map(session => {
      const old = matches.get(session.id);
      return old ? withLegacySessionRegion(session, old, at) as Session : session;
    });
    return { ...current, sessions };
  });
}

export async function readProductAggregate({ defaultMissingCategories = true, read, delta, orderCheck }: ProductReadOptions = {}, trace?: PaymentReadTiming, probe?: QuoteProbe) {
  // A writer already owns the transaction and its single connection.
  if (!persistenceEnabled()) return loadProductAggregate(defaultMissingCategories, undefined, false, trace);
  if (read) return loadProductAggregate(defaultMissingCategories, read, false, trace, delta, orderCheck, probe);
  return withProductSnapshot(reader => loadProductAggregate(defaultMissingCategories, reader, true, trace, undefined, orderCheck));
}

async function hydrateStudentAccess(read: typeof query, data: ProductData, audit: boolean) {
  const access = await readStudentAccess(read);
  if (!access) return;
  data.featureAccess = access.state;
  // Aggregate writes only append new administrative events. Logical reads
  // still expose the historical events in their original order.
  if (audit) {
    const rows = await readStudentAccessAudit(read);
    const imported = new Set(rows.map(event => event.id));
    data.studentAdminEvents = [...rows, ...(data.studentAdminEvents || []).filter(event => !imported.has(event.id))];
  } else {
    data.studentAdminEvents = await unimportedStudentAudit(read, data.studentAdminEvents ?? []);
  }
}

async function loadProductAggregate(defaultMissingCategories: boolean, read?: typeof query, audit = false, trace?: PaymentReadTiming,
  delta?: CheckoutDelta, orderCheck?: CheckoutOrderCheck, probe?: QuoteProbe) {
  let raw = "";
  try {
    if (read) raw = await vfsReadText(systemRoot(), productFile(), read);
    else await readPrivateText(productFile(), text => { raw = text; });
  } catch (error) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
    // A missing file can coexist with committed rows or uncheckpointed revocations.
    // A new aggregate save must not replace either kind of state.
    if (read) {
      if (quoteDeltaLab()) await pendingQuotes(read); // A pending log requires a live base revision.
      const existing = await read(`
        SELECT 1 FROM orm_rows WHERE table_name = ANY($1::text[]) OR table_name LIKE 'doc:%'
        UNION ALL ${authRows} LIMIT 1`, [PRODUCT_TABLES]);
      if (existing.rows.length) throw new Error("Stored product snapshot is missing while product rows remain");
    }
    const fresh = defaultData();
    if (read) await hydrateStudentAccess(read, fresh, audit);
    return fresh;
  }
  trace?.mark("baseMs");
  trace?.bytes(raw);
  const current = parseSnapshot(raw);
  if (read && quoteDeltaLab()) await overlayQuotes(read, current, raw, probe);
  trace?.mark("parseMs");
  if (!Array.isArray(current.plans)) throw new Error("Stored product snapshot is incomplete");
  if (!current.stripeEvents) current.stripeEvents = [];
  if (!current.verificationTokens) current.verificationTokens = [];
  current.emailBindingTokens ||= [];
  if (!current.passwordResetTokens) current.passwordResetTokens = [];
  if (!current.paymentSettings) current.paymentSettings = defaultPaymentSettings();
  if (!current.orderActivities) current.orderActivities = [];
  if (!current.accounts) current.accounts = [];
  current.catalogueMigrations ||= [];
  current.dataMigrations ||= [];
  current.notificationTemplates ||= [];
  current.notificationBroadcasts ||= [];
  current.notificationLog ||= [];
  const templates = delta && current.notificationTemplates.slice();
  ensureNotificationTemplatesInData(current);
  if (delta && current.notificationTemplates.some((row, i) => row !== templates?.[i])) delta.reason = "templates";
  current.users.forEach((user) => { user.areasOfInterest ||= []; });
  current.courses.forEach((course) => {
    if (defaultMissingCategories) course.category ||= "European Humanities";
    course.thumbnailPath ??= null;
  });
  prepareStoredPlans(current, defaultMissingCategories);
  trace?.mark("prepareMs");
  if (read) {
    await hydrateOrmFromSql(current as unknown as Record<string, unknown>, { query: read }, trace, orderCheck);
    trace?.mark("hydrateMs");
    await hydrateStudentAccess(read, current, audit);
    trace?.mark("accessMs");
  }
  return current;
}

export function prepareStoredPlans(current: Pick<ProductData, "plans">, defaultMissingCategories = true) {
  current.plans.forEach((plan) => {
    if (plan.id.startsWith("epicureanism-pc-")) {
      plan.scope = "course";
      plan.scopeId = plan.courseId;
    } else if (plan.courseId === "*") {
      const hasCategory = Boolean(plan.category || (plan.scopeId && plan.scopeId !== "*"));
      plan.scope ||= !defaultMissingCategories && hasCategory ? "category" : "everything";
      if (defaultMissingCategories || plan.scope !== "category") plan.scopeId ||= "*";
    } else {
      plan.scope ||= "course";
      plan.scopeId ||= plan.courseId;
    }
    if (plan.scope === "category") {
      plan.scopeId ||= plan.category || (defaultMissingCategories ? "European Humanities" : null);
    }
    plan.category ??= plan.scope === "category" ? plan.scopeId : null;
    plan.trialEligible ??= plan.device === "pc";
    plan.aiPoints ??= plan.device === "mobile" ? 0 : plan.scope === "everything" ? 10000 : 1000;
  });
  const seededPlans = defaultData().plans;
  seededPlans.forEach((seededPlan) => {
    if (!current.plans.some((plan) => plan.id === seededPlan.id)) current.plans.push(seededPlan);
  });
}

export async function ensureProductData(options?: ProductReadOptions, probe?: QuoteProbe) {
  const trace = startPaymentRead(options?.paymentRead);
  try {
    const current = await readProductAggregate(options, trace, probe);
    const delta = options?.delta;
    const ledger = delta && current.dataMigrations?.length;
    const catalogue = delta && current.catalogueMigrations?.length;
    const migrations = await applyDataMigrations(current);
    if (delta && (migrations.applied.length || migrations.changes.length || ledger !== current.dataMigrations?.length ||
      catalogue !== current.catalogueMigrations?.length)) delta.reason = "migration";
    trace?.mark("migrationMs");
    const added = ensureNotificationTemplatesInData(current);
    if (delta && delta.reason === "eligible" && (added.length || migrations.sql || migrations.objects)) delta.reason = "templates";
    trace?.mark("templatesMs");
    const legacy = delta && current.entitlements.filter(item => !item.subscriptionId);
    bindLegacyEntitlements(current);
    if (delta && legacy?.some(item => item.subscriptionId)) delta.reason = "legacy";
    trace?.mark("bindingMs");
    trace?.end(true);
    return current;
  } catch (error) {
    trace?.end(false);
    throw error;
  }
}

export async function persistDataMigrations() {
  return editData((data) => applyDataMigrations(data));
}

export async function persistCatalogueMigrations() {
  return persistDataMigrations();
}


async function acquireProductLock() {
  await ensureDir(productDir());
  const started = Date.now();
  for (;;) {
    try {
      return await openFile(productLock(), fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY);
    } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "EEXIST")) throw error;
      if (Date.now() - started > 8000) throw new Error("Could not lock product data.");
      await new Promise(resolve => setTimeout(resolve, 15 + Math.floor(Math.random() * 40)));
    }
  }
}

export async function withProductFileLock<T>(write: () => Promise<T>): Promise<T> {
  // Only acquisition can retry. A mutator or a commit may fail with EEXIST too.
  const lock = await acquireProductLock();
  try {
    return await write();
  } finally {
    try { await lock.close(); }
    finally { await unlink(productLock()); }
  }
}

/** Student Management reads the whole aggregate (list, counts, access) and writes through the same queue and lock. */
export async function readProductData(options?: ProductReadOptions) {
  return ensureProductData(options);
}

// Additional reads needed by a command use the same connection as the
// aggregate. The query capability is valid only while the mutator runs.
type ProductMutation<T> = (data: ProductData, read?: typeof query) => Promise<T> | T;

export async function editProductData<T>(mutator: ProductMutation<T>, shouldSave?: (result: T) => boolean, step?: PaymentStep,
  orderCheck?: CheckoutOrderCheck) {
  return editData(mutator, shouldSave, step, undefined, orderCheck);
}

// Only the two synchronous Checkout mutations can request a reduced checkpoint.
// They never receive the transaction's SQL capability.
export function editCheckoutData<T>(step: "quote" | "attach", mutate: (data: ProductData, allow: () => void) => T,
  orderCheck?: CheckoutOrderCheck) {
  let allowed = false;
  return editData(data => mutate(data, () => { allowed = true; }), undefined, step, () => allowed, orderCheck);
}

async function editData<T>(mutator: ProductMutation<T>, shouldSave?: (result: T) => boolean, step?: PaymentStep,
  checkout?: () => boolean, orderCheck?: CheckoutOrderCheck) {
  const timing = startPaymentWrite(step);
  const transaction = () => productTransaction(async read => {
    const paymentRead = step === "quote" || step === "reserve" || step === "attach" ? step : undefined;
    const delta: CheckoutDelta | undefined = read && checkout ? {
      reason: "eligible", checkMs: 0, skippedRows: 0, skippedBytes: 0, submittedRows: 0, submittedBytes: 0, batches: 0,
    } : undefined;
    const probe: QuoteProbe | undefined = read && step === "quote" && orderCheck && checkout && quoteDeltaLab() ? {} : undefined;
    const data = await ensureProductData({ read, paymentRead, delta, orderCheck }, probe);
    if (probe) probe.omitted = omittedFields(data);
    await paymentLease.getStore()?.(read);
    timing?.mark("aggregateReadMs");
    const result = await mutator(data, read);
    timing?.mark("mutationMs");
    if (delta && !checkout?.()) delta.reason = "scope";
    if (delta && step === "attach" && orderCheck) delta.attachment = {
      mode: "full", reason: delta.reason === "eligible" && orderCheck.persistence === "local" ? "coverage" : "scope",
      eligibilityMs: orderCheck.eligibilityMs ?? 0,
      orderCheckMs: 0, orderWriteMs: 0, otherOrderTouchMs: 0, payloadBytes: 0, touched: 0,
    };
    return { data, result, changed: shouldSave?.(result), delta, probe,
      attachment: step === "attach" && delta?.reason === "eligible" ? orderCheck?.before : undefined };
  }, saveData, timing);
  // PostgreSQL serialises across processes through its transaction advisory lock.
  // Only filesystem storage needs the local lock file and its local directory.
  const operation = editQueue.then(() => {
    timing?.mark("queueWaitMs");
    return persistenceEnabled() ? transaction() : withProductFileLock(transaction);
  });
  editQueue = operation.then(() => undefined, () => undefined);
  if (timing) void operation.then(result => timing.end(true, result), () => timing.end(false));
  return operation;
}
