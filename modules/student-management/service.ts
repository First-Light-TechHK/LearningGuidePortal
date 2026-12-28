// Student Management application service (PRD sections 3 to 8). Business rules only: Route Handlers parse and
// authorise, repositories handle persistence, and featureAccess.ts decides access. Administrative changes
// record the acting Backoffice staff member in studentAdminEvents.
import { createHash, randomBytes } from "node:crypto";
import { countryRegionLabel } from "@/lib/settingsCountries";
import {
  FEATURE_KEYS,
  StudentProblem,
  type EmergencyInput,
  type EmailVerification,
  type FeatureKey,
  type FeatureSettingsInput,
  type FeatureSettingsResponse,
  type MyFeaturesResponse,
  type OverridesInput,
  type SignInMethod,
  type StaffActor,
  type StudentActionInput,
  type StudentActionResponse,
  type StudentDetails,
  type StudentListItem,
  type StudentListQuery,
  type StudentListResponse,
  type StudentSubscription,
} from "@/contracts/student-management";
import { emailDeliveryConfigured, sendPasswordResetEmail, sendVerificationEmail, sendHelpdeskUpdateEmail } from "@/services/emailService";
import { withPlanAiPoints } from "@/services/planAiPoints";
import {
  editProductData,
  prepareVerificationEmail,
  issuePasswordResetToken,
  readProductData,
  type ProductData,
  type ProductPlan,
  type ProductSubscription,
  type ProductUser,
  type StaffRecord,
} from "@/services/productStore";
import { publicAppOrigin } from "@/services/runtimeConfig";
import type { StudentAdminEvent } from "@/contracts/product";
import { writeStudentEmailCorrection } from "@/repositories/studentEmailCorrectionRows";
import { persistenceEnabled } from "@/services/persistence/config";
import type { query } from "@/services/persistence/db";
import {
  activateStudentAccess, changeStudentGlobals, changeStudentOverrides, readStudentAccess, readStudentFeatureRows, readStudentSettingsRows, recordStudentAuditRows,
} from "@/repositories/studentAccessRows";
import { readStudentListRows, studentListOrder, type StudentListOverride, type StudentListUser } from "@/repositories/studentListRows";
import { decideAll, decideFeature, FEATURE_CATALOGUE, featureState, globalSetting, hasAiTutor, isCurrentSubscription, overrideFor } from "./featureAccess";

/**
 * Side effects of an account action outside the product aggregate (review
 * 2026-11-03 M3): a deactivated learner leaves every Study Group room now.
 * Loaded on first use so this module never pulls the Study Group runtime in;
 * tests replace the hook.
 */
export const studentManagementHooks = {
  evictFromLiveSessions: async (userId: string): Promise<void> => {
    const { studyGroupService } = await import("@/modules/group-study/runtime");
    await studyGroupService().evictUser({ userId });
  },
  /**
   * Single dispatch point for mail this module sends. The default hands the
   * send straight to emailService; tests replace it to hold or fail a delivery
   * without touching SMTP (BUG-0358/0359).
   */
  sendEmail: async (send: () => Promise<unknown>): Promise<unknown> => send()
};

/**
 * isFeatureEnabled is on the hot path (every Helpdesk assistant request):
 * File-backed deployments keep the existing short learner cache. PostgreSQL
 * callers now read the keyed source for every request so changes committed by
 * another instance take effect immediately.
 */
export const FEATURE_CACHE_MS = 5_000;
const featureCache = new Map<string, { at: number; value: MyFeaturesResponse }>();
// Bumped by every clear: a read that began before a clear stores nothing
// (it may have read the aggregate before the write that cleared landed), so a
// stale decision can never outlive the write by the cache window (review B
// 2026-11-03 of L3). Writes clear before and after the aggregate write.
let featureGeneration = 0;
export function clearFeatureCache(userId?: string) {
  featureGeneration += 1;
  if (userId === undefined) featureCache.clear();
  else featureCache.delete(userId);
}

/** A write that changes feature state: the cache is cleared before and after it, whatever its outcome. */
async function clearingFeatureCache<T>(userId: string | undefined, write: () => Promise<T>): Promise<T> {
  clearFeatureCache(userId);
  try {
    return await write();
  } finally {
    clearFeatureCache(userId);
  }
}

const ALL_COURSES = "All courses";

/** Learning accounts only: staff accounts and records merged into another account are not students (PRD 3.2). */
export function isLearner(user: ProductUser) {
  return (user.role ?? "student") === "student" && user.status !== "disabled" && !user.mergedIntoUserId;
}

function accountStatus(user: Pick<ProductUser, "deactivatedAt">) {
  return user.deactivatedAt ? "inactive" as const : "active" as const;
}

function emailVerification(user: Pick<ProductUser, "emailVerifiedAt" | "emailExemption">): EmailVerification {
  if (!user.emailVerifiedAt) return "pending";
  return user.emailExemption ? "admin_exempt" : "verified";
}

function stamp(record: StaffRecord | null | undefined) {
  return record ? { at: record.at, byName: record.byName } : null;
}

function staffRecord(actor: StaffActor): StaffRecord {
  return { at: new Date().toISOString(), byId: actor.id, byName: actor.name };
}

type NewStudentAdminEvent = {
  userId: string | null;
  action: string;
  actor: StaffActor;
  before: unknown;
  after: unknown;
  reason?: string | null;
  reference?: string | null;
};

function makeStudentAdminEvent(event: NewStudentAdminEvent, createdAt = new Date().toISOString()): StudentAdminEvent {
  return {
    id: `sme_${Date.now()}_${randomBytes(4).toString("hex")}`,
    userId: event.userId,
    action: event.action,
    actor: { id: event.actor.id, name: event.actor.name, role: event.actor.role },
    before: event.before ?? null,
    after: event.after ?? null,
    reason: event.reason ?? null,
    reference: event.reference ?? null,
    createdAt,
  };
}

function recordEvent(data: ProductData, event: NewStudentAdminEvent) {
  (data.studentAdminEvents ||= []).push(makeStudentAdminEvent(event));
}

function findLearner(data: ProductData, userId: string) {
  const user = data.users.find((item) => item.id === userId);
  if (!user || !isLearner(user)) throw new StudentProblem("not_found", "No such student.");
  return user;
}

function subscriptionLabel(courses: readonly Pick<ProductData["courses"][number], "id" | "title">[], subscription: ProductSubscription, plan: ProductPlan | undefined) {
  const scope = subscription.scope || plan?.scope || (subscription.courseId === "*" ? "everything" : "course");
  if (scope === "everything") return ALL_COURSES;
  if (scope === "category") return subscription.scopeId || plan?.category || plan?.name || "Category";
  const courseId = subscription.scopeId || subscription.courseId;
  return courses.find((course) => course.id === courseId)?.title || plan?.name || courseId;
}

function orderFor(data: ProductData, subscription: ProductSubscription) {
  const paid = data.orders.filter((order) => order.userId === subscription.userId && (order.status === "paid" || order.status === "refunded"));
  const byStripe = subscription.stripeSubscriptionId ? paid.filter((order) => order.stripeSubscriptionId === subscription.stripeSubscriptionId) : [];
  const candidates = byStripe.length ? byStripe : paid.filter((order) => order.planId === subscription.planId && Date.parse(order.createdAt) <= Date.parse(subscription.validFrom) + 86_400_000);
  return candidates.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id ?? null;
}

function subscriptionsOf(data: ProductData, userId: string, plans: ProductPlan[], at: number): StudentSubscription[] {
  return data.subscriptions
    .filter((item) => item.userId === userId)
    .map((item) => {
      const plan = plans.find((candidate) => candidate.id === item.planId);
      const current = isCurrentSubscription(item, at);
      return {
        id: item.id,
        label: subscriptionLabel(data.courses, item, plan),
        scope: (item.scope || plan?.scope || (item.courseId === "*" ? "everything" : "course")) as StudentSubscription["scope"],
        device: item.device || plan?.device || "pc",
        source: item.source,
        state: current || item.state === "expired" || item.state === "trial_canceled" ? item.state : "expired",
        current,
        aiTutor: (plan?.aiPoints ?? 0) > 0,
        validFrom: item.validFrom,
        validTo: item.validTo,
        graceEndsAt: item.graceEndsAt ?? null,
        renews: current && item.state === "active" && !item.cancelAtPeriodEnd,
        orderId: orderFor(data, item),
      } satisfies StudentSubscription;
    })
    // Current plans first (soonest end last within them), then ended ones, newest first.
    .sort((a, b) => Number(b.current) - Number(a.current) || b.validTo.localeCompare(a.validTo));
}

function specialAccessOf(overrides: readonly StudentListOverride[], userId: string) {
  return overrides
    .filter((item) => item.userId === userId && (FEATURE_KEYS as readonly string[]).includes(item.feature))
    .sort((a, b) => FEATURE_KEYS.indexOf(a.feature as FeatureKey) - FEATURE_KEYS.indexOf(b.feature as FeatureKey))
    .map((item) => ({ feature: item.feature as FeatureKey, value: item.value }));
}

function overridesVersion(data: ProductData, userId: string, revision?: string | null) {
  if (revision) return `row-${revision}`;
  const rows = featureState(data).overrides.filter((item) => item.userId === userId).map((item) => [item.feature, item.value, item.updated.at]).sort();
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex").slice(0, 16);
}

function signInMethods(data: ProductData, user: ProductUser): SignInMethod[] {
  const methods: SignInMethod[] = [];
  if (user.passwordHash) methods.push("email");
  for (const provider of ["google", "wechat"] as const) if (data.accounts.some((account) => account.userId === user.id && account.provider === provider)) methods.push(provider);
  return methods;
}

function passwordLink(user: ProductUser): StudentDetails["passwordLink"] {
  if (user.deactivatedAt) return { available: false, blockedBy: "inactive" };
  if (!user.email) return { available: false, blockedBy: "no_email" };
  if (!user.emailVerifiedAt) return { available: false, blockedBy: "email_unverified" };
  return { available: true, kind: user.passwordHash ? "reset" : "setup" };
}

function details(data: ProductData, user: ProductUser, at = Date.now(), revision?: string | null): StudentDetails {
  const plans = withPlanAiPoints(data.plans);
  return {
    id: user.id,
    name: user.nickname,
    email: user.email,
    accountStatus: accountStatus(user),
    deactivation: user.deactivatedAt && user.deactivation ? { at: user.deactivation.at, byName: user.deactivation.byName, reason: user.deactivation.reason } : null,
    emailVerification: emailVerification(user),
    emailExemption: user.emailVerifiedAt && user.emailExemption ? { at: user.emailExemption.at, byName: user.emailExemption.byName, reference: user.emailExemption.reference } : null,
    emailChange: user.emailChange ? { at: user.emailChange.at, byName: user.emailChange.byName, reference: user.emailChange.reference } : null,
    registeredAt: user.createdAt,
    profile: { country: user.country ? countryRegionLabel(user.country, "en-GB") : null, ageRange: user.ageRange || null, education: user.education || null, interests: user.areasOfInterest || [], language: user.locale === "zh-CN" ? "zh-CN" : "en-GB" },
    signInMethods: signInMethods(data, user),
    hasPassword: Boolean(user.passwordHash),
    subscriptions: subscriptionsOf(data, user.id, plans, at),
    features: decideAll(data, user, at).map(({ feature, override, enabled, reason }) => ({ feature, override, enabled, reason })),
    overridesVersion: overridesVersion(data, user.id, revision),
    passwordLink: passwordLink(user),
  };
}

// ------------------------------------------------------------------ list

function matchesSubscription(data: ProductData, userId: string, filter: StudentListQuery["subscription"], at: number) {
  if (!filter) return true;
  const current = data.subscriptions.filter((item) => item.userId === userId && isCurrentSubscription(item, at));
  if (filter === "none") return current.length === 0;
  if (filter === "current") return current.length > 0;
  if (filter === "grace") return current.some((item) => item.state === "grace");
  return current.some((item) => item.state === "cancel_at_period_end" || item.cancelAtPeriodEnd);
}

function listItem(data: Pick<ProductData, "subscriptions" | "plans"> & {
  courses: readonly Pick<ProductData["courses"][number], "id" | "title">[];
  overrides: readonly StudentListOverride[];
}, user: StudentListUser, at: number): StudentListItem {
  const current = data.subscriptions
    .filter((item) => item.userId === user.id && isCurrentSubscription(item, at))
    .sort((a, b) => b.validTo.localeCompare(a.validTo));
  const first = current[0];
  const plan = first && data.plans.find((candidate) => candidate.id === first.planId);
  return {
    id: user.id,
    name: user.nickname,
    email: user.email,
    accountStatus: accountStatus(user),
    emailVerification: emailVerification(user),
    subscription: { count: current.length, label: first ? subscriptionLabel(data.courses, first, plan) : null, state: first?.state ?? null },
    specialAccess: specialAccessOf(data.overrides, user.id),
    registeredAt: user.createdAt,
  };
}

export async function listStudents(query: StudentListQuery, at = Date.now()): Promise<StudentListResponse> {
  const rows = await readStudentListRows(query, at);
  if (rows) {
    const { data, total, counts } = rows;
    return { items: data ? data.users.map((user) => listItem(data, user, at)) : [], total, page: query.page, pageSize: query.pageSize, counts };
  }
  const data = await readProductData();
  const view = { subscriptions: data.subscriptions, plans: data.plans, courses: data.courses, overrides: featureState(data).overrides };
  const learners = data.users.filter(isLearner);
  const counts = { total: learners.length, active: learners.filter((user) => !user.deactivatedAt).length, inactive: learners.filter((user) => user.deactivatedAt).length };
  const needle = query.q?.toLowerCase();
  const filtered = learners.filter((user) => {
    if (needle && !(user.nickname.toLowerCase().includes(needle) || (user.email || "").includes(needle) || user.id.toLowerCase() === needle)) return false;
    if (query.status && accountStatus(user) !== query.status) return false;
    if (!matchesSubscription(data, user.id, query.subscription, at)) return false;
    if (query.special) {
      const special = specialAccessOf(view.overrides, user.id);
      if (query.special === "none" && special.length) return false;
      if (query.special === "any" && !special.length) return false;
      if (query.special !== "none" && query.special !== "any" && !special.some((item) => item.feature === query.special)) return false;
    }
    return true;
  });
  // Latest registration first; the id keeps the order stable between pages (PRD 3.1).
  filtered.sort(studentListOrder);
  const start = (query.page - 1) * query.pageSize;
  return { items: filtered.slice(start, start + query.pageSize).map((user) => listItem(view, user, at)), total: filtered.length, page: query.page, pageSize: query.pageSize, counts };
}

const loadAccessProduct = (read: typeof query) => readProductData({ read });

async function detailAfterAccountWrite(data: ProductData, user: ProductUser, read?: typeof query) {
  const rows = read ? await readStudentAccess(read, user.id) : undefined;
  return details(data, user, undefined, rows?.revision);
}

export async function getStudent(userId: string): Promise<StudentDetails> {
  const scoped = await readStudentFeatureRows(userId, true);
  if (scoped) return details(scoped.data, findLearner(scoped.data, userId), undefined, scoped.revision);
  const data = await readProductData();
  const access = await readStudentAccess(undefined, userId);
  if (access) data.featureAccess = access.state;
  return details(data, findLearner(data, userId), undefined, access?.revision);
}

// ------------------------------------------------------------------ individual overrides (PRD 6.2, 6.4)

export async function saveOverrides(userId: string, input: OverridesInput): Promise<StudentDetails> {
  const apply = (data: ProductData, revision: string | null) => {
    const user = findLearner(data, userId);
    if (user.deactivatedAt) throw new StudentProblem("account_inactive", "Reactivate the account before changing its access.");
    if (overridesVersion(data, userId, revision) !== input.expectedVersion) throw new StudentProblem("version_conflict", "Someone else changed this student's access. Reload to see the latest.");
    const state = (data.featureAccess ||= { globals: [], overrides: [], version: 0 });
    for (const feature of FEATURE_KEYS) {
      const next = input.overrides[feature];
      if (next === undefined) continue;
      const before = overrideFor(data, userId, feature);
      if (before === next) continue;
      state.overrides = state.overrides.filter((item) => !(item.userId === userId && item.feature === feature));
      if (next !== "default") state.overrides.push({ userId, feature, value: next, reason: input.reason, updated: staffRecord(input.actor) });
      recordEvent(data, { userId, action: "feature_override.changed", actor: input.actor, before: { feature, value: before }, after: { feature, value: next }, reason: input.reason });
    }
    return (next: string | null) => details(data, user, undefined, next);
  };
  return clearingFeatureCache(userId, async () => {
    if (!persistenceEnabled()) return editProductData(data => apply(data, null)(null));
    await activateStudentAccess(loadAccessProduct);
    const result = await changeStudentOverrides(userId, Object.keys(input.overrides), loadAccessProduct, apply);
    if (!result) throw new StudentProblem("not_found", "No such student.");
    return result;
  });
}

// ------------------------------------------------------------------ account actions (PRD 4.2, 5)

function emailUnavailable(): never {
  throw new StudentProblem("email_unavailable", "Email delivery is not configured in this environment.");
}

/**
 * BUG-0358/0359: SMTP can take 20s while the Backoffice abandons the request at
 * 8s. State changes and token issuing finish before the response; mail waits at
 * most this long, then the response says "pending" and delivery continues.
 */
export const EMAIL_SEND_BUDGET_MS = 4_000;

type EmailSendResult = { sent: boolean } | { sent: null; pending: true };

function logStudentEmail(event: string, detail: Record<string, unknown>) {
  console.info(JSON.stringify({ type: "student_management", event, ...detail }));
}

/** Never rejects: a failed delivery is a result, and its outcome is logged exactly once. */
function observeEmail(send: () => Promise<unknown>, action: string, userId: string): Promise<boolean> {
  return (async () => {
    let ok = false;
    try { await studentManagementHooks.sendEmail(send); ok = true; } catch { ok = false; }
    logStudentEmail("email.send", { action, userId, ok });
    return ok;
  })();
}

/** Bounded wait: settled mail reports sent true/false, a slower send reports pending and keeps running. */
async function boundedEmailSend(send: () => Promise<unknown>, action: string, userId: string): Promise<EmailSendResult> {
  const delivery = observeEmail(send, action, userId);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), EMAIL_SEND_BUDGET_MS); });
  try {
    const result = await Promise.race([delivery, expired]);
    return result === "timeout" ? { sent: null, pending: true } : { sent: result };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cooldown(error: unknown): never {
  if (error instanceof Error && (error.message.startsWith("VERIFICATION_COOLDOWN") || error.message === "VERIFICATION_DAILY_LIMIT" || error.message.startsWith("Please wait"))) {
    throw new StudentProblem("rate_limited", "A link was sent moments ago. Wait a minute before sending another.");
  }
  throw error;
}

function verifyUrl(origin: string, locale: string, token: string) {
  return `${origin}/${locale}/portal/verify-email?token=${encodeURIComponent(token)}`;
}

type EmailCorrection = Extract<StudentActionInput, { action: "change_email" }>;

function emailTaken() {
  return new StudentProblem("email_taken", "This email belongs to another account. Use the account recovery process.", "email");
}

function prepareEmailCorrection(current: ProductUser | null, occupied: boolean, input: EmailCorrection) {
  if (!current || !isLearner(current)) throw new StudentProblem("not_found", "No such student.");
  if (current.email === input.email) throw new StudentProblem("validation_failed", "This is already the student's email.", "email");
  if (occupied) throw emailTaken();

  const record = staffRecord(input.actor);
  const user: ProductUser = {
    ...current,
    email: input.email,
    emailChange: { ...record, reference: input.reason, previousEmail: current.email },
    emailVerifiedAt: input.exemption ? record.at : null,
    emailExemption: input.exemption ? { ...record, reference: input.exemption.reference } : null,
  };
  // A pre-registration password has no proven owner at the new address.
  // An established account stays active during mailbox reverification.
  if (current.status === "pending") {
    user.passwordHash = null;
    if (input.exemption) user.status = "active";
  }
  const event = makeStudentAdminEvent({
    userId: user.id,
    action: input.exemption ? "email.changed_admin_exempt" : "email.changed",
    actor: input.actor,
    before: { email: current.email, verification: emailVerification(current) },
    after: { email: user.email, verification: emailVerification(user) },
    reason: input.reason,
    reference: input.exemption?.reference ?? null,
  }, record.at);
  return { user, event };
}

async function emailCorrectionResult(data: ProductData, user: ProductUser, read?: typeof query) {
  return {
    student: await detailAfterAccountWrite(data, user, read),
    previousEmail: user.emailChange!.previousEmail,
    locale: user.locale === "zh-CN" ? "zh-CN" as const : "en-GB" as const,
  };
}

async function correctStudentEmail(userId: string, input: EmailCorrection) {
  const result = await writeStudentEmailCorrection(
    userId, input.email,
    (user, occupied) => prepareEmailCorrection(user, occupied, input),
    async (read, user) => emailCorrectionResult(await readProductData({ read }), user, read),
  ).catch((error: unknown) => {
    // A different user may claim the address after the occupancy read.
    if (error && typeof error === "object" && "code" in error && error.code === "23505" &&
        "constraint" in error && error.constraint === "auth_users_email_idx") throw emailTaken();
    throw error;
  });
  if (result) return result;
  return editProductData((data, read) => {
    const user = findLearner(data, userId);
    const occupied = data.users.some(item => item.id !== userId && (item.email || "").toLowerCase() === input.email);
    const change = prepareEmailCorrection(user, occupied, input);
    Object.assign(user, change.user);
    for (const links of [data.verificationTokens, data.passwordResetTokens]) {
      for (const token of links) if (token.userId === userId && !token.usedAt) token.usedAt = change.event.createdAt;
    }
    data.sessions = data.sessions.filter(session => session.userId !== userId);
    (data.studentAdminEvents ||= []).push(change.event);
    return emailCorrectionResult(data, user, read);
  });
}

async function recordStudentDelivery(userId: string, action: string, actor: StaffActor, emailSent: boolean | null) {
  const apply = (data: ProductData, revision: string | null) => {
    const user = findLearner(data, userId);
    recordEvent(data, { userId, action, actor, before: null, after: { email: user.email, emailSent } });
    return details(data, user, undefined, revision);
  };
  if (!persistenceEnabled()) return editProductData(data => apply(data, null));
  await activateStudentAccess(loadAccessProduct);
  const saved = await recordStudentAuditRows(userId, loadAccessProduct, apply);
  if (!saved) throw new StudentProblem("not_found", "No such student.");
  return saved;
}

export async function runStudentAction(userId: string, input: StudentActionInput, request: Request): Promise<StudentActionResponse> {
  switch (input.action) {
    case "deactivate":
    case "activate": {
      await activateStudentAccess(loadAccessProduct);
      const student = await clearingFeatureCache(userId, () => editProductData(async (data, read) => {
        const user = findLearner(data, userId);
        const deactivate = input.action === "deactivate";
        // Repeating the same action changes nothing and records nothing (idempotent).
        if (Boolean(user.deactivatedAt) === deactivate) return detailAfterAccountWrite(data, user, read);
        const before = accountStatus(user);
        if (deactivate) {
          const record = staffRecord(input.actor);
          user.deactivatedAt = record.at;
          user.deactivation = { ...record, reason: input.reason };
          // PRD 4.2: sign the learner out everywhere now. Subscriptions and Stripe are not touched.
          data.sessions = data.sessions.filter((session) => session.userId !== user.id);
        } else {
          user.deactivatedAt = null;
          user.deactivation = null;
        }
        recordEvent(data, { userId, action: deactivate ? "account.deactivated" : "account.activated", actor: input.actor, before: { status: before }, after: { status: accountStatus(user) }, reason: input.reason });
        return detailAfterAccountWrite(data, user, read);
      }));
      if (input.action === "deactivate") {
        // Signed out everywhere (above) and out of every live room now; a provider hiccup never fails the deactivation.
        try { await studentManagementHooks.evictFromLiveSessions(userId); } catch (error) {
          console.info(JSON.stringify({ type: "student_management", event: "evict_failed", userId, error: error instanceof Error ? error.name : "unknown" }));
        }
      }
      return { student, email: null };
    }
    case "change_email": {
      const configured = emailDeliveryConfigured();
      const origin = configured && !input.exemption ? publicAppOrigin(request) : "";
      await activateStudentAccess(loadAccessProduct);
      const { student, previousEmail, locale } = await correctStudentEmail(userId, input);
      if (!configured) return { student, email: { sent: false } };
      if (previousEmail) {
        // Best effort, and it never says the new address (PRD 5.2); it never delays the response.
        void observeEmail(() => sendHelpdeskUpdateEmail({ to: previousEmail, subject: locale === "zh-CN" ? "Learning Guide 账号邮箱已更改" : "Your Learning Guide email was changed", text: locale === "zh-CN" ? "您好：\n\n您的 Learning Guide 账号联系邮箱已由客服更改，此地址不再用于登录。如果这不是您申请的，请联系我们。\n\nLearning Guide" : "Hello,\n\nOur support team changed the contact email of your Learning Guide account. This address is no longer used to sign in. If you did not ask for this, please contact us.\n\nLearning Guide" }), "change_email.previous_notice", userId);
      }
      let email: EmailSendResult;
      if (input.exemption) {
        email = await boundedEmailSend(() => sendHelpdeskUpdateEmail({ to: input.email, subject: locale === "zh-CN" ? "Learning Guide 账号邮箱已更新" : "Your Learning Guide email was updated", text: locale === "zh-CN" ? "您好：\n\n您的 Learning Guide 账号联系邮箱已由客服更新为这个地址。如果这不是您申请的，请联系我们。\n\nLearning Guide" : "Hello,\n\nOur support team updated the contact email of your Learning Guide account to this address. If you did not ask for this, please contact us.\n\nLearning Guide" }), "change_email", userId);
      } else {
        // The change is already saved: a delivery problem is reported as not sent (the drawer offers Resend), never as an error.
        // The verification attempt is reserved before the response; only the SMTP wait is bounded.
        const deliver = await prepareVerificationEmail(userId, input.email, false).catch(() => null);
        email = deliver === null ? { sent: false } : await boundedEmailSend(() => deliver(token => sendVerificationEmail({ to: input.email, url: verifyUrl(origin, locale, token), locale })), "change_email", userId);
      }
      return { student, email };
    }
    case "resend_verification": {
      if (!emailDeliveryConfigured()) emailUnavailable();
      const origin = publicAppOrigin(request);
      const data = await readProductData();
      const user = findLearner(data, userId);
      if (user.deactivatedAt) throw new StudentProblem("account_inactive", "Reactivate the account first.");
      if (!user.email) throw new StudentProblem("validation_failed", "This account has no email address.");
      if (user.emailVerifiedAt) throw new StudentProblem("validation_failed", "This email is already verified.");
      const deliver = await prepareVerificationEmail(userId, user.email).catch(cooldown);
      const locale = user.locale === "zh-CN" ? "zh-CN" : "en-GB";
      // The attempt is reserved above; a delivery problem is a result, not a failed action.
      const email = await boundedEmailSend(() => deliver(token => sendVerificationEmail({ to: user.email!, url: verifyUrl(origin, locale, token), locale })), "resend_verification", userId);
      const student = await recordStudentDelivery(userId, "email.verification_sent", input.actor, email.sent);
      return { student, email };
    }
    case "send_password_link": {
      if (!emailDeliveryConfigured()) emailUnavailable();
      const origin = publicAppOrigin(request);
      const data = await readProductData();
      const user = findLearner(data, userId);
      const link = passwordLink(user);
      if (!link.available) {
        if (link.blockedBy === "inactive") throw new StudentProblem("account_inactive", "Reactivate the account first.");
        throw new StudentProblem("email_unverified", "The email must be verified or marked Admin-exempt before a password link can be sent.");
      }
      const token = await issuePasswordResetToken(userId).catch(cooldown);
      const locale = user.locale === "zh-CN" ? "zh-CN" : "en-GB";
      const url = `${origin}/${locale}/portal/reset-password?${new URLSearchParams({ token, returnTo: `/${locale}/account/my-learning` })}`;
      // The attempt is reserved above; a delivery problem is a result, not a failed action.
      const email = await boundedEmailSend(() => sendPasswordResetEmail({ to: user.email!, url, locale }), "send_password_link", userId);
      const action = link.kind === "reset" ? "password.reset_link_sent" : "password.setup_link_sent";
      const student = await recordStudentDelivery(userId, action, input.actor, email.sent);
      return { student, email };
    }
  }
}

// ------------------------------------------------------------------ global settings (PRD 7)

function settings(data: ProductData, at = Date.now()): FeatureSettingsResponse {
  const learners = data.users.filter(isLearner);
  const plans = withPlanAiPoints(data.plans);
  const overrides = featureState(data).overrides;
  return {
    version: String(featureState(data).version),
    features: FEATURE_KEYS.map((feature) => {
      const global = globalSetting(data, feature);
      const rows = overrides.filter((item) => item.feature === feature);
      const eligibleDefault = learners.filter((user) => user.status === "active" && !user.deactivatedAt && overrideFor(data, user.id, feature) === "default"
        && (FEATURE_CATALOGUE[feature].prerequisite !== "ai_tutor" || hasAiTutor(data, user.id, at, plans))).length;
      return {
        feature,
        globalEnabled: global.enabled,
        emergencyOff: global.emergencyOff ? { at: global.emergencyOff.at, byName: global.emergencyOff.byName, reason: global.emergencyOff.reason } : null,
        overrides: { allow: rows.filter((item) => item.value === "allow").length, deny: rows.filter((item) => item.value === "deny").length },
        eligibleDefault,
        updated: stamp(global.updated),
      };
    }),
  };
}

export async function getFeatureSettings() {
  return settings(await readStudentSettingsRows() ?? await readProductData());
}

function globalRow(data: ProductData, feature: FeatureKey) {
  const state = (data.featureAccess ||= { globals: [], overrides: [], version: 0 });
  let row = state.globals.find((item) => item.feature === feature);
  if (!row) {
    row = { feature, enabled: FEATURE_CATALOGUE[feature].defaultEnabled, emergencyOff: null, updated: null };
    state.globals.push(row);
  }
  return { state, row };
}

async function changeGlobalAccess(apply: (data: ProductData) => FeatureSettingsResponse) {
  return clearingFeatureCache(undefined, async () => {
    if (!persistenceEnabled()) return editProductData(apply);
    await activateStudentAccess(loadAccessProduct);
    const result = await changeStudentGlobals(loadAccessProduct, apply);
    if (!result) throw new Error("Student access state is unavailable");
    return result;
  });
}

export async function saveFeatureSettings(input: FeatureSettingsInput) {
  return changeGlobalAccess(data => {
    if (String(featureState(data).version) !== input.expectedVersion) throw new StudentProblem("version_conflict", "Someone else changed these settings. Reload to see the latest.");
    let changed = false;
    for (const feature of FEATURE_KEYS) {
      const next = input.features[feature];
      if (!next) continue;
      const { row } = globalRow(data, feature);
      if (row.enabled === next.enabled) continue;
      // Stored individual overrides are never touched by a global change (PRD 6.2, FA-06).
      recordEvent(data, { userId: null, action: "feature_global.changed", actor: input.actor, before: { feature, enabled: row.enabled }, after: { feature, enabled: next.enabled }, reason: input.reason || null });
      row.enabled = next.enabled;
      row.updated = staffRecord(input.actor);
      changed = true;
    }
    if (changed) featureState(data).version += 1;
    return settings(data);
  });
}

export async function setEmergencyOff(input: EmergencyInput) {
  return changeGlobalAccess(data => {
    const { state, row } = globalRow(data, input.feature);
    if (Boolean(row.emergencyOff) === input.off) return settings(data);
    recordEvent(data, { userId: null, action: input.off ? "feature_emergency.off" : "feature_emergency.resumed", actor: input.actor, before: { feature: input.feature, emergencyOff: Boolean(row.emergencyOff) }, after: { feature: input.feature, emergencyOff: input.off }, reason: input.reason });
    row.emergencyOff = input.off ? { ...staffRecord(input.actor), reason: input.reason } : null;
    state.version += 1;
    return settings(data);
  });
}

// ------------------------------------------------------------------ learner side (PRD 6.2 step 5: enforce on the server)

export async function myFeatures(userId: string): Promise<MyFeaturesResponse> {
  const data = (await readStudentFeatureRows(userId))?.data ?? await readProductData();
  const user = data.users.find((item) => item.id === userId);
  const features = {} as MyFeaturesResponse["features"];
  for (const feature of FEATURE_KEYS) {
    features[feature] = user ? (({ enabled, reason }) => ({ enabled, reason }))(decideFeature(data, user, feature)) : { enabled: false, reason: "account_inactive" };
  }
  return { features };
}

export async function isFeatureEnabled(userId: string, feature: FeatureKey, at = Date.now()) {
  // PostgreSQL is authoritative across Portal replicas. The keyed query must
  // observe a committed override or emergency switch on the next request.
  if (persistenceEnabled()) return (await myFeatures(userId)).features[feature].enabled;
  const cached = featureCache.get(userId);
  if (cached && at - cached.at < FEATURE_CACHE_MS) return cached.value.features[feature].enabled;
  const generation = featureGeneration;
  const value = await myFeatures(userId);
  // Only a read no write interrupted is kept (a cleared read may hold the aggregate as it was before the write).
  if (generation === featureGeneration) featureCache.set(userId, { at, value });
  return value.features[feature].enabled;
}
