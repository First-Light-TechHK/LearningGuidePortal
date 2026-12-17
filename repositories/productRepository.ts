import { projectPrepaidPeriods } from "@/modules/payment/prepaidPeriods";
import type { ProductData } from "@/contracts/product";
import { productTransaction } from "@/repositories/productTransactionRepository";
import { constants as fsConstants } from "fs";
import { open as openFile, unlink } from "fs/promises";
import { atomicWriteJson, ensureDir, readText, systemRoot } from "@/services/fileStore";
import { persistenceEnabled } from "@/services/persistence/config";
import { query } from "@/services/persistence/db";
import { vfsReadText } from "@/services/persistence/vfs";
import { hydrateOrmFromSql } from "@/services/ormRuntime";
import { applyDataMigrations } from "@/services/dataMigrations";
import { ensureNotificationTemplatesInData } from "@/services/notifications/core";
import path from "node:path";
import { defaultData, defaultPaymentSettings } from "@/services/productDefaults";
import { bindLegacyEntitlements } from "@/modules/subscription-management/legacyEntitlements";

export function productDir() { return path.join(systemRoot(), "learning_guide"); }
function productFile() { return path.join(productDir(), "product.json"); }
function productLock() { return `${productFile()}.lock`; }
type ProductReadOptions = { defaultMissingCategories?: boolean };

async function saveData(data: ProductData) {
  await ensureDir(productDir());
  await atomicWriteJson(productFile(), data);
}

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

/** Read the existing store without running seed or repair writes. */
export async function readPersistedProductSnapshot(execute = query): Promise<ProductData> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  const data = parseSnapshot(await vfsReadText(systemRoot(), productFile(), execute));
  await hydrateOrmFromSql(data as unknown as Record<string, unknown>, { query: execute });
  return data;
}

export async function readProductAggregate({ defaultMissingCategories = true }: ProductReadOptions = {}) {
  let raw: string;
  try {
    raw = await readText(productFile());
  } catch (error) {
    // Only a missing snapshot is a cold start. The first successful command
    // persists defaults under the write lock, never a query or a failed command.
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return defaultData();
    throw error;
  }
  const current = parseSnapshot(raw);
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
  ensureNotificationTemplatesInData(current);
  current.users.forEach((user) => { user.areasOfInterest ||= []; });
  current.courses.forEach((course) => {
    if (defaultMissingCategories) course.category ||= "European Humanities";
    course.thumbnailPath ??= null;
  });
  prepareStoredPlans(current, defaultMissingCategories);
  if (persistenceEnabled()) {
    await hydrateOrmFromSql(current as unknown as Record<string, unknown>, {
      query: async (text, values) => query(text, values),
    });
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

export async function ensureProductData(options?: ProductReadOptions) {
  const current = await readProductAggregate(options);
  await applyDataMigrations(current);
  ensureNotificationTemplatesInData(current);
  bindLegacyEntitlements(current);
  projectPrepaidPeriods(current);
  return current;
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

async function withProductFileLock<T>(write: () => Promise<T>): Promise<T> {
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

export async function editProductData<T>(mutator: (data: ProductData) => Promise<T> | T) {
  return editData(mutator);
}

async function editData<T>(mutator: (data: ProductData) => Promise<T> | T) {
  const transaction = () => productTransaction(async () => {
    const data = await ensureProductData();
    const result = await mutator(data);
    return { data, result };
  }, saveData);
  // PostgreSQL serialises across processes through its transaction advisory lock.
  // Only filesystem storage needs the local lock file and its local directory.
  const operation = editQueue.then(() => persistenceEnabled() ? transaction() : withProductFileLock(transaction));
  editQueue = operation.then(() => undefined, () => undefined);
  return operation;
}
