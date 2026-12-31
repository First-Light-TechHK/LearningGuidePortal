import { readCatalogueCardRows, readCatalogueRows, readGroupCourseRows } from "@/repositories/catalogueRows";
import type { CatalogueCardCourse } from "@/repositories/courseCard";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import { stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import type { Locale, ProductToken, ProductUser, ProductLesson, ProductCourse, ProductPlan, ProductQuote, ProductOrder, ProductOrderActivity, ProductSubscription, ProductEntitlement, ProductStudyRecord, ProductStudyEvent, ProductConversationMessage, ProductConversation, ProductNotification, ProductData } from "@/contracts/product";
import { lessonPreviewLimit, previewVideoAllowed } from "@/lib/lessonVideoSegments";
import { lessonBookmarkInput, LessonBookmarkError, sameLessonBookmarkPosition, type LessonBookmarkSnapshot, type LessonBookmarkInput, type LessonBookmark } from "@/contracts/lesson-bookmark";
import { courseBookmarkView, lessonBookmarkSnapshot, lessonEffectiveBookmarks, localizedStudyPosition, resolveBookmarkLp, studyBookmarkSlots } from "./lessonBookmarkPolicy";
import { PaymentError, SubscriptionChanged, type VerifiedStripeEvent, type PlanPurchaseAvailability } from "@/contracts/payment";
import { BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import { paymentProtected, type PaymentReview, type OrderAction } from "@/contracts/order-management";
import { courseStudyDurationSeconds, entitledStudyHistory } from "@/lib/entitledStudyHistory";
import { parseEducationalBackground, ProfileError, type ProfileUpdateRequest } from "@/contracts/profile";
import { isCountryRegionCode } from "@/lib/settingsCountries";
import { passwordIssue, validateNewPassword, passwordDescriptions } from "@/lib/passwordValidation";
import { SubscriptionManagementError, type SubscriptionChange } from "@/contracts/subscription-management";
import { buildSubscriptionSelection, subscriptionCoverage } from "./subscriptionSelection";
import { withPlanAiPoints } from "./planAiPoints";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { hasCurrentSyllabus, lessonSlots, syllabusMatchesSummary } from "@/lib/courseSyllabus";
import { courseModePosition } from "@/lib/courseModePosition";
import { projectStudyEvent, validateStudyTarget, publicFirstLesson } from "@/modules/study/progress";
export { publicFirstLesson } from "@/modules/study/progress";
import { lessonForLanguage, toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { completedLessonIdsForEffectiveLanguage, courseTrackLanguage, eventEffectiveLanguage, eventsForEffectiveLanguage, lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { latestValidBookmarkForLesson, recommendContinueLesson, resolveLastViewedLesson } from "@/lib/learningRecommendation";
import { localizedCourseTitle } from "@/lib/courseTitles";
import { isLocale, localeFrom } from "@/lib/i18n/config";
import { resolveUpgradeCredit } from "./stripeUpgradeCreditPrice";
import { previewStripeUpgrade } from "./stripeUpgradeProration";
import { resolveLegacyUpgradeSourcePrice } from "./stripeUpgradeSource";
import { isBusinessEmail, normaliseEmail } from "@/lib/emailValidation";
import { configuredStripePrice, matchingPriceSnapshots, sameBillingPeriod } from "./stripePrices";
import { readSubscriptionPrice, resolveSubscriptionPrice } from "./stripePriceService";
import { previewSubscriptionPurchase } from "./stripeSubscriptionPreview";
import { isDeepStrictEqual } from "node:util";
import {
  assertBindingDocuments, bindingRequest, bindingConfirmation, bindingDelivery, bindingPending, hasIndependentEmailBindingHistory,
  type BindingConfirmationView, type BindingToken,
} from "@/repositories/emailBindingRepository";
import type { EmailBindingResult } from "@/contracts/emailBinding";
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "crypto";
import { promisify } from "util";
import { now, readBinary } from "./fileStore";
import { AvatarChanged, avatarFile, avatarVersion, changeAvatar } from "./avatar";
import { isS3ObjectMissing } from "./persistence/s3";
import { deliveryReady, deliverySource } from "@/repositories/courseDelivery";
import { AdminCatalogueError, adminCatalogueEnabled, getCourse as getAdminCourse } from "./adminCatalogue";
import { cache } from "react";
import type { SocialUserInput } from "@/contracts/wechat";
import { emailVerificationRequired, isProductionEnvironment, paymentMode } from "./runtimeConfig";
import { defaultPortalContent, mergePortalBannerEdits, PortalContentValidationError, withCurrentBannerDefaults, withSharedBannerImages, type PortalContent, type PortalTranslation } from "@/lib/portalContent";
import { accessStateFromSubscriptions, overviewEmptyState, resolveOverviewCard, uniqueOpenedLearningPointIds } from "@/lib/myLearningOverview";
import { buildCoursePage, emptyFailedCoursePage, type CoursePage } from "@/lib/coursePage";
import type { CourseMetadata, CatalogueEntry, CatalogueInput, CourseListQuery } from "@/contracts/course-authoring";
import { knowledgeProgressForPoints, courseKnowledgePoints } from "@/lib/knowledgeProgress";
import type { StudyProgressInput } from "@/contracts/knowledge-progress";
import type { LoginDevice, LoginDeviceLabels } from "@/contracts/login-devices";
import { claimSocialIdentity, establishedSocialIdentity, linkProviderIdentity, readProviderIdentities, type SocialIdentityView } from "@/repositories/socialIdentityRows";
import { activeAccount, learnerFromSessionRows, prepareSession } from "./loginSessions";
import { readCardStudy, readConversationRow, editConversationList, editConversationRow, type CardGuard } from "@/repositories/conversationRows";
import type { CoursewareReference, CoursewareState } from "@/contracts/courseware";
import { canAuthorCourses, canManageCourse, canOperateBackoffice } from "./backofficeAccess";
import { AuthoringError, applyCourseDraft, validateCourseMetadata, selectAuthorCourses } from "./courseAuthoring";
import { isValidAccountName, normaliseName, validateAccountName } from "@/lib/nameValidation";
import { CourseLearningModeError, isCourseLearningMode, isCourseLearningModeContext, type CourseLearningMode, type CourseLearningModeContext, type CourseLearningModeRevisions, type CourseLearningModeResult, type CourseLearningModeSelection, type CourseLearningModeSelectionOptions } from "@/contracts/course-learning-mode";
import { availableLessonMode, localizedLessonModes } from "@/lib/previewLessonPresentation";
import { createNotificationInData, recordLegacyNotificationInData } from "./notifications/core";
import { isLocalRenewalSubscription } from "@/contracts/subscription-records";
import { readIndexedBookmark, writeIndexedBookmark } from "@/repositories/bookmarkRows";
import { writeStudyEventRows, type StudyEventRows } from "@/repositories/studyEventRows";
import { readIndexedStudy, writeIndexedStudy, type IndexedStudyView, type IndexedStudyChange } from "@/repositories/studyRows";
import { withCourseExpiry } from "@/repositories/coursePageRows";
import { readPortalContent } from "@/repositories/portalContentRepository";
import { readCourseView, readIndexedCourseView, readStoreCourseGrants } from "@/repositories/courseLearnerRows";
import { subscriptionDisplayState } from "@/services/subscriptionRecords";
import { readCheckoutView, readPurchaseEligibility, type CheckoutView, readIndexedPlans, readDeliveredLearningView, readLearningView, readLessonView, readSubscriptionView, readOrderView, type LearningView, type SubscriptionView, readProfile, type BookmarkView } from "@/repositories/learnerReads";
import { readReminderNotices } from "@/repositories/notificationRows";
import { withdrawFromSnapshot, withdrawReminderRows } from "@/repositories/groupWithdrawal";
import { isStudyGroupReminderRow, isStudyGroupRescheduleRow, reminderPolicy,
  STUDY_GROUP_REMINDER_TITLES, STUDY_GROUP_RESCHEDULE_TITLES, type ReminderWithdrawal } from "./groupReminderPolicy";
import { writeProfileRow } from "@/repositories/profileRows";
import { consumeResetRow, readResetLink, reserveResetRow } from "@/repositories/resetRows";
import { readPasswordAccount } from "@/repositories/passwordAccountRead";
import { readAccountByEmail, readAccountById } from "@/repositories/accountRows";
import { retireMailboxProofs } from "@/repositories/mailboxProofRows";
import { changeVerification, checkRegistrationDocuments, insertRegistration, type InitialAccess, registrationState, verificationOwner, type VerificationRead, type VerificationView } from "@/repositories/registrationRows";
import { persistenceEnabled } from "./persistence/config";
import { editCheckoutData, editProductData as editData, ensureProductData, readProductAggregate } from "@/repositories/productRepository";
import { scopedValue, sameScope } from "@/modules/subscription-management/legacyEntitlements";
import { id, addMonths, hashToken } from "./productIdentity";

// Old callers keep the same exports and share the same aggregate write queue.
export type * from "@/contracts/product";
export { readProductData, readProductAggregate, readPersistedProductSnapshot, editProductData,
  ensureProductData, persistDataMigrations, persistCatalogueMigrations } from "@/repositories/productRepository";
export { createSession, getUserBySessionToken, getPortalSessionByToken, completePortalSessionDevice,
  getSettingsAccountBySessionToken, deleteSession } from "./loginSessions";


/** A notification that cannot be written must never undo or fail a payment step. */
function notifySafely(data: ProductData, input: Parameters<typeof createNotificationInData>[1]) {
  try { return createNotificationInData(data, input); }
  catch (error) {
    console.error(JSON.stringify({ type: "notifications.hook_failed", templateId: input.templateId, error: error instanceof Error ? error.name : "unknown" }));
    return null;
  }
}

const scrypt = promisify(scryptCallback);
const QUOTE_MINUTES = 15;
const TRIAL_DAYS = 3;

export class ProductAuthError extends Error {
  constructor(public readonly code: "account_conflict" | "account_disabled" | "account_unavailable", message: string) {
    super(message);
  }
}
type NormalisedPlanScope = { scope: "course" | "category" | "everything"; scopeId: string | null };

function planScope(plan: ProductPlan): NormalisedPlanScope {
  if (plan.scope === "category") return { scope: "category", scopeId: plan.scopeId || plan.category || null };
  if (plan.scope === "everything" || plan.courseId === "*") return { scope: "everything", scopeId: "*" };
  return { scope: "course", scopeId: plan.scopeId || plan.courseId };
}

/** PRD §13.2 plan_name example: "Everything · 12 months" (device is not part of the copy). */
export function planDisplayName(plan: ProductPlan) {
  return plan.name.replace(/\s*·\s*(PC|Mobile)\s*·/i, " · ").trim();
}

/** scope_name example: "European History" / "Everything". */
export function planScopeName(plan: ProductPlan, data: { courses: Pick<ProductCourse, "id" | "title">[] }) {
  const scope = planScope(plan);
  if (scope.scope === "everything") return "Everything";
  if (scope.scope === "category") return scope.scopeId || "All courses";
  return data.courses.find((course) => course.id === scope.scopeId)?.title || scope.scopeId || "Course";
}

type AccessCourse = Pick<ProductCourse, "id" | "categoryUnmapped"> & { category?: ProductCourse["category"] | null };

function matchesCategory(course: AccessCourse, categoryId?: string | null) {
  return !course.categoryUnmapped && Boolean(categoryId && categoryId === course.category);
}

function planCoversCourse(plan: ProductPlan, course: Pick<ProductCourse, "id" | "category">) {
  const scope = planScope(plan);
  if (scope.scope === "everything") return true;
  if (scope.scope === "category") return scope.scopeId === course.category;
  return scope.scopeId === course.id;
}

function entitlementCoversCourse(entitlement: Pick<ProductEntitlement, "courseId" | "scope" | "scopeId">, course: AccessCourse) {
  const scope = entitlement.scope || (entitlement.courseId === "*" ? "everything" : "course");
  if (scope === "everything") return true;
  if (scope === "category") return (entitlement.scopeId || null) === course.category;
  return (entitlement.scopeId || entitlement.courseId) === course.id;
}

export function learningGrantCoversCourse(entitlement: Pick<ProductEntitlement, "courseId" | "scope" | "scopeId">, course: AccessCourse) {
  return entitlement.scope === "category"
    ? matchesCategory(course, entitlement.scopeId)
    : entitlementCoversCourse(entitlement, course);
}

export function entitlementForPlan(userId: string, plan: ProductPlan, source: ProductEntitlement["source"], validTo: string, subscriptionId: string, sourceOrderId?: string): ProductEntitlement {
  const scope = planScope(plan);
  return { id: id("entitlement"), subscriptionId, sourceOrderId, userId, courseId: plan.courseId, state: "active", source, validTo, scope: scope.scope, scopeId: scope.scopeId, device: plan.device };
}

function studyHistoryFor(data: LearningView, userId: string, course: ProductCourse) {
  const subscriptions = data.subscriptions.filter(subscription => {
    if (subscription.userId !== userId) return false;
    const plan = data.plans.find(plan => plan.id === subscription.planId);
    return subscription.scope ? learningGrantCoversCourse(subscription, course) : plan ? planCoversCourse(plan, course) : learningGrantCoversCourse(subscription, course);
  });
  const orders = data.orders.filter(order => order.userId === userId && ["paid", "refunded"].includes(order.status)
    && (() => { const plan = order.planSnapshot || data.plans.find(plan => plan.id === order.planId); return plan && planCoversCourse(plan, course); })());
  const starts = [...subscriptions.map(subscription => subscription.validFrom), ...orders.map(order => order.servicePeriodStart)]
    .filter((date): date is string => Boolean(date)).map(date => Date.parse(date)).filter(Number.isFinite);
  return entitledStudyHistory(course, data.studyRecords.find(record => record.userId === userId && record.courseId === course.id),
    data.studyEvents.filter(event => event.userId === userId && event.courseId === course.id), {
      firstAccessAt: starts.length ? Math.min(...starts) : null,
      hasAccessHistory: subscriptions.length > 0 || orders.length > 0 || data.entitlements.some(entitlement => entitlement.userId === userId && learningGrantCoversCourse(entitlement, course)),
    });
}

function inheritedStripeEnvironment(source: ProductOrder | ProductSubscription, previous?: ProductSubscription) {
  const environment = source.stripeEnvironment;
  if (!environment || process.env.STRIPE_SANDBOX !== "1" || (previous?.stripeEnvironment && previous.stripeEnvironment !== environment)) return {};
  if ("paymentMode" in source ? source.paymentMode !== "stripe" : source.source !== "purchase") return {};
  return { stripeEnvironment: environment };
}

export function subscriptionForPlan(userId: string, plan: ProductPlan, source: ProductSubscription["source"], validFrom: string, validTo: string, extra: Partial<ProductSubscription> = {}): ProductSubscription {
  const scope = planScope(plan);
  return { id: id("subscription"), userId, planId: plan.id, courseId: plan.courseId, state: "active", source, validFrom, validTo, cancelAtPeriodEnd: false, scope: scope.scope, scopeId: scope.scopeId, device: plan.device, ...extra };
}

function entitlementOverlapsPlan(data: ProductData, entitlement: ProductEntitlement, plan: ProductPlan) {
  return data.courses.some((course) => planCoversCourse(plan, course) && entitlementCoversCourse(entitlement, course));
}

function entitlementMatchesSubscription(entitlement: ProductEntitlement, subscription: ProductSubscription) {
  return entitlement.subscriptionId === subscription.id && entitlement.userId === subscription.userId && entitlement.source === subscription.source && sameScope(entitlement, subscription);
}

function alreadySubscribedToPlan(data: Omit<CheckoutView, "orders">, userId: string, plan: ProductPlan) {
  const target = planScope(plan);
  return data.subscriptions.some(subscription => {
    if (subscription.userId !== userId || subscription.source !== "purchase" || !["active", "cancel_at_period_end", "grace"].includes(subscription.state)) return false;
    const validTo = subscription.state === "grace" ? subscription.graceEndsAt || subscription.validTo : subscription.validTo;
    if (!(new Date(validTo).getTime() > Date.now())) return false;
    const originalPlan = data.plans.find(item => item.id === subscription.planId);
    const owned = subscription.scope ? scopedValue(subscription) : originalPlan ? planScope(originalPlan) : scopedValue(subscription);
    // Everything owners cannot buy Category access, regardless of device or term.
    if (owned.scope === "everything" && target.scope === "category") return true;
    if ((subscription.device || originalPlan?.device || "pc") !== plan.device) return false;
    if (owned.scope === "everything") return true;
    if (owned.scope === target.scope && owned.scopeId === target.scopeId) return true;
    if (owned.scope === "category" && target.scope === "course") {
      return data.courses.some(course => course.id === target.scopeId && course.category === owned.scopeId);
    }
    return false;
  });
}

function assertPlanPurchaseAllowed(data: Omit<CheckoutView, "orders">, userId: string, plan: ProductPlan) {
  if (alreadySubscribedToPlan(data, userId, plan)) throw new PaymentError("already_subscribed");
  if (planScope(plan).scope !== "everything") return;
  const coverage = subscriptionCoverage(data.subscriptions, data.plans, userId);
  if (coverage.categoryIds.length >= 2) throw new PaymentError("upgrade_unavailable");
  if (paymentMode() === "stripe" && plan.device === "pc" && coverage.categoryIds.length === 1) {
    const category = buildSubscriptionSelection(data.subscriptions, data.plans, userId).categorySubscription;
    if (!category?.canUpgrade) throw new PaymentError("upgrade_unavailable");
    throw new SubscriptionChanged(category.id);
  }
}

function pendingStripeCheckoutConflicts(data: CheckoutView, userId: string, plan: ProductPlan, quoteId: string, recovery?: { id: string; since: string }) {
  const target = planScope(plan);
  return data.orders.filter(order => {
    if (order.userId !== userId || order.paymentMode !== "stripe"
      || order.quoteId === quoteId) return false;
    // For recovery, the blocker may have settled since the quote was issued.
    if (recovery && order.id !== recovery.id) return false;
    if (order.status !== "pending" && !(order.reconciliation?.paymentConfirmed && order.reconciliation.state === "review" && order.status !== "refunded")
      && !(recovery && Date.parse(order.paidAt || order.closedAt || "") >= Date.parse(recovery.since))) return false;
    const other = order.planSnapshot || data.plans.find(item => item.id === order.planId);
    if (!other) return !recovery;
    const scope = planScope(other);
    if (scope.scope !== "course" && target.scope !== "course"
      && (order.kind === "upgrade" || target.scope === "everything" || scope.scope === "everything")) return true;
    if (other.device !== plan.device) return false;
    return target.scope === "everything" || scope.scope === "everything"
      || target.scope === scope.scope && target.scopeId === scope.scopeId
      || data.courses.some(course => planCoversCourse(plan, course) && planCoversCourse(other, course));
  });
}

export function matchesStripeCheckoutQuote(order: ProductOrder, quote: ProductQuote) {
  return (order.kind || "purchase") === quote.kind && order.planId === quote.planId
    && order.amountMinor === quote.amountMinor && order.currency === quote.currency
    && Boolean(quote.price && order.price && matchingPriceSnapshots(order.price, quote.price))
    && (!order.planSnapshot || !quote.planSnapshot || order.planSnapshot.device === quote.planSnapshot.device
      && isDeepStrictEqual(planScope(order.planSnapshot), planScope(quote.planSnapshot)))
    && (order.sourceSubscriptionId || null) === (quote.sourceSubscriptionId || null)
    && isDeepStrictEqual(order.upgradeCredit, quote.upgradeCredit) && isDeepStrictEqual(order.upgradeProration, quote.upgradeProration);
}

export async function listStripeCheckoutConflicts(userId: string, quote: ProductQuote, plan: ProductPlan, fresh = false) {
  if (fresh && quote.kind === "purchase" && !quote.replacesQuoteId) {
    const view = await readCheckoutView(userId, "conflicts");
    if (view) {
      assertPlanPurchaseAllowed(view, userId, plan);
      return pendingStripeCheckoutConflicts(view, userId, plan, quote.id);
    }
  }
  const data = await ensureProductData({ paymentRead: "conflicts" });
  if (quote.kind === "upgrade") upgradeCalculation(data, userId, quote.sourceSubscriptionId || "");
  else assertPlanPurchaseAllowed(data, userId, plan);
  return pendingStripeCheckoutConflicts(data, userId, plan, quote.id);
}

export async function listPendingUpgradesAfterSecondCategory(userId: string) {
  const data = await ensureProductData();
  if (subscriptionCoverage(data.subscriptions, data.plans, userId).categoryIds.length < 2) return [];
  return data.orders.filter(order => order.userId === userId && order.kind === "upgrade" && order.status === "pending" && order.paymentMode === "stripe");
}

export async function stripeCategoryOwner(subscriptionId: string) {
  const data = await ensureProductData();
  const subscription = data.subscriptions.find(item => item.stripeSubscriptionId === subscriptionId && item.source === "purchase");
  if (!subscription) return undefined;
  const scope = subscription.scope || data.plans.find(item => item.id === subscription.planId)?.scope;
  return scope === "category" ? subscription.userId : undefined;
}

function canResumeQuotedCheckout(data: ProductData, quote: ProductQuote, plan: ProductPlan,
  conflicts = pendingStripeCheckoutConflicts(data, quote.userId, plan, quote.id)) {
  return conflicts.length === 1 && Boolean(conflicts[0].stripeCheckoutSessionId) && matchesStripeCheckoutQuote(conflicts[0], quote);
}

function preferredCourseMode(user: ProductUser | undefined, courseId: string, context: CourseLearningModeContext,
  language: ReturnType<typeof localeFrom>, defaultLanguage: ReturnType<typeof localeFrom>, record?: ProductStudyRecord) {
  const byLanguage = user?.courseLearningModePreferencesByLanguage?.[courseId]?.[language]?.[context];
  if (isCourseLearningMode(byLanguage)) return byLanguage;
  const selectedByLanguage = record?.selectedModeByLanguage?.[language];
  if (isCourseLearningMode(selectedByLanguage)) return selectedByLanguage;
  if (language === defaultLanguage) {
    const choices = user?.courseLearningModePreferences;
    const scoped = choices && Object.hasOwn(choices, courseId) ? choices[courseId]?.[context] : undefined;
    if (isCourseLearningMode(scoped)) return scoped;
    if (context === "entitled" && isCourseLearningMode(record?.selectedMode)) return record.selectedMode;
  }
  return null;
}

function preferredLessonSelection(course: ProductCourse, lesson: ProductLesson | undefined, user: ProductUser | undefined,
  entitled: boolean, siteLanguage: Locale, defaultLanguage: Locale, record: ProductStudyRecord | undefined,
  events: readonly ProductStudyEvent[], bookmarkSnapshot: LessonBookmarkSnapshot | undefined,
  completion: { completedLessonIds: string[] } | undefined): CourseLearningModeSelection {
  const effectiveLanguage = lesson ? lessonEffectiveLanguage(course, lesson, siteLanguage) : courseTrackLanguage(course, siteLanguage);
  const preferredMode = preferredCourseMode(user, course.id, entitled ? "entitled" : "preview", effectiveLanguage, defaultLanguage, record);
  let mode: CourseLearningMode | null = null;
  if (!entitled) mode = preferredMode;
  else if (lesson) {
    const bookmark = latestValidBookmarkForLesson(bookmarkSnapshot?.bookmarks, bookmarkSnapshot?.versions[lesson.id], lesson.id);
    if (bookmark) mode = bookmark.mode;
    else {
      const modes = localizedLessonModes(lesson, effectiveLanguage, course.defaultContentLanguage);
      if (preferredMode) mode = modes.length ? availableLessonMode(modes, preferredMode) : preferredMode;
      else if (modes.length === 1) mode = modes[0];
      else if (completion?.completedLessonIds.includes(lesson.id) && bookmarkSnapshot) {
        const recent = recentModeForTrack(course, bookmarkSnapshot, events, siteLanguage, effectiveLanguage, record);
        if (recent) mode = modes.length ? availableLessonMode(modes, recent) : recent;
      }
    }
  }
  return { preferredMode, mode };
}

function courseTrackSelection(course: ProductCourse, user: ProductUser | undefined, entitled: boolean,
  siteLanguage: Locale, defaultLanguage: Locale, record: ProductStudyRecord | undefined,
  events: readonly ProductStudyEvent[], bookmarkSnapshot: LessonBookmarkSnapshot | undefined): CourseLearningModeSelection {
  const trackLanguage = courseTrackLanguage(course, siteLanguage);
  const preferredMode = preferredCourseMode(user, course.id, entitled ? "entitled" : "preview", trackLanguage, defaultLanguage, record);
  let mode: CourseLearningMode | null = preferredMode;
  if (!mode && entitled && bookmarkSnapshot) {
    const modes = availableCourseLearningModes(course, trackLanguage);
    const recent = recentModeForTrack(course, bookmarkSnapshot, events, siteLanguage, trackLanguage, record);
    if (recent) mode = modes.length ? availableLessonMode(modes, recent) : recent;
    else if (modes.length === 1) mode = modes[0];
  }
  return { preferredMode, mode };
}

type StudySource = { kind: "full"; data: LearningView & Pick<ProductData, "adminCatalogueSnapshot"> } | { kind: "indexed"; data: IndexedStudyView };

function canUseStudyRows(verified: Awaited<ReturnType<typeof verifyStudyCourse>>) {
  // Local aliases can be shadowed by another course in the Admin catalogue.
  return verified && !(verified === "local" && adminCatalogueEnabled());
}

function hasStudyGrant(source: StudySource, userId: string, course: ProductCourse) {
  return source.kind === "indexed"
    ? Boolean(activeGrantForCourse(source.data, userId, course))
    : Boolean(learningGrantForCourse(source.data, userId, course));
}

function commandHistory(source: StudySource, userId: string, course: ProductCourse) {
  if (source.kind === "full") return studyHistoryFor(source.data, userId, course);
  // The index accepts only explicitly entitled rows for this pair. Older
  // events need the full order/subscription evidence in studyHistoryFor.
  return entitledStudyHistory(course, source.data.studyRecords[0], source.data.studyEvents,
    { hasAccessHistory: true, firstAccessAt: null });
}

async function editStudy<T>(userId: string, courseId: string, verified: Awaited<ReturnType<typeof verifyStudyCourse>>,
  input: StudyProgressInput | undefined, apply: (source: StudySource) => IndexedStudyChange<T>): Promise<T> {
  if (canUseStudyRows(verified)) {
    const saved = await writeIndexedStudy<T>(userId, courseId, input, data => {
      // Grant order determines which expirations the aggregate must persist.
      const active = data.entitlements.filter(grant => grant.state === "active");
      const change = apply({ kind: "indexed", data });
      const at = Date.now();
      if (active.some(grant => learningGrantCoversCourse(grant, data.courses[0]) && !(Date.parse(grant.validTo) > at))) return undefined;
      return change;
    });
    if (saved) return saved.result;
  }
  return editData(data => apply({ kind: "full", data }).result);
}

export async function getCourseLearningModeSelection(userId: string, courseId: string, options?: CourseLearningModeSelectionOptions): Promise<CourseLearningModeSelection> {
  const verified = await verifyStudyCourseForRender(courseId, userId);
  const rows = canUseStudyRows(verified) ? await readIndexedStudy(userId, courseId) : undefined;
  const source: StudySource = rows ? { kind: "indexed", data: rows } : { kind: "full", data: await readLessonView(courseId, userId) };
  const { data } = source;
  const user = data.users.find(item => item.id === userId && item.status === "active");
  const course = studyCourseById(data, courseId, verified);
  if (!user || !course) return { mode: null, preferredMode: null };
  const entitled = hasStudyGrant(source, userId, course);
  const history = entitled ? commandHistory(source, userId, course) : undefined;
  const record = history?.record;
  const raw = entitled ? data.studyRecords.find(item => item.userId === userId && item.courseId === course.id) : undefined;
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  const siteLanguage = options?.language ? localeFrom(options.language) : defaultLanguage;
  const bookmarkSnapshot = entitled ? lessonBookmarkSnapshot(course, raw, siteLanguage) : undefined;
  const events = history?.events ?? [];
  if (options?.lessonId) {
    const lesson = lessonSlots(course).find(item => item?.id === options.lessonId) ?? undefined;
    const completion = history ? courseCompletion(course, history.events, siteLanguage) : undefined;
    return preferredLessonSelection(course, lesson, user, entitled, siteLanguage, defaultLanguage, record, events, bookmarkSnapshot, completion);
  }
  return courseTrackSelection(course, user, entitled, siteLanguage, defaultLanguage, record, events, bookmarkSnapshot);
}

export async function getCourseLearningMode(userId: string, courseId: string, options?: CourseLearningModeSelectionOptions): Promise<CourseLearningMode | null> {
  return (await getCourseLearningModeSelection(userId, courseId, options)).mode;
}

export async function saveCourseLearningMode(userId: string, courseId: string, mode: unknown, lessonId?: string, expectedContext?: CourseLearningModeContext, intent?: "entry", requestedLanguage?: "en-GB" | "zh-CN",
  request?: { signal: AbortSignal; expected?: CourseLearningModeRevisions; expectedByLanguage?: Partial<Record<Locale, CourseLearningModeRevisions>> }): Promise<CourseLearningModeResult> {
  if (!isCourseLearningMode(mode)) throw new CourseLearningModeError("invalid");
  if (intent !== undefined && (intent !== "entry" || !lessonId)) throw new CourseLearningModeError("invalid");
  if (expectedContext !== undefined && !isCourseLearningModeContext(expectedContext)) throw new CourseLearningModeError("invalid");
  if (lessonId !== undefined && (typeof lessonId !== "string" || !lessonId.trim() || lessonId.length > 200)) throw new CourseLearningModeError("invalid");
  function checkDeadline() {
    if (request?.signal.aborted) throw new CourseLearningModeError("request_expired");
  }
  checkDeadline();
  const verified = await verifyStudyCourse(courseId, userId, request?.signal);
  checkDeadline();
  return editStudy<CourseLearningModeResult>(userId, courseId, verified, undefined, source => {
    const { data } = source;
    checkDeadline();
    const user = data.users.find(item => item.id === userId && item.status === "active");
    if (!user) throw new CourseLearningModeError("unauthorised");
    const course = studyCourseById(data, courseId, verified);
    if (!course) throw new CourseLearningModeError("notFound");
    const entitled = hasStudyGrant(source, userId, course);
    const accessContext = entitled ? "entitled" : "preview";
    if (expectedContext !== undefined && expectedContext !== accessContext) throw new CourseLearningModeError("access_changed");
    const history = commandHistory(source, userId, course);
    const record = entitled ? history.record : undefined;
    const lessons = lessonSlots(course);
    const selectedLesson = lessonId !== undefined ? lessons.find(lesson => lesson?.id === lessonId) : undefined;
    if (lessonId !== undefined && (!selectedLesson || !entitled && publicFirstLesson(course)?.id !== lessonId)) throw new CourseLearningModeError("notFound");
    const defaultLanguage = localeFrom(course.defaultContentLanguage);
    const requested = requestedLanguage && isLocale(requestedLanguage) ? requestedLanguage : undefined;
    const effectiveLanguage = selectedLesson
      ? lessonEffectiveLanguage(course, selectedLesson, requested ?? user.locale ?? course.defaultContentLanguage)
      : localeFrom(requested ?? course.defaultContentLanguage);
    let position: CourseLearningModeResult["position"];
    if (lessonId !== undefined) {
      const preview = publicFirstLesson(course);
      const localizedPreview = preview ? lessonForLanguage(preview, effectiveLanguage, course.defaultContentLanguage) : null;
      const accessiblePoints = courseKnowledgePoints(course, mode, effectiveLanguage).filter(point => {
        if (entitled) return true;
        if (!preview || point.lessonId !== preview.id) return false;
        if (mode === "text") return !point.contentId || textLessonPreviewPolicy(localizedPreview?.contents || [], localizedPreview?.preview).points[point.contentId] !== "locked";
        const content = localizedPreview?.contents?.find(content => content.id === point.contentId);
        return Boolean(content && previewVideoAllowed(content, lessonPreviewLimit(localizedPreview?.preview)));
      });
      const events = entitled ? history.events : [];
      if (intent === "entry") position = accessiblePoints.find(point => point.lessonId === lessonId) || accessiblePoints[0] || null;
      else {
        const cursor = localizedStudyPosition(course, record, events, mode, effectiveLanguage);
        const localizedRecord = record ? {
          ...record,
          knowledgePositions: { ...record.knowledgePositions, [mode]: cursor },
          knowledgePositionsByLanguage: {
            ...record.knowledgePositionsByLanguage,
            [effectiveLanguage]: { ...record.knowledgePositionsByLanguage?.[effectiveLanguage], [mode]: cursor },
          },
        } : undefined;
        position = courseModePosition({ course, mode, userId, record: localizedRecord, events, fallbackLessonId: lessonId, accessiblePoints, language: effectiveLanguage });
      }
      if (intent === "entry" && !position) throw new CourseLearningModeError("invalid");
    }
    // Compare the authenticated snapshot under the same lock as the choice.
    // A disconnected browser may leave its handler alive on another replica.
    const versions = user.courseLearningModeRevisionsByLanguage ?? {};
    const courseLanguageVersions = versions[course.id] ?? {};
    const languageVersions = courseLanguageVersions[effectiveLanguage] ?? {};
    const legacyVersions = user.courseLearningModeRevisions;
    const legacyCurrent = legacyVersions && Object.hasOwn(legacyVersions, course.id) ? legacyVersions[course.id] : undefined;
    const revision = languageVersions[accessContext] ?? (effectiveLanguage === defaultLanguage ? legacyCurrent?.[accessContext] : undefined) ?? 0;
    const expectedForLanguage = request?.expectedByLanguage?.[effectiveLanguage]
      ?? (effectiveLanguage === defaultLanguage ? request?.expected : undefined);
    if (request && (expectedForLanguage?.[accessContext] ?? 0) !== revision) throw new CourseLearningModeError("stale_mode");
    user.courseLearningModeRevisionsByLanguage = {
      ...versions,
      [course.id]: { ...courseLanguageVersions, [effectiveLanguage]: { ...languageVersions, [accessContext]: revision + 1 } },
    };
    if (effectiveLanguage === defaultLanguage) {
      user.courseLearningModeRevisions = { ...legacyVersions, [course.id]: { ...legacyCurrent, [accessContext]: revision + 1 } };
    }
    const preferences = user.courseLearningModePreferencesByLanguage ?? {};
    const courseLanguagePreferences = preferences[course.id] ?? {};
    const languagePreferences = courseLanguagePreferences[effectiveLanguage] ?? {};
    user.courseLearningModePreferencesByLanguage = {
      ...preferences,
      [course.id]: { ...courseLanguagePreferences, [effectiveLanguage]: { ...languagePreferences, [accessContext]: mode } },
    };
    if (effectiveLanguage === defaultLanguage) {
      const previous = user.courseLearningModePreferences;
      const scoped = previous && Object.hasOwn(previous, course.id) ? previous[course.id] : {};
      user.courseLearningModePreferences = { ...previous, [course.id]: { ...scoped, [accessContext]: mode } };
    }
    if (record) {
      if (source.kind === "full") {
        const index = data.studyRecords.findIndex(item => item.id === record.id);
        if (index >= 0) data.studyRecords[index] = record;
      }
      record.selectedModeByLanguage = { ...record.selectedModeByLanguage, [effectiveLanguage]: mode };
      if (effectiveLanguage === defaultLanguage) {
        record.selectedMode = mode;
        record.currentMode = mode;
      }
      record.updatedAt = now();
    }
    return { user, record, result: { courseId: course.id, mode, ...(lessonId !== undefined ? { position } : {}) } };
  });
}

function validateNickname(value: string) {
  return validateAccountName(value);
}

async function passwordHash(password: string) {
  const salt = randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, 64) as Buffer;
  return `scrypt$${salt}$${Buffer.from(key).toString("hex")}`;
}

async function passwordMatches(password: string, stored: string | null) {
  if (!stored || passwordIssue(password, "current")) return false;
  const [, salt, value] = stored.split("$");
  if (!salt || !value) return false;
  const actual = await scrypt(password, salt, 64) as Buffer;
  const expected = Buffer.from(value, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function publicUser(user: ProductUser) {
  return { id: user.id, email: user.email, nickname: user.nickname, locale: user.locale, role: user.role || "student", status: user.status, emailVerifiedAt: user.emailVerifiedAt, country: user.country || null, ageRange: user.ageRange || null, education: user.education || null, educationalBackground: user.educationalBackground ?? null, areasOfInterest: user.areasOfInterest || [] };
}

export function isOperator(user: ProductUser) {
  return canOperateBackoffice(user);
}

export async function getUserById(userId: string) {
  const profile = await readProfile(userId);
  if (profile !== undefined) return profile;
  const data = await ensureProductData();
  return data.users.find((user) => user.id === userId) || null;
}

export async function saveTutorFeedbackPreference(userId: string, enabled: boolean) {
  const saved = await writeProfileRow(userId, user =>
    user?.status === "active" && !user.deactivatedAt ? { ...user, tutorFeedbackEnabled: enabled } : null);
  return saved !== null;
}

export async function getActiveUserByEmail(emailValue: string) {
  const email = emailValue.trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return null;
  const indexed = await readAccountByEmail(email);
  if (indexed !== undefined) return indexed?.status === "active" ? indexed : null;
  const data = await ensureProductData();
  return data.users.find((user) => user.email === email && user.status === "active") || null;
}

export async function getPortalContent(): Promise<PortalContent> {
  const row = await readPortalContent();
  const content = row ? row.content : (await ensureProductData()).portalContent;
  return withSharedBannerImages(withCurrentBannerDefaults(content || defaultPortalContent));
}

export async function savePortalContent(value: unknown): Promise<PortalContent> {
  if (!value || typeof value !== "object") throw new PortalContentValidationError("invalidContent", "Invalid portal content.");
  const content = value as PortalContent & { baseBanners?: PortalContent["banners"] };
  function validUrl(value: unknown, optional = false) {
    if (optional && value === "") return true;
    if (typeof value !== "string" || value.length > 2048 || /[\\\\\s]/.test(value)) return false;
    if (value.startsWith("/") && !value.startsWith("//")) return true;
    try { return new URL(value).protocol === "https:"; } catch { return false; }
  }
  for (const locale of ["en-GB", "zh-CN"] as const) {
    const banners = content.banners?.[locale];
    if (!Array.isArray(banners) || banners.length !== 3) throw new PortalContentValidationError("invalidBannerCount", "Exactly three banners are required for each language.");
    for (const banner of banners) {
      if (!banner || !validUrl(banner.image) || !validUrl(banner.href)) throw new PortalContentValidationError("invalidBannerUrl", "Banner URLs must be relative paths or HTTPS URLs.");
      for (const key of ["eyebrow", "title", "text", "cta"] as const) {
        if (typeof banner[key] !== "string" || banner[key].length > 500 || !banner[key].trim()) throw new PortalContentValidationError("invalidBannerText", "Complete every banner text field (maximum 500 characters).");
      }
    }
  }
  const expected = defaultPortalContent.categories.map((item) => item.id);
  if (!Array.isArray(content.categories) || content.categories.length !== 3 || new Set(content.categories.map((item) => item.id)).size !== 3 ||
      content.categories.some((item) => !expected.includes(item.id) || ["en-GB", "zh-CN"].some((locale) => typeof item.labels?.[locale as Locale] !== "string" || !item.labels[locale as Locale].trim() || item.labels[locale as Locale].length > 80))) throw new PortalContentValidationError("invalidCategories", "Provide one translated label for each supported category.");
  if (!Array.isArray(content.countries) || !content.countries.length || content.countries.length > 300 || content.countries.some((item) => typeof item !== "string" || !item.trim() || item.length > 80)) throw new PortalContentValidationError("invalidCountries", "Provide a valid country list.");
  if (!validUrl(content.supportUrl, true)) throw new PortalContentValidationError("invalidSupportUrl", "Support URL must be a relative path or HTTPS URL.");
  const translation: PortalTranslation | undefined = content.translation
    && (content.translation.source === "en-GB" || content.translation.source === "zh-CN")
    && typeof content.translation.hash === "string"
    && content.translation.hash.length > 0
    && content.translation.hash.length < 20000
    ? { source: content.translation.source, hash: content.translation.hash }
    : undefined;
  const { baseBanners } = content;
  if (baseBanners !== undefined && (["en-GB", "zh-CN"] as const).some(locale => {
    const rows = baseBanners?.[locale];
    return !Array.isArray(rows) || rows.length !== 3 || rows.some(row =>
      !row || !(["image", "eyebrow", "title", "text", "cta", "href"] as const).every(field => typeof row[field] === "string"));
  })) throw new PortalContentValidationError("invalidBannerBaseline", "Invalid banner edit baseline.");

  const draft = withCurrentBannerDefaults(content);
  return editData((data) => {
    const current = withCurrentBannerDefaults(data.portalContent || defaultPortalContent);
    const banners = baseBanners ? mergePortalBannerEdits(current.banners, draft.banners, baseBanners) : draft.banners;
    data.portalContent = withSharedBannerImages({
      banners, bannerDefaultsVersion: 1, categories: content.categories,
      countries: [...new Set(content.countries)], supportUrl: content.supportUrl,
      ...(translation ? { translation } : {}),
    });
    return data.portalContent;
  });
}

export async function userEmailExists(emailValue: string) {
  const email = emailValue.trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return false;
  const user = await readAccountByEmail(email);
  if (user !== undefined) return !!user && ["pending", "active"].includes(user.status);
  const data = await ensureProductData();
  return data.users.some((user) => user.email === email && ["pending", "active"].includes(user.status));
}

type VerificationAccount = Pick<ProductUser, "status" | "emailVerifiedAt" | "deactivatedAt" | "mergedIntoUserId">;

// Pending registrations must still enter the locked recipient check, including
// its refusal for suspended accounts. A changed address may belong to an active user.
function usesVerificationFlow(user: VerificationAccount) {
  return user.status === "pending" || canSendVerification(user);
}

function canSendVerification(user: VerificationAccount) {
  return (user.status === "pending" || user.status === "active") &&
    !user.emailVerifiedAt && !user.deactivatedAt && !user.mergedIntoUserId;
}

export async function getEmailAuthState(emailValue: string) {
  const email = normaliseEmail(emailValue);
  if (!isBusinessEmail(email)) return { exists: false, pending: false, retryAfter: 0 };
  const data = await registrationState(email) ?? await ensureProductData();
  const user = data.users.find(item => item.email === email && (item.status === "pending" || item.status === "active"));
  if (!user) return { exists: false, pending: false, retryAfter: 0 };
  return {
    exists: true, pending: user.status === "pending" || !user.emailVerifiedAt,
    retryAfter: usesVerificationFlow(user) ? verificationRetryAfter(data, user.id) : 0
  };
}

const welcomeTitle = "Welcome to Learning Guide";

function welcomeNotification(userId: string): ProductNotification {
  return { id: id("notification"), userId, title: welcomeTitle,
    body: "Your account is ready. Start with the public lesson or activate the trial.", readAt: null, createdAt: now() };
}

type RegistrationInput = { email: string; password: string; locale?: Locale; nickname?: string; role?: ProductUser["role"] };
type FirstLogin = { device: LoginDevice; browserDevice?: LoginDeviceLabels };
type RegistrationResult = { user: ProductUser & { email: string }; created: boolean; sessionToken?: string };

// The route chooses delivery and supplies any first-login metadata server-side.
export async function registerUserAttempt(input: RegistrationInput, delivery?: FirstLogin | "mail"): Promise<RegistrationResult> {
  const firstLogin = delivery === "mail" ? undefined : delivery;
  const mode = firstLogin ? "immediate" : delivery === "mail" ? "mail" : "account";
  if (firstLogin && emailVerificationRequired()) throw new Error("Email verification required.");
  const email = normaliseEmail(input.email);
  if (!isBusinessEmail(email)) throw new Error("Enter a valid email address. Use letters, numbers, dots, underscores, hyphens and one @ only.");
  validateNewPassword(input.password);
  if (input.nickname === undefined) throw new Error("Name is required.");
  const nickname = validateNickname(input.nickname);
  const role = input.role === "operator" || input.role === "teacher" ? input.role : "student";
  const existing = await readAccountByEmail(email);
  if (existing) return { user: { ...existing, email }, created: false };
  // Hash before borrowing a connection, including when the legacy store is in use.
  const hash = await passwordHash(input.password);
  const createdAt = now();
  const user: ProductUser & { email: string } = { id: id("user"), email, passwordHash: hash, nickname,
    locale: input.locale === "zh-CN" ? "zh-CN" : "en-GB", role, createdAt,
    status: firstLogin ? "active" : "pending", emailVerifiedAt: firstLogin ? createdAt : null,
    ...(firstLogin && { emailExemption: null }) };
  const prepared = firstLogin && prepareSession(user.id, firstLogin);
  // Keep the historical attempt and its cooldown, but never create a redeemable
  // link in local automatic activation. The raw session token stays out of storage.
  const initial: InitialAccess | undefined = prepared && {
    session: prepared.session, welcome: welcomeNotification(user.id),
    verification: { id: id("verify"), userId: user.id, tokenHash: hashToken(randomBytes(32).toString("base64url")),
      createdAt, expiresAt: tokenExpiry(24), usedAt: createdAt },
  };
  const created = () => ({ user, created: true, ...(prepared && { sessionToken: prepared.token }) });
  if (existing === null) {
    const result = await insertRegistration(user, initial);
    if (result) return result.created ? created() : result;
  }
  return editData(async (data, read) => {
    const current = data.users.find(item => item.email === email);
    if (current) return { user: { ...current, email }, created: false };
    if (read) await checkRegistrationDocuments(read, mode);
    data.users.push(user);
    if (initial) {
      data.verificationTokens.unshift(initial.verification);
      data.notifications.unshift(initial.welcome);
      data.sessions.push(initial.session);
    }
    return created();
  });
}

export async function registerUser(input: { email: string; password: string; locale?: Locale; nickname?: string; role?: ProductUser["role"] }) {
  return (await registerUserAttempt({ ...input, nickname: input.nickname ?? "Learner" })).user;
}

function editCompatibleProvider<T>(apply: (data: ProductData) => T) {
  return editData(async (data, read) => {
    const collections = ["accounts", "users", "verificationTokens", "passwordResetTokens"] as const;
    const { rows } = read
      ? await read<{ table_name: string }>("SELECT table_name FROM orm_rows WHERE table_name=ANY($1::text[])",
        [collections.map(name => "doc:" + name)])
      : { rows: [] };
    const overrides = collections.filter(name => rows.some(row => row.table_name === "doc:" + name));
    const before = overrides.map(name => structuredClone(data[name]));
    const result = apply(data);
    if (overrides.some((name, index) => !isDeepStrictEqual(data[name], before[index]))) {
      throw new ProductAuthError("account_unavailable", "This account is not available.");
    }
    return result;
  });
}

export async function getOrCreateSocialUser(input: SocialUserInput) {
  const email = input.provider === "wechat" ? null : input.email?.trim().toLowerCase() || null;
  if (input.provider === "google" && (!email || !/^\S+@\S+\.\S+$/.test(email))) throw new Error("The provider did not return a usable email address.");
  const apply = (data: SocialIdentityView) => {
    let account = data.accounts.find((item) => item.provider === input.provider && item.providerSubject === input.providerSubject);
    if (input.provider === "wechat" && input.wechat) {
      const { appId, openId, unionId } = input.wechat;
      if (input.providerSubject !== `${appId}:${openId}`) throw new ProductAuthError("account_unavailable", "Invalid provider identity.");
      // Migrate only legacy unscoped subjects proven by the current provider response.
      const legacy = data.accounts.filter((item) => item.provider === "wechat" && !item.wechatAppId &&
        (item.providerSubject === openId || (unionId && item.providerSubject === unionId)));
      const matches = [...new Set([...(account ? [account] : []), ...legacy])];
      if (matches.length > 1) throw new ProductAuthError("account_conflict", "Provider identity requires account review.");
      account = matches[0];
      if (account) {
        account.providerSubject = input.providerSubject;
        account.wechatAppId = appId;
        account.wechatOpenId = openId;
        if (unionId) account.wechatUnionId = unionId;
      }
    }
    if (account) {
      const user = data.users.find((item) => item.id === account.userId);
      if (!user) throw new ProductAuthError("account_unavailable", "This account is not available.");
      if (user.status === "disabled" || user.deactivatedAt || user.mergedIntoUserId) throw new ProductAuthError("account_disabled", "This account has been disabled.");
      if (user.status !== "active") throw new ProductAuthError("account_unavailable", "This account is not available.");
      if (input.provider === "wechat" && user.email?.startsWith("wechat-") && user.email.endsWith("@local.invalid")) {
        user.email = null;
        user.emailVerifiedAt = null;
      }
      // PRD 5.2: a primary email corrected by staff is never replaced by a later Google profile email.
      if (email && user.email !== email && !user.emailChange && !data.users.some((item) => item.id !== user.id && item.email === email)) {
        // Proofs belong to the destination mailbox at issuance. Close them
        // atomically with the move, retaining delivery history and cooldowns.
        retireMailboxProofs(data, user.id, now());
        user.email = email;
      }
      return user;
    }
    const emailUser = email ? data.users.find((item) => item.email === email) : null;
    if (emailUser) {
      if (emailUser.deactivatedAt) throw new ProductAuthError("account_disabled", "This account has been disabled.");
      // The Google profile has already passed verified-email validation. It can
      // therefore be attached to an existing active or pending email account,
      // including an account that was originally created through Google
      // without a password. A pending email account becomes active here because
      // Google's verified identity proves control of the same address. Disabled
      // and WeChat accounts still require the explicit conflict path.
      if (input.provider === "google" && (emailUser.status === "active" || emailUser.status === "pending") && (emailUser.status === "pending" || emailUser.emailVerifiedAt)) {
        if (emailUser.status === "pending" && !emailUser.emailVerifiedAt) {
          emailUser.passwordHash = null;
          data.sessions = data.sessions.filter(session => session.userId !== emailUser.id);
          data.verificationTokens = data.verificationTokens.filter(token => token.userId !== emailUser.id);
          data.passwordResetTokens = data.passwordResetTokens.filter(token => token.userId !== emailUser.id);
        }
        emailUser.status = "active";
        emailUser.emailVerifiedAt ||= now();
        data.accounts.push({ id: id("account"), userId: emailUser.id, provider: input.provider, providerSubject: input.providerSubject, createdAt: now() });
        return emailUser;
      }
      throw new ProductAuthError("account_conflict", `An account already uses this email. Sign in with that account before linking ${input.provider === "google" ? "Google" : "WeChat"}.`);
    }
    // Google is the explicit exception to the normal Name rule: its verified
    // email prefix identifies the first-created account. Existing Names stay put.
    const googleEmailPrefix = input.provider === "google" && email ? email.slice(0, email.indexOf("@")) : "";
    const nickname = googleEmailPrefix || (input.nickname && isValidAccountName(input.nickname) ? normaliseName(input.nickname) : "Learner");
    const user: ProductUser = { id: id("user"), email, passwordHash: null, nickname, locale: input.locale === "zh-CN" ? "zh-CN" : "en-GB", role: "student", status: "active", emailVerifiedAt: email ? now() : null, createdAt: now() };
    data.users.push(user);
    data.accounts.push({ id: id("account"), userId: user.id, provider: input.provider, providerSubject: input.providerSubject, wechatAppId: input.wechat?.appId, wechatOpenId: input.wechat?.openId, wechatUnionId: input.wechat?.unionId, createdAt: now() });
    data.notifications.unshift({ id: id("notification"), userId: user.id, title: "Welcome to Learning Guide", body: "Your account is ready. Start with the public lesson or activate the trial.", readAt: null, createdAt: now() });
    return user;
  };
  const indexed = await establishedSocialIdentity(input, email, apply);
  if (indexed) return indexed;
  const claim = await claimSocialIdentity(input, email, apply);
  if (claim?.kind === "claimed") return claim.user;
  if (claim?.kind === "established") {
    const raced = await establishedSocialIdentity(input, email, apply);
    if (raced) return raced;
  }
  return editCompatibleProvider(apply);
}

// Binds a social provider identity to an existing email-and-password account.
// Only allowed when the signed-in user's email matches the verified provider
// email, so a provider login can never take over another account.
export async function linkSocialProvider(input: { userId: string; provider: "google" | "wechat"; providerSubject: string; email: string }) {
  const email = input.email.trim().toLowerCase();
  const apply = (data: Pick<ProductData, "users" | "accounts">) => {
    const user = data.users.find((item) => item.id === input.userId);
    if (!user || !activeAccount(user) || !user.emailVerifiedAt) throw new ProductAuthError("account_unavailable", "This account is not available.");
    if (user.email !== email) throw new ProductAuthError("account_conflict", "The provider email does not match the signed-in account.");
    const existing = data.accounts.find((item) => item.provider === input.provider && item.providerSubject === input.providerSubject);
    if (existing) {
      if (existing.userId === input.userId) return user;
      throw new ProductAuthError("account_conflict", `This ${input.provider === "google" ? "Google" : "WeChat"} identity is already linked to another Learning Guide account.`);
    }
    data.accounts.push({ id: id("account"), userId: user.id, provider: input.provider, providerSubject: input.providerSubject, createdAt: now() });
    return user;
  };
  return await linkProviderIdentity(input.userId, input.provider, input.providerSubject, apply) ?? await editCompatibleProvider(apply);
}

export async function socialProvidersForUser(userId: string): Promise<Array<"google" | "wechat">> {
  const accounts = await readProviderIdentities(userId) ?? (await ensureProductData()).accounts.filter(item => item.userId === userId);
  return accounts.map(item => item.provider);
}

function tokenExpiry(hours: number) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

const resetCooldown = "Please wait before requesting another verification email.";

async function reservePasswordReset(userId: string, enforceCooldown: boolean, eligible: (user: ProductUser) => boolean) {
  const raw = randomBytes(32).toString("base64url");
  const reserve = (user: ProductUser, latest?: ProductToken): ProductToken | null => {
    if (!eligible(user)) return null;
    if (enforceCooldown && latest && Date.now() - Date.parse(latest.createdAt) < 60_000) throw new Error(resetCooldown);
    return { id: id("reset"), userId, tokenHash: hashToken(raw), createdAt: now(), expiresAt: tokenExpiry(1), usedAt: null };
  };
  const reserved = await reserveResetRow(userId, reserve);
  if (reserved !== undefined) return reserved ? raw : null;
  return editData(data => {
    const user = data.users.find(item => item.id === userId);
    const token = user && reserve(user, data.passwordResetTokens.find(item => item.userId === userId));
    if (!token) return null;
    for (const item of data.passwordResetTokens) {
      if (item.userId === userId && !item.usedAt) item.usedAt = token.createdAt;
    }
    data.passwordResetTokens.unshift(token);
    return raw;
  });
}


function verificationRetryAfter(data: { verificationTokens: readonly Pick<ProductToken, "userId" | "createdAt">[] }, userId: string) {
  const latest = data.verificationTokens.find((item) => item.userId === userId);
  if (!latest) return 0;
  return Math.max(0, Math.ceil((Date.parse(latest.createdAt) + 60_000 - Date.now()) / 1000));
}

const verificationWindowStart = () => Date.now() - 24 * 60 * 60 * 1000;

function verificationDailyCount(data: Pick<ProductData, "verificationTokens">, userId: string) {
  const since = verificationWindowStart();
  return data.verificationTokens.filter((item) => item.userId === userId && new Date(item.createdAt).getTime() >= since).length;
}

/** A single-use password reset (or first-password) token for one learner, minted for a Backoffice request (PRD 5.3). */
export async function issuePasswordResetToken(userId: string, recipient?: string) {
  const raw = await reservePasswordReset(userId, true, user =>
    recipient === undefined || (user.email === recipient && !!user.emailVerifiedAt && !user.deactivatedAt));
  if (!raw) throw new Error("Password reset recipient changed.");
  return raw;
}

async function editVerification<T>(owner: string | undefined, read: VerificationRead, apply: (view: VerificationView) => T) {
  if (owner) {
    const result = await changeVerification(owner, read, apply);
    if (result) return result.value;
  }
  return editData(apply);
}

// Reserve an attempt before SMTP so concurrent requests share the cooldown. A
// reservation has no redeemable hash until the mail provider accepts the send.
async function createVerificationAttempt(userId: string, enforceCooldown: boolean, recipient?: string) {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const reservationId = id("verify");
  const attemptsSince = new Date(verificationWindowStart()).toISOString();
  const previousIds = await editVerification(userId, { attemptsSince }, data => {
    if (recipient !== undefined) {
      const owner = data.users.find(user => user.id === userId);
      if (!owner || owner.email !== recipient || !canSendVerification(owner)) {
        throw new Error("Verification recipient changed.");
      }
    }
    const retryAfter = verificationRetryAfter(data, userId);
    if (enforceCooldown && retryAfter > 0) throw new Error(`VERIFICATION_COOLDOWN:${retryAfter}`);
    if (verificationDailyCount(data, userId) >= 10) throw new Error("VERIFICATION_DAILY_LIMIT");
    const issuedAt = now();
    const previous = data.verificationTokens.filter(item => item.userId === userId && !item.usedAt);
    if (recipient === undefined) for (const item of previous) item.usedAt = issuedAt;
    data.verificationTokens.unshift({
      id: reservationId, userId, tokenHash: recipient === undefined ? tokenHash : "pending:" + tokenHash,
      expiresAt: tokenExpiry(24), usedAt: null, createdAt: issuedAt
    });
    return previous.map(item => item.id);
  });
  return { reservationId, rawToken, tokenHash, previousIds };
}

export async function issueEmailVerificationToken(userId: string, enforceCooldown = false) {
  return (await createVerificationAttempt(userId, enforceCooldown)).rawToken;
}

export async function prepareVerificationEmail(userId: string, recipient: string, enforceCooldown = true) {
  const attempt = await createVerificationAttempt(userId, enforceCooldown, recipient);
  return async (send: (token: string) => Promise<unknown>) => {
    await send(attempt.rawToken);
    await editVerification(userId, {}, data => {
      const reservation = data.verificationTokens.find(item => item.id === attempt.reservationId);
      // An activation, email change, or newer accepted message may have won
      // while SMTP was in flight. Never revive an invalidated reservation.
      if (!reservation || reservation.usedAt) return;
      reservation.tokenHash = attempt.tokenHash;
      const previous = new Set(attempt.previousIds);
      const acceptedAt = now();
      for (const item of data.verificationTokens) {
        if (!item.usedAt && previous.has(item.id)) item.usedAt = acceptedAt;
      }
    });
  };
}

export async function requestEmailVerification(emailValue: string) {
  const email = emailValue.trim().toLowerCase();
  const data = await registrationState(email) ?? await ensureProductData();
  const user = data.users.find(item => item.email === email && usesVerificationFlow(item));
  if (!user?.email) return { accepted: true as const, delivery: null, retryAfter: 0 };
  try {
    const send = await prepareVerificationEmail(user.id, user.email);
    return { accepted: true as const, delivery: { email: user.email, send }, retryAfter: 60 };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("VERIFICATION_COOLDOWN:")) {
      return { accepted: false as const, retryAfter: Number(error.message.split(":")[1]), code: "cooldown" as const };
    }
    if (error instanceof Error && error.message === "VERIFICATION_DAILY_LIMIT") {
      return { accepted: false as const, retryAfter: 0, code: "daily_limit" as const };
    }
    throw error;
  }
}

// Imported collections may predate the unique digest constraint. Never
// resolve a conflicting proof by array order or retarget it after preflight.
function uniqueProof(links: ProductToken[], hash: string, owner?: string) {
  let match: ProductToken | undefined;
  for (const link of links) {
    if (link.tokenHash !== hash) continue;
    if (match || (owner !== undefined && owner !== link.userId)) return undefined;
    match = link;
  }
  return match;
}

export async function verifyEmailToken(rawToken: string) {
  const hash = hashToken(rawToken);
  const owner = await verificationOwner(hash);
  if (owner === null) throw new Error("This verification link is invalid or has expired.");
  return editVerification(owner, { welcomeTitle }, data => {
    const token = uniqueProof(data.verificationTokens, hash, owner);
    if (!token || token.usedAt || !(Date.parse(token.expiresAt) > Date.now())) {
      throw new Error("This verification link is invalid or has expired.");
    }
    const user = data.users.find((item) => item.id === token.userId);
    if (!user) throw new Error("User not found.");
    token.usedAt = now();
    user.emailVerifiedAt = now();
    user.emailExemption = null;
    user.status = "active";
    for (const item of data.verificationTokens) {
      if (item.userId === user.id && !item.usedAt) item.usedAt = token.usedAt;
    }
    if (!data.notifications.some((item) => item.userId === user.id && item.title === welcomeTitle)) {
      data.notifications.unshift(welcomeNotification(user.id));
    }
    return user;
  });
}

export async function requestPasswordReset(emailValue: string, enforceCooldown = false) {
  const email = emailValue.trim().toLowerCase();
  // A verified provider email can establish the first password. A pending
  // mailbox may also activate by receiving the link. Recheck the recipient
  // inside the transaction in case the address changed after the lookup.
  const eligible = (u: ProductUser) => u.email === email && (u.status === "active" || u.status === "pending") && !u.deactivatedAt;
  const indexed = await readAccountByEmail(email);
  const user = indexed === undefined ? (await ensureProductData()).users.find(eligible) : indexed;
  if (!user?.email || !eligible(user)) return { accepted: true, token: null };
  try {
    return { accepted: true, token: await reservePasswordReset(user.id, enforceCooldown, eligible) };
  } catch (error) {
    if (enforceCooldown && error instanceof Error && error.message === resetCooldown) return { accepted: true, token: null };
    throw error;
  }
}

export async function resetPassword(rawToken: string, newPassword: string) {
  validateNewPassword(newPassword);
  const hash = hashToken(rawToken);
  const invalid = "This password reset link is invalid or has expired.";
  const valid = (link: ProductToken | null) => link?.tokenHash === hash && !link.usedAt && Date.parse(link.expiresAt) > Date.now();
  const apply = (user: ProductUser, link: ProductToken | null, encoded: string) => {
    if (!link || !valid(link)) throw new Error(invalid);
    link.usedAt = now();
    user.passwordHash = encoded;
    // Completing the reset proves mailbox ownership even before activation.
    if (!user.emailVerifiedAt) user.emailVerifiedAt = now();
    if (user.status === "pending") user.status = "active";
  };
  const link = await readResetLink(hash);
  let encoded: string | undefined;
  if (link !== undefined) {
    if (!link || !valid(link)) throw new Error(invalid);
    // No connection or lock while scrypt runs. Re-read and recheck after
    // taking the same account lock as concurrent login and password changes.
    const next = await passwordHash(newPassword);
    const user = await consumeResetRow(link, (account, current) => apply(account, current, next));
    if (user) return user;
    encoded = next;
  }
  return editData(async data => {
    const token = uniqueProof(data.passwordResetTokens, hash, link?.userId);
    if (!token || (link && link.id !== token.id) || !valid(token)) throw new Error(invalid);
    const user = data.users.find(item => item.id === token.userId);
    if (!user) throw new Error("User not found.");
    apply(user, token, encoded ?? await passwordHash(newPassword));
    data.sessions = data.sessions.filter(session => session.userId !== user.id);
    return user;
  });
}


export async function updateUserProfile(input: Omit<ProfileUpdateRequest, "educationalBackground"> & { userId: string; educationalBackground?: unknown }) {
  const { userId } = input;
  const educationalBackground = parseEducationalBackground(input.educationalBackground);
  if (input.educationalBackground != null && !educationalBackground) {
    throw new ProfileError("EDUCATIONAL_BACKGROUND_INVALID", "Select an educational field in the chosen category.");
  }
  // Older profile-only forms submit two empty password fields.
  const newPassword = input.newPassword === "" && !input.currentPassword ? undefined : input.newPassword;
  const incorrect = () => new ProfileError("CURRENT_PASSWORD_INCORRECT", "Current password is incorrect.");
  let verifiedHash: ProductUser["passwordHash"] | undefined;
  if (newPassword !== undefined) {
    const row = await readAccountById(userId);
    const previous = row === undefined ? (await ensureProductData()).users.find(user => user.id === userId) : row;
    if (!previous) throw new Error("User not found.");
    const issue = passwordIssue(newPassword, "new");
    if (issue) throw new ProfileError(`NEW_${issue}`, passwordDescriptions[issue]);
    if (!input.currentPassword || !(await passwordMatches(input.currentPassword, previous.passwordHash))) throw incorrect();
    verifiedHash = previous.passwordHash;
  }
  // Whitelist only supplied fields. Missing properties must survive concurrent edits.
  const patch: Partial<ProductUser> = {};
  if (input.nickname !== undefined) patch.nickname = validateNickname(input.nickname ?? "");
  if (input.locale !== undefined) patch.locale = input.locale === "zh-CN" ? "zh-CN" : "en-GB";
  if (input.country !== undefined) patch.country = input.country?.trim() || null;
  const suggestedCountry = input.countryIfUnset;
  if (suggestedCountry !== undefined &&
      (input.country !== undefined || typeof suggestedCountry !== "string" || !isCountryRegionCode(suggestedCountry))) {
    throw new Error("Invalid suggested country.");
  }
  if (input.ageRange !== undefined) patch.ageRange = input.ageRange?.trim() || null;
  if (input.education !== undefined) patch.education = input.education?.trim() || null;
  if (input.educationalBackground !== undefined) patch.educationalBackground = educationalBackground ?? null;
  if (input.areasOfInterest !== undefined) {
    patch.areasOfInterest = [...new Set((input.areasOfInterest || []).map(item => item.trim()).filter(Boolean))].slice(0, 5);
  }
  // Both scrypt calls run before taking a connection or a write lock. Only
  // apply requested fields to the current record, never the preflight copy.
  if (newPassword !== undefined) patch.passwordHash = await passwordHash(newPassword);
  if (!suggestedCountry && !Object.keys(patch).length) throw new Error("No profile changes supplied.");
  return writeProfileRow(userId, current => {
    if (!current || current.status === "disabled" || current.deactivatedAt) {
      throw new ProfileError("ACCOUNT_INACTIVE", "Sign in is required.");
    }
    if (newPassword !== undefined && current.passwordHash !== verifiedHash) throw incorrect();
    if (suggestedCountry && !current.country) patch.country = suggestedCountry;
    return { ...current, ...patch };
  }, newPassword !== undefined);
}

export async function saveUserAvatar(userId: string, buffer: Buffer, contentType: "image/jpeg" | "image/png" | "image/webp", expectedVersion?: string) {
  const user = await getUserById(userId);
  if (!user || user.status !== "active" || user.deactivatedAt || user.mergedIntoUserId) throw new Error("Avatar account unavailable.");
  if (expectedVersion !== undefined && avatarVersion(user) !== expectedVersion) throw new AvatarChanged();
  return changeAvatar(userId, { bytes: buffer, type: contentType }, expectedVersion);
}

export async function removeUserAvatar(userId: string, expectedVersion?: string) {
  return changeAvatar(userId, undefined, expectedVersion);
}

export async function getUserAvatar(userId: string) {
  let user = await getUserById(userId);
  for (let attempt = 0; ; attempt++) {
    if (!user?.avatarPath || !user.avatarContentType || user.status !== "active" || user.deactivatedAt || user.mergedIntoUserId) return null;
    const file = avatarFile(userId, user.avatarPath);
    try { return { buffer: await readBinary(file), contentType: user.avatarContentType }; }
    catch (error) {
      // A concurrent replacement can retire the object after we resolved its
      // pointer. Retry the new pointer once, never mask an outage as no image.
      if (!attempt) {
        const fresh = await getUserById(userId);
        if (fresh?.avatarPath !== user.avatarPath) { user = fresh; continue; }
      }
      if (isS3ObjectMissing(error) || (error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
      throw error;
    }
  }
}

export async function authenticateUser(emailValue: string, password: string) {
  if (!isBusinessEmail(emailValue)) throw new Error("Enter a valid email address.");
  const email = normaliseEmail(emailValue);
  const account = await readPasswordAccount(email);
  const user = account === undefined ? (await ensureProductData()).users.find(item => item.email === email) : account;
  if (!user || !(await passwordMatches(password, user.passwordHash))) throw new Error("Email or password is incorrect.");
  if (user.deactivatedAt) throw new Error("This account is not available.");
  if (user.status === "pending" || !user.emailVerifiedAt) throw new Error("Verify your email address before signing in.");
  if (user.status !== "active") throw new Error("This account is not available.");
  return user;
}

function canReceiveBinding(user: ProductUser) {
  return activeAccount(user) && user.role === "student" && Boolean(user.emailVerifiedAt);
}

export async function issueEmailBinding(userId: string, emailValue: string, deliveryPending = false) {
  const email = emailValue.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error("invalid_email");
  const reserve = (data: Pick<ProductData, "users" | "accounts" | "emailBindingTokens">) => {
    const user = data.users.find(user => user.id === userId && activeAccount(user));
    if (!user || !data.accounts.some(account => account.userId === userId && account.provider === "wechat")) throw new Error("unauthorised");
    if (user.email && user.emailVerifiedAt) throw new Error("already_bound");
    const accounts = data.accounts.filter(account => account.userId === userId);
    if (accounts.length !== 1 || accounts[0].provider !== "wechat" || user.passwordHash || user.role !== "student") throw new Error("account_unavailable");
    const targets = data.users.filter(other => other.id !== userId && other.email?.toLowerCase() === email);
    if (targets.length > 1) throw new Error("account_conflict");
    const target = targets[0];
    if (target && (!canReceiveBinding(target))) throw new Error("account_unavailable");
    const latest = data.emailBindingTokens.find(token => token.userId === userId);
    if (latest && Date.now() - new Date(latest.createdAt).getTime() < 60_000) throw new Error("cooldown");
    const rawToken = randomBytes(32).toString("base64url");
    // Keep the storage key stable so replacing a request also masks its
    // historical copy in product.json. The old digest no longer resolves.
    const token: BindingToken = { id: latest?.id ?? id("binding"), userId, email, accountId: accounts[0].id,
      deliveryPending, targetUserId: target?.id ?? null, tokenHash: hashToken(rawToken),
      expiresAt: tokenExpiry(24), createdAt: now(), usedAt: null };
    data.emailBindingTokens = [token, ...data.emailBindingTokens.filter(item => item.userId !== userId)];
    return { token: rawToken, email };
  };
  return await bindingRequest(userId, email, reserve) ?? await editData(async (data, read) => {
    await assertBindingDocuments(read);
    return reserve(data);
  });
}

// Complete only the exact submission. A slow receipt must not change a newer
// request or undo a confirmation already completed on a different device.
export async function acknowledgeBindingDelivery(rawToken: string) {
  const digest = hashToken(rawToken);
  const acknowledge = (request: BindingToken | null | undefined) => {
    if (!request || !(Date.parse(request.expiresAt) > Date.now())) throw new Error("email_unavailable");
    if (request.usedAt) throw new Error("already_bound");
    request.deliveryPending = false;
  };
  if (await bindingDelivery(digest, acknowledge)) return;
  await editData(async (data, read) => {
    await assertBindingDocuments(read);
    acknowledge(uniqueBindingToken(data.emailBindingTokens, digest));
  });
}

function uniqueBindingToken(tokens: BindingToken[], digest: string) {
  const matches = tokens.filter(token => token.tokenHash === digest);
  return matches.length === 1 ? matches[0] : undefined;
}

export async function getPendingEmailBinding(userId: string) {
  const visible = (item: BindingToken) => !item.usedAt && !item.deliveryPending && Date.parse(item.expiresAt) > Date.now();
  const indexed = await bindingPending(userId);
  const token = indexed === undefined
    ? (await ensureProductData()).emailBindingTokens.find(item => item.userId === userId && visible(item))
    : indexed;
  if (!token || !visible(token)) return null;
  const elapsedSeconds = Math.floor((Date.now() - new Date(token.createdAt).getTime()) / 1000);
  return { email: token.email, retryAfter: Math.max(0, 60 - elapsedSeconds) };
}

export async function confirmEmailBinding(rawToken: string, options: { confirmed?: boolean; sessionToken?: string } = {}): Promise<EmailBindingResult> {
  if (options.confirmed !== true) throw new Error("confirmation_required");
  const digest = hashToken(rawToken);
  const sessionDigest = options.sessionToken ? hashToken(options.sessionToken) : undefined;
  const apply = async (data: BindingConfirmationView, token: BindingToken | null | undefined,
    hasHistory: (userId: string) => Promise<boolean>): Promise<EmailBindingResult> => {
    if (!token) throw new Error("invalid_link");
    const session = sessionDigest ? data.sessions.find(item => item.tokenHash === sessionDigest && Date.parse(item.expiresAt) > Date.now()) : undefined;
    if (token.usedAt && token.completedUserId) {
      const completed = data.users.find(user => user.id === token.completedUserId && activeAccount(user) && user.email === token.email && user.emailVerifiedAt);
      if (!completed) throw new Error("invalid_link");
      return { userId: completed.id, alreadyBound: true, merged: completed.id !== token.userId, sameUser: session?.userId === completed.id };
    }
    if (token.usedAt || !(Date.parse(token.expiresAt) > Date.now())) throw new Error("invalid_link");
    const user = data.users.find(user => user.id === token.userId && activeAccount(user));
    if (!user) throw new Error("invalid_link");
    if (user.email && user.emailVerifiedAt) throw new Error("already_bound");
    const accounts = data.accounts.filter(account => account.userId === user.id);
    const account = accounts[0];
    if (accounts.length !== 1 || account.provider !== "wechat" || account.id !== token.accountId || user.passwordHash || user.role !== "student") throw new Error("account_conflict");
    const owners = data.users.filter(other => other.id !== user.id && other.email?.toLowerCase() === token.email);
    if (owners.length > 1) throw new Error("account_conflict");
    const target = owners[0];
    // Never silently retarget a link after another registration or email change.
    if ((target?.id || null) !== token.targetUserId) throw new Error("email_in_use");
    let sessionToken: string | undefined;
    if (target) {
      if (!canReceiveBinding(target)) throw new Error("account_unavailable");
      if (data.accounts.some(other => other.userId === target.id && other.provider === "wechat")) throw new Error("account_conflict");
      if (Object.keys(user.courseLearningModes || {}).length
        || Object.keys(user.courseLearningModePreferences || {}).length
        || await hasHistory(user.id)) throw new Error("source_has_history");
      account.userId = target.id;
      user.status = "disabled";
      user.mergedIntoUserId = target.id;
      user.mergedAt = now();
      if (session?.userId === user.id) {
        sessionToken = randomBytes(32).toString("base64url");
        const createdAt = now();
        data.sessions.push({ id: id("session"), tokenHash: hashToken(sessionToken), userId: target.id, createdAt, expiresAt: addMonths(createdAt, 1), device: session.device, browserDevice: session.browserDevice });
      }
    } else {
      user.email = token.email;
      user.emailVerifiedAt = now();
    }
    token.usedAt = now();
    token.completedUserId = target?.id || user.id;
    return { userId: token.completedUserId, alreadyBound: false, merged: Boolean(target), sameUser: Boolean(sessionToken) || session?.userId === token.completedUserId, sessionToken };
  };
  const result = await bindingConfirmation(digest, sessionDigest, apply);
  if (result !== undefined) return result;
  return editData(async (data, read) => {
    await assertBindingDocuments(read);
    const token = uniqueBindingToken(data.emailBindingTokens, digest);
    const priorEmail = token && data.users.find(user => user.id === token.userId)?.email;
    const outcome = await apply(data, token, async userId => {
      const history = [data.quotes, data.orders, data.subscriptions, data.entitlements, data.studyRecords, data.studyEvents, data.conversations];
      return history.some(rows => rows.some(row => row.userId === userId))
        || data.courses.some(course => course.authorIds?.includes(userId))
        || Boolean(data.authoringActivities?.some(row => row.actorId === userId || row.targetUserId === userId))
        || data.notifications.some(row => row.userId === userId && row.title !== "Welcome to Learning Guide")
        || await hasIndependentEmailBindingHistory(userId, data.courses.map(course => course.id), read);
    });
    if (outcome.merged && !outcome.alreadyBound && token) {
      const userId = token.userId;
      data.sessions = data.sessions.filter(item => item.userId !== userId);
      data.verificationTokens = data.verificationTokens.filter(item => item.userId !== userId);
      data.passwordResetTokens = data.passwordResetTokens.filter(item => item.userId !== userId);
      data.emailBindingTokens = data.emailBindingTokens.filter(item => item.userId !== userId || item.id === token.id);
      data.notifications = data.notifications.filter(item => item.userId !== userId);
    } else if (!outcome.alreadyBound && token?.usedAt && priorEmail?.trim().toLowerCase() !== token.email) {
      const changed = retireMailboxProofs(data, token.userId, token.usedAt);
      if (changed.length) await assertBindingDocuments(read, changed);
    }
    return outcome;
  });
}

/**
 * With the Admin projection switched on, catalogue and detail reads may come from
 * the read-only mirror (§4.5 of the Sandbox plan). Every other environment keeps
 * reading only local rows, so `PORTAL_COURSE_SOURCE` unset is byte-for-byte today's
 * behaviour. Mirrored rows are never exposed when the source is `store`.
 */
type CourseVisibility = Pick<ProductCourse, "id" | "slug" | "origin" | "adminCourseId" | "adminConflictedId" |
  "adminCatalogueUnavailable" | "adminHidden">;

export function learnerCourses<T extends CourseVisibility>(courses: T[], adminMode = adminCatalogueEnabled(), includeHidden = false) {
  if (!adminMode) return courses.filter(course => course.origin !== "admin");
  const shadowed = new Set<string>();
  const ids = new Set<string>();
  const ambiguous = new Set<string>();
  for (const course of courses) {
    if (ids.has(course.id)) ambiguous.add(course.id);
    ids.add(course.id);
    if (course.origin !== "admin") continue;
    // Archived mirrors are tombstones too. A hidden local copy must never supply
    // its syllabus, category or access policy in place of an Admin course.
    shadowed.add(course.slug);
    shadowed.add(course.id);
    if (course.adminConflictedId) shadowed.add(course.adminConflictedId);
  }
  return courses.filter(course => !ambiguous.has(course.id) && (course.origin === "admin"
    ? Boolean(course.adminCourseId) && !course.adminCatalogueUnavailable && (includeHidden || !course.adminHidden)
    : !shadowed.has(course.slug) && !shadowed.has(course.id)));
}

function publishedCourseById(data: Pick<ProductData, "courses">, courseId: string, includeHidden = false) {
  // Only route lookups accept a slug. Access, progress and bookmarks require a
  // canonical ID, even when that slug points at a valid but different course.
  return learnerCourses(data.courses, adminCatalogueEnabled(), includeHidden).find(course => course.id === courseId && course.status === "published");
}

type StudyView = Pick<BookmarkView, "courses" | "adminCatalogueSnapshot">;

// An interrupted scan can leave a known UUID beyond the last verified page.
// That row is only a lookup key. A per-course denial or an ambiguous ID
// cannot be bypassed this way, and no caller can read its cached syllabus.
function studyLookup(data: StudyView, courseId: string) {
  const visible = publishedCourseById(data, courseId, true);
  if (visible || !adminCatalogueEnabled()) return visible;
  const boundary = data.adminCatalogueSnapshot?.interruptedAfterId;
  if (!boundary) return undefined;
  const rows = data.courses.filter(row => row.id === courseId);
  const [row] = rows;
  if (rows.length === 1 && row.origin === "admin" && row.adminCatalogueUnavailable && row.adminCourseId
    && row.adminCourseId > boundary && row.status === "published" && !row.archivedAt) return row;
}

function sameStudyPermissions(left: ProductCourse, right: ProductCourse) {
  return left.id === right.id && left.adminCourseId === right.adminCourseId
    && Boolean(left.adminHidden) === Boolean(right.adminHidden)
    && left.category === right.category && Boolean(left.categoryUnmapped) === Boolean(right.categoryUnmapped);
}

// An open tab can outlive a publication or trial. Check only its Admin UUID
// outside the write lock, then recheck the mirror in the caller's snapshot.
async function verifyStudyCourse(courseId: string, userId?: string, signal?: AbortSignal,
  scoped?: Awaited<ReturnType<typeof readLessonView>>) {
  if (!adminCatalogueEnabled()) return "local" as const;
  const view = userId && !scoped ? await readIndexedBookmark(userId, courseId) : undefined;
  // Aliases need all shadowing candidates. Hidden editions require this
  // learner's enrolment evidence, even when the aggregate record is missing.
  const full = scoped ?? (view?.courses[0]?.origin === "admin" ? undefined : await readLessonView(courseId, userId));
  const before = full ?? view!;
  const course = studyLookup(before, courseId);
  if (!course) {
    // A partial scan withholds the mirror from ordinary lookups. It has not
    // confirmed withdrawal, and cannot authorize a detail request either.
    const withheld = before.courses.find(row => row.id === courseId && row.origin === "admin" && row.adminCatalogueUnavailable);
    if (!withheld || (withheld.adminHidden && (!userId || !full || !canAccessHiddenCourse(full, userId, withheld)))) return null;
    return undefined;
  }
  if (course.origin !== "admin") return "local" as const;
  if (!course.adminCourseId || course.adminHidden && (!userId || !full || !canAccessHiddenCourse(full, userId, course))) return null;
  try {
    if (deliverySource()) {
      if (course.adminCatalogueUnavailable || !hasCurrentSyllabus(course) || !await deliveryReady() || signal?.aborted) return undefined;
      return { course, source: course };
    }
    const detail = await getAdminCourse(course.adminCourseId, Boolean(course.adminHidden), signal);
    if (signal?.aborted || !Array.isArray(detail.sections)) return undefined;
    const projected = toProductCourseDetail(detail, now(), course);
    if (!sameStudyPermissions(projected, course)) return null;
    // Admin's UUID response owns the current edition. A rename or new
    // publication does not revoke access. The bookmark resolver checks the
    // submitted lesson content hash against this live edition before saving.
    if (course.adminPublishedVersionId && !projected.adminPublishedVersionId) return undefined;
    const sameEdition = projected.adminPublishedVersionId === course.adminPublishedVersionId;
    if (!hasCurrentSyllabus(projected) || ((sameEdition || projected.catalogueLessonCount === undefined)
      && !syllabusMatchesSummary(course, projected.sections))) return undefined;
    return { course: projected, source: course };
  } catch (error) {
    // An unavailable verifier cannot authorize a read/write. Unlike a
    // confirmed withdrawal, it must not tell the browser to erase its queue.
    if (error instanceof AdminCatalogueError && error.status === 404) return null;
    return undefined;
  }
}

// Only reads within one server render share verification. Writes always recheck.
const verifyStudyCourseForRender = cache(verifyStudyCourse);

function studyCourseById(data: StudyView, courseId: string, verified: Awaited<ReturnType<typeof verifyStudyCourse>>) {
  const current = studyLookup(data, courseId);
  if (!current || !verified) return undefined;
  if (verified === "local") return current.origin === "admin" ? undefined : current;
  const { source } = verified;
  if (current.origin !== "admin" || !sameStudyPermissions(current, source)
    || current.adminAccessRevision !== source.adminAccessRevision || current.adminPublishedVersionId !== source.adminPublishedVersionId
    || current.slug !== source.slug || current.catalogueLessonCount !== source.catalogueLessonCount) return undefined;
  return verified.course;
}

export function findVisibleCourse(courses: ProductCourse[], slugOrId: string, adminMode: boolean, includeHidden = false) {
  const visible = learnerCourses(courses, adminMode, includeHidden);
  const exact = visible.find(course => course.id === slugOrId);
  if (exact) return exact;
  // An unverified mirror still owns its aliases until withdrawal is confirmed.
  if (adminMode && courses.some(course => course.origin === "admin" && course.status === "published"
    && course.adminCatalogueUnavailable && course.slug === slugOrId)) return null;
  const aliases = visible.filter(course => course.slug === slugOrId);
  const published = aliases.filter(course => course.status === "published");
  if (published.length > 1) return null;
  return published[0] ?? aliases[0] ?? null;
}

async function ensureCourseSourceSynced() {
  if (!adminCatalogueEnabled()) return true;
  const { syncCatalogueIfStale } = await import("./adminCourseMirror");
  return syncCatalogueIfStale();
}

async function ensureCourseSourceFresh(slugOrId: string) {
  if (!adminCatalogueEnabled()) return true;
  const { refreshCourseIfStale } = await import("./adminCourseMirror");
  return refreshCourseIfStale(slugOrId);
}

export function listPublishedCourses(): Promise<ProductCourse[]>;
export function listPublishedCourses(projection: "card"): Promise<CatalogueCardCourse[]>;
export async function listPublishedCourses(projection?: "card") {
  const adminMode = adminCatalogueEnabled();
  const verified = await ensureCourseSourceSynced();
  const indexed = projection === "card" ? await readCatalogueCardRows() : await readCatalogueRows(false);
  const data = indexed ?? await ensureProductData();
  return learnerCourses(data.courses, adminMode).filter(course => course.status === "published" && (verified || course.origin !== "admin"));
}

export async function listPreviewCourseRecommendations(course: Pick<ProductCourse, "id" | "categoryId" | "category">) {
  const sameCategory: CatalogueCardCourse[] = [];
  const otherCategories: CatalogueCardCourse[] = [];
  for (const candidate of await listPublishedCourses("card")) {
    if (candidate.id === course.id) continue;
    const matchesCategory = course.categoryId && candidate.categoryId
      ? candidate.categoryId === course.categoryId
      : Boolean(course.category) && candidate.category === course.category;
    (matchesCategory ? sameCategory : otherCategories).push(candidate);
  }
  return [...sameCategory, ...otherCategories].slice(0, 2);
}

function forCourseDetail(course: ProductCourse | null, verified: boolean) {
  if (course?.origin === "admin" && (!verified || course.status !== "published" || !hasCurrentSyllabus(course))) return null;
  return course;
}

export async function getProductCourse(slug: string, purpose: "catalogue" | "public-lesson" = "catalogue") {
  const adminMode = adminCatalogueEnabled();
  if (adminMode && purpose === "public-lesson") {
    const { readPublicLessonCourse } = await import("./adminCourseMirror");
    return readPublicLessonCourse(slug);
  }
  const verified = await ensureCourseSourceFresh(slug);
  const { courses } = await readCourseView(slug);
  const course = findVisibleCourse(courses, slug, adminMode);
  if (adminMode && course?.origin === "admin" && (!verified || course.status !== "published" || !hasCurrentSyllabus(course))) return null;
  return course;
}

/** A known Hidden publication must behave as a missing public course. */
export async function isHiddenAdminCourse(slug: string) {
  if (!adminCatalogueEnabled()) return false;
  const { courses } = await readCourseView(slug);
  const course = findVisibleCourse(courses, slug, true, true);
  return course?.origin === "admin" && course.status === "published" && course.adminHidden === true;
}

const readLessonForRender = cache(readLessonView);

async function learnerCourseAccess(courseId: string, userId?: string, signal?: AbortSignal, allowAlias = false, assessment = false) {
  let initial: Awaited<ReturnType<typeof readLessonView>> | undefined;
  if (signal?.aborted) return { status: "unavailable" } as const;
  if (adminCatalogueEnabled()) {
    // An exact mapping is enough to skip discovery. The live verification and
    // the access snapshot below must still run, even for an established course.
    // Reuse this learner's scoped enrolment for verification. A bookmark projection
    // intentionally omits hidden courses and would consult the legacy file.
    initial = signal || assessment ? await readLessonView(courseId, userId) : await readLessonForRender(courseId, userId);
    const before = initial.courses;
    if (allowAlias && !before.some(row => row.id === courseId)) {
      courseId = findVisibleCourse(before, courseId, true, true)?.id ?? courseId;
    }
    // Only discover a missing mapping. Reading an established course must
    // neither scan the catalogue nor write a projection back into the mirror.
    if (!before.some(row => row.id === courseId)) {
      if (!await ensureCourseSourceSynced() || signal?.aborted) return { status: "unavailable" } as const;
      const discovered = await readLessonView(courseId, userId);
      initial = discovered;
      const match = allowAlias ? findVisibleCourse(discovered.courses, courseId, true, true)
        : discovered.courses.find(row => row.id === courseId);
      if (!match) return discovered.adminCatalogueSnapshot?.completeness === "partial"
        ? { status: "unavailable" } as const : { status: "missing" } as const;
      courseId = match.id;
    }
  }
  const verify = signal || assessment ? verifyStudyCourse : verifyStudyCourseForRender;
  const verified = await verify(courseId, userId, signal, initial);
  if (signal?.aborted || verified === undefined) return { status: "unavailable" } as const;
  if (verified === null) return { status: "missing" } as const;
  // Assessments recheck ordered grants, including changes during the Admin request.
  let rows = !assessment && userId && canUseStudyRows(verified) ? await readIndexedStudy(userId, courseId) : undefined;
  if (rows) {
    const local = rows.courses[0];
    // In local mode an Admin row can hide a valid slug match from a slice.
    // Multiple covering grants need the aggregate's order for source, device and expiry.
    if ((verified === "local" && local.origin === "admin") ||
        rows.entitlements.filter(grant => grant.state === "active" && learningGrantCoversCourse(grant, local)).length > 1) {
      rows = undefined;
    }
  }
  const source: StudySource = rows ? { kind: "indexed", data: rows } : { kind: "full", data: await readLessonView(courseId, userId) };
  const { data } = source;
  if (signal?.aborted) return { status: "unavailable" } as const;
  if (allowAlias && verified === "local" && !adminCatalogueEnabled()) {
    courseId = findVisibleCourse(data.courses, courseId, false)?.id ?? courseId;
  }
  const course = studyCourseById(data, courseId, verified);
  if (!course) return verified !== "local" && data.courses.some(row => row.id === courseId && row.status === "published")
    ? { status: "unavailable" } as const : { status: "missing" } as const;
  const grant = !userId ? null : source.kind === "indexed"
    ? activeGrantForCourse(source.data, userId, course) : learningGrantForCourse(source.data, userId, course);
  if (course.adminHidden && !grant) return { status: "missing" } as const;
  return { status: "available", course, grant, source, verified } as const;
}

export async function readAssessmentCourseAccess(courseKey: string, userId: string) {
  if (adminCatalogueEnabled()) {
    const access = await learnerCourseAccess(courseKey, userId, undefined, true, true);
    if (access.status === "unavailable") return undefined;
    return access.status === "available" ? { course: access.course, entitled: Boolean(access.grant) } : null;
  }
  const data = await readCourseView(courseKey, userId);
  const course = findVisibleCourse(data.courses, courseKey, false);
  if (!course || course.status !== "published") return null;
  return { course, entitled: Boolean(learningGrantForCourse(data, userId, course)) };
}

export type LessonSessionEntryOptions = { entryLesson?: "first" | "public" };

/** Resolve the route, current publication, rights and progress together. Never
 * infer a trial from a failed second lookup or mix two editions of the lesson.
 * Routes without a Lesson parameter name their entry Lesson so mode preferences
 * come from that Lesson's effective language rather than the course-wide track. */
export async function readLessonSession(key: string, userId: string | undefined, language: Locale, lessonId?: string, options?: LessonSessionEntryOptions) {
  const access = await learnerCourseAccess(key, userId, undefined, true);
  if (access.status !== "available") return access;
  const { source, course, grant } = access;
  const { data } = source;
  const user = userId ? data.users.find(item => item.id === userId && item.status === "active") : undefined;
  if (userId && !user) return { status: "missing" } as const;
  const entitled = Boolean(user && grant);
  const local = data.courses.find(item => item.id === course.id);
  // The public route cannot resolve an alias to a different publication.
  if (!entitled && local && local.slug !== course.slug) return { status: "unavailable" } as const;
  const history = entitled && user ? commandHistory(source, user.id, course) : undefined;
  const raw = entitled ? data.studyRecords.find(item => item.userId === userId && item.courseId === course.id) : undefined;
  const siteLanguage = localeFrom(language);
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  const events = history?.events ?? [];
  const bookmarkSnapshot = entitled ? lessonBookmarkSnapshot(course, raw, siteLanguage) : undefined;
  const completion = history ? courseCompletion(course, history.events, siteLanguage) : undefined;
  if (lessonId || options?.entryLesson) {
    const lesson = lessonId
      ? lessonSlots(course).find(item => item?.id === lessonId) ?? undefined
      : options?.entryLesson === "public"
        ? publicFirstLesson(course) ?? undefined
        : lessonSlots(course).find((item): item is ProductLesson => Boolean(item)) ?? undefined;
    return { status: "available" as const, course, entitled, ...preferredLessonSelection(course, lesson, user, entitled, siteLanguage, defaultLanguage, history?.record, events, bookmarkSnapshot, completion), bookmarkSnapshot, completion };
  }
  return {
    status: "available" as const, course, entitled,
    ...courseTrackSelection(course, user, entitled, siteLanguage, defaultLanguage, history?.record, events, bookmarkSnapshot),
    bookmarkSnapshot,
    completion,
  };
}

function accessSummary(result: Awaited<ReturnType<typeof learnerCourseAccess>>) {
  if (result.status !== "available") return result;
  return { status: "available" as const, course: result.course, entitled: Boolean(result.grant) };
}

/** Server-only. A public projection is not a grant to expose its lesson content. */
export async function readLearnerCourse(courseId: string, userId?: string, signal?: AbortSignal) {
  return accessSummary(await learnerCourseAccess(courseId, userId, signal));
}

/** Resolve current publication and rights for an interactive lesson resource. */
export async function readEnrolledCourseAccess(key: string, userId: string, signal?: AbortSignal) {
  if (signal?.aborted) return { status: "unavailable" } as const;
  if (!adminCatalogueEnabled()) {
    const study = await readCardStudy(key, userId);
    if (signal?.aborted) return { status: "unavailable" } as const;
    const exact = study?.courses[0];
    // The existing catalogue reader still owns alias resolution and historic
    // rows that require its normalization. File tickets always use an ID.
    if (study && exact?.id === key && exact.category && exact.origin !== "admin" && !exact.adminHidden) {
      const course = studyCourseById(study, key, "local");
      if (!course) return { status: "missing" } as const;
      return { status: "available", course, entitled: Boolean(activeGrantForCourse(study, userId, course)), verified: "local" } as const;
    }
  }
  const access = await learnerCourseAccess(key, userId, signal, true);
  return access.status === "available"
    ? { status: access.status, course: access.course, entitled: Boolean(access.grant), verified: access.verified }
    : access;
}

/** Signed-in study may continue on a course that the public catalogue omits. */
export async function getEnrolledCourse(slug: string, userId: string) {
  if (!adminCatalogueEnabled()) return getProductCourse(slug);
  const result = await readEnrolledCourseAccess(slug, userId);
  return result.status === "available" ? result.course : null;
}

/** One language-specific read model for both the Course page and My Learning.
 * Keep the site language separate from the fallback course track. */
function studyTrack(course: ProductCourse, record: ProductStudyRecord | undefined, events: ProductStudyEvent[], siteLanguage: Locale) {
  const lessons = lessonSlots(course).filter((lesson): lesson is ProductLesson => lesson !== null);
  const lessonMap = new Map(lessons.map(lesson => [lesson.id, lesson]));
  const siteEvents = events.length ? eventsForEffectiveLanguage(course, events, siteLanguage) : [];
  const openedLessonIds = uniqueOpenedLearningPointIds(siteEvents);
  const completedLessonIds = [...new Set(siteEvents.filter(event => event.event === "complete").map(event => event.lessonId))];
  const { snapshot, bookmarkRevision } = courseBookmarkView(course, record, siteLanguage);
  const lastViewed = (visible: ProductLesson[], legacyLessonId?: string | null) => resolveLastViewedLesson({
    lessons: visible, language: siteLanguage, lastViewedByLanguage: record?.lastViewedByLanguage, legacyLessonId,
    events: siteEvents, bookmarks: snapshot.bookmarks, versions: snapshot.versions,
    lessonLanguage: id => {
      const lesson = lessonMap.get(id);
      return lesson ? lessonEffectiveLanguage(course, lesson, siteLanguage) : undefined;
    },
    eventLanguage: event => eventEffectiveLanguage(course, lessonMap.get(event.lessonId), event),
  });
  return { lessons, lessonMap, siteEvents, openedLessonIds, completedLessonIds, snapshot, bookmarkRevision, lastViewed };
}

/** D1 Course page view: identity, syllabus access, CTA bands, unique-LP progress. */
export async function getCoursePage(slug: string, userId?: string | null, locale?: string): Promise<CoursePage> {
  return (await getCourseDetail(slug, userId, locale)).page;
}

// Server-only. Return the course alongside its page so SSR renders the same
// publication it authorized. API callers receive only the safe page above.
export const getCourseDetail = getCourseDetailView;
export async function getCourseDetailView(slug: string, userId?: string | null, locale?: string) {
  // Network work happens before any product write lock (Sandbox plan §4.5).
  const adminMode = adminCatalogueEnabled();
  const source = adminMode ? deliverySource() : undefined;
  let verified = !source && await ensureCourseSourceFresh(slug);
  const unavailable = (course: ProductCourse) => course.origin === "admin"
    && (!verified || course.status === "published" && !hasCurrentSyllabus(course));
  const view = (page: CoursePage, course: ProductCourse | null, courses: ProductCourse[]) => {
    const publishedCopy = course?.origin === "admin" && course.status !== "published" ? null : course;
    const hidden = !publishedCopy && adminMode ? findVisibleCourse(courses, slug, true, true) : null;
    return { page, course: publishedCopy,
      hidden: hidden?.origin === "admin" && hidden.status === "published" && hidden.adminHidden === true };
  };
  if (!userId) {
    const { courses, deliveryReady: ready } = await readCourseView(slug, undefined, source);
    if (source) verified = ready ?? await deliveryReady();
    const course = findVisibleCourse(courses, slug, adminMode);
    if (course && unavailable(course)) {
      return view(emptyFailedCoursePage(), null, [course]);
    }
    const page = buildCoursePage({
      course,
      locale,
      hasLiveEntitlement: false,
      accessEnded: false,
      accessState: "none",
      openedLessonIds: [],
      completedLessonIds: [],
    });
    return view(page, course, courses);
  }

  const sweep = (data: LearningView, currentTime = new Date()) => {
    let changed = false;
    for (const entitlement of data.entitlements) {
      if (entitlement.state === "active" && new Date(entitlement.validTo) <= currentTime) {
        entitlement.state = "expired";
        changed = true;
      }
    }
    for (const subscription of data.subscriptions) {
      if (["active", "cancel_at_period_end", "grace"].includes(subscription.state) && new Date(subscription.validTo) <= currentTime) {
        subscription.state = "expired";
        changed = true;
      }
    }
    return changed;
  };

  const project = (data: LearningView, course: ProductCourse | null): CoursePage => {
    if (!course) return emptyFailedCoursePage();

    const entitlement = activeLearningEntitlement(data, userId, course.id);
    const subscriptions = data.subscriptions.filter((item) => item.userId === userId);
    const accessState = accessStateFromSubscriptions(subscriptions);
    const history = studyHistoryFor(data, userId, course);
    const courseEvents = history.events;
    const siteLanguage = locale ? localeFrom(locale) : localeFrom(course.defaultContentLanguage);
    const defaultLanguage = localeFrom(course.defaultContentLanguage);
    const learningLanguage = courseTrackLanguage(course, siteLanguage);
    const record = history.record;
    const { openedLessonIds, completedLessonIds, lessonMap, snapshot, bookmarkRevision, lastViewed } =
      studyTrack(course, record, courseEvents, siteLanguage);
    const accessEnded = data.entitlements.some((item) => item.userId === userId && (item.state === "expired" || item.state === "revoked") && learningGrantCoversCourse(item, course));

    const page = buildCoursePage({
      course,
      locale,
      hasLiveEntitlement: Boolean(entitlement),
      accessEnded,
      accessState,
      openedLessonIds,
      completedLessonIds,
    });
    const preferredMode = preferredCourseMode(data.users.find(user => user.id === userId), course.id, entitlement ? "entitled" : "preview", learningLanguage, defaultLanguage, record);
    const completed = new Set(completedLessonIds);
    const continuable = new Set(Object.entries(snapshot.bookmarks).filter(([lessonId, modes]) =>
      !completed.has(lessonId) && Object.values(modes).some(bookmark =>
        Boolean(bookmark && bookmark.contentVersion === snapshot.versions[lessonId]?.[bookmark.mode]))).map(([lessonId]) => lessonId));
    let lastViewedLessonId: string | null = null;
    let recommendedLessonId: string | null = null;
    if (entitlement && page.pageState === "available") {
      const visibleLessons = page.syllabus.filter(item => item.access === "entitled" && item.openable)
        .map(item => lessonMap.get(item.lessonId)).filter((lesson): lesson is ProductLesson => Boolean(lesson));
      // Legacy single-version records mirror their current Lesson only in the
      // default-language track. Both Course detail and My Learning share this fallback.
      const legacyTrackLessonId = learningLanguage === defaultLanguage ? record?.currentLessonId ?? null : null;
      lastViewedLessonId = lastViewed(visibleLessons, legacyTrackLessonId);
      recommendedLessonId = recommendContinueLesson({
        lessons: visibleLessons, completedLessonIds, lastViewedLessonId, bookmarks: snapshot.bookmarks, versions: snapshot.versions,
      })?.lessonId ?? null;
    }
    const actionFallback = page.syllabus.find(lesson => lesson.openable)?.lessonId ?? page.actionLessonId;
    const legacyCurrentLessonId = record?.currentLessonId && page.syllabus.some(lesson => lesson.lessonId === record.currentLessonId && lesson.openable)
      ? record.currentLessonId : null;
    const currentLessonId = lastViewedLessonId ?? legacyCurrentLessonId ?? actionFallback;
    const actionLessonId = !entitlement ? page.actionLessonId : page.pageState === "available" ? recommendedLessonId ?? currentLessonId : null;
    const entitlementScope = entitlement
      ? (entitlement.scope === "category" ? "category" : entitlement.scope === "everything" || entitlement.courseId === "*" ? "everything" : "course")
      : undefined;
    return {
      ...page, bookmarkRevision, preferredMode, recommendedLessonId, lastViewedLessonId,
      ...(entitlementScope ? { entitlementScope } : {}),
      syllabus: page.syllabus.map(lesson => lesson.access !== "entitled" ? lesson : completed.has(lesson.lessonId)
        ? { ...lesson, completed: true } : continuable.has(lesson.lessonId) ? { ...lesson, continuable: true } : lesson),
      progress: 0, actionLessonId,
    };
  };

  const render = (data: LearningView) => {
    const course = findVisibleCourse(data.courses, slug, adminMode);
    if (course && unavailable(course)) return view(emptyFailedCoursePage(), null, data.courses);
    return view(project(data, course), course, data.courses);
  };

  if (persistenceEnabled()) {
    const indexed = await readIndexedCourseView(userId, slug, undefined, true, source);
    if (source) verified = indexed?.deliveryReady ?? await deliveryReady();
    const snapshot = indexed ?? await ensureProductData();
    const at = new Date();
    if (!indexed?.expiryCandidates?.some(value => new Date(value) <= at) && !sweep(snapshot, at)) {
      // Access resolution can itself retire an invalid or just-elapsed grant.
      const active = snapshot.entitlements.filter(item => item.userId === userId && item.state === "active");
      const detail = render(snapshot);
      if (active.every(item => item.state === "active")) return detail;
    }
    if (indexed) {
      // Recheck under the barrier. A renewal can win after the initial read.
      const detail = await withCourseExpiry(async client => {
        const current = await readIndexedCourseView(userId, slug, client, false, source);
        if (!current) return undefined;
        if (source) verified = current.deliveryReady === true;
        const at = new Date();
        const active = current.entitlements.filter(item => item.state === "active");
        sweep(current, at);
        const result = render(current);
        const expiredGrants = active.filter(item => item.state === "expired").map(item => item.id);
        return { result, at, expiredGrants };
      });
      if (detail) return detail;
    }
  }
  return editData(data => {
    sweep(data);
    return render(data);
  });
}

export async function listPlans(courseId?: string) {
  const stored = await readIndexedPlans() ?? (await ensureProductData()).plans;
  const plans = withPlanAiPoints(stored).filter((plan) => {
    if (paymentMode() === "stripe" && process.env.STRIPE_SANDBOX === "1" && !configuredStripePrice(plan.id)) return false;
    const scope = planScope(plan);
    if (courseId) return plan.device === "pc" && scope.scope === "course" && scope.scopeId === courseId;
    return (plan.device === "pc" && ["course", "category", "everything"].includes(scope.scope)) || (plan.device === "mobile" && scope.scope === "everything");
  });
  if (paymentMode() !== "stripe") return plans;
  return Promise.all(plans.map(async plan => {
    try {
      const price = await resolveSubscriptionPrice(plan.id);
      return { ...plan, amountMinor: price.amountMinor, currency: price.currency, price, available: true };
    } catch { return { ...plan, available: false }; }
  }));
}

export async function listPlansForPurchase(userId?: string, courseId?: string): Promise<(ProductPlan & PlanPurchaseAvailability)[]> {
  const plans = await listPlans(courseId);
  const data = userId ? await ensureProductData() : null;
  const multipleCategories = Boolean(data && userId && subscriptionCoverage(data.subscriptions, data.plans, userId).categoryIds.length >= 2);
  return plans.map(plan => ({ ...plan, alreadySubscribed: Boolean(data && userId && alreadySubscribedToPlan(data, userId, plan)), ...(multipleCategories && planScope(plan).scope === "everything" ? { upgradeUnavailable: true } : {}) }));
}

export async function getSubscriptionSelection(userId?: string) {
  const data = await ensureProductData();
  return buildSubscriptionSelection(data.subscriptions, data.plans, userId || "");
}

export async function syncSandboxStripePlans(plans: ProductPlan[]) {
  if (isProductionEnvironment() || process.env.STRIPE_SANDBOX !== "1" || process.env.STORAGE_BACKEND !== "local" || !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    throw new Error("Catalogue synchronisation is restricted to local Stripe sandbox storage.");
  }
  return editData(data => {
    const changed = new Set<string>();
    for (const plan of plans) {
      const existing = data.plans.find(item => item.id === plan.id);
      if (!existing || existing.amountMinor !== plan.amountMinor || existing.currency !== plan.currency) changed.add(plan.id);
      if (existing) Object.assign(existing, plan);
      else data.plans.push(plan);
    }
    for (const quote of data.quotes) {
      if (changed.has(quote.planId)) quote.expiresAt = now();
    }
    return { plans: plans.length, changed: [...changed] };
  });
}

export async function getPaymentSettings() {
  const data = await ensureProductData();
  return { ...data.paymentSettings, secretConfigured: Boolean(process.env.STRIPE_SECRET_KEY?.trim()) };
}

export async function updatePaymentSettings(input: { name: string; publishableKey: string; returnUrl: string; paymentNotifications: boolean }) {
  return editData((data) => {
    const name = input.name.trim();
    const publishableKey = input.publishableKey.trim();
    const returnUrl = input.returnUrl.trim();
    if (!name) throw new Error("Payment Gateway Name is required.");
    if (returnUrl && !/^https:\/\//i.test(returnUrl) && isProductionEnvironment()) throw new Error("Production redirect URLs must use HTTPS.");
    data.paymentSettings = { provider: "stripe", name, publishableKey, returnUrl, defaultCurrency: "usd", paymentNotifications: Boolean(input.paymentNotifications), updatedAt: now() };
    return { ...data.paymentSettings, secretConfigured: Boolean(process.env.STRIPE_SECRET_KEY?.trim()) };
  });
}

function activeEntitlement(data: ProductData, userId: string, courseId: string) {
  const course = publishedCourseById(data, courseId);
  return course ? activeGrantForCourse(data, userId, course, entitlementCoversCourse) : null;
}

function hasHiddenEnrollment(data: LearningView, userId: string, course: ProductCourse, at?: number) {
  const directGrant = data.entitlements.some(grant => grant.userId === userId &&
    (grant.scope === "course" || grant.scope === undefined && grant.courseId !== "*") &&
    entitlementCoversCourse(grant, course) && grant.state === "active" && Date.parse(grant.validTo) > (at ?? Date.now()));
  if (directGrant) return true;
  const history = studyHistoryFor(data, userId, course);
  return history.events.length > 0 || history.record?.accessContext === "entitled";
}

export function canAccessHiddenCourse(data: LearningView, userId: string, course: ProductCourse) {
  return Boolean(activeGrantForCourse(data, userId, course)) && hasHiddenEnrollment(data, userId, course);
}

function activeLearningEntitlement(data: LearningView, userId: string, courseId: string) {
  const course = publishedCourseById(data, courseId, true);
  return course ? learningGrantForCourse(data, userId, course) : null;
}

function learningGrantForCourse(data: LearningView, userId: string, course: ProductCourse) {
  return !course.adminHidden || hasHiddenEnrollment(data, userId, course)
    ? activeGrantForCourse(data, userId, course) : null;
}

function activeGrantForCourse(data: Pick<ProductData, "entitlements">, userId: string, course: AccessCourse, covers = learningGrantCoversCourse) {
  const currentTime = new Date();
  for (const entitlement of data.entitlements) {
    if (entitlement.userId !== userId || entitlement.state !== "active" || !covers(entitlement, course)) continue;
    if (new Date(entitlement.validTo) > currentTime) return entitlement;
    entitlement.state = "expired";
  }
  return null;
}

/** The media proxy must still get the actual bytes from Admin, which checks live status on every range. */
export function hasMirroredMediaGrant(data: LearningView, userId: string, course: AccessCourse & Pick<ProductCourse, "origin" | "adminCourseId" | "adminHidden">) {
  const local = publishedCourseById(data, course.id, true);
  return course.origin === "admin" && local?.origin === "admin" && Boolean(course.adminCourseId)
    && local.adminCourseId === course.adminCourseId
    && (!local.adminHidden && !course.adminHidden || hasHiddenEnrollment(data, userId, local))
    && Boolean(activeGrantForCourse(data, userId, course));
}

/** One verified snapshot for group discovery or the learner's permitted course picker. */
export async function listStudyGroupCourses(entitledUserId?: string, locale?: Locale) {
  const verified = await ensureCourseSourceSynced();
  if (entitledUserId === undefined) {
    const data = await readGroupCourseRows() ?? await ensureProductData();
    return currentLearnerCourses(data, verified)
      .filter(course => course.status === "published")
      .map(({ id, title, slug, titlesByLanguage }) => ({ id, title, slug, ...(titlesByLanguage ? { titlesByLanguage } : {}) }));
  }
  const data = await readCatalogueRows(true, entitledUserId) ?? await ensureProductData();
  return currentLearnerCourses(data, verified)
    .filter(course => course.status === "published" && activeGrantForCourse(data, entitledUserId, course))
    .map(course => {
      const { id, slug, shortDescription, origin, subtitle, description } = course;
      const title = locale ? localizedCourseTitle(course, locale) : course.title;
      const translated = locale && course.detailByLanguage?.[locale]?.shortDescription?.trim();
      // Locally authored courses store their introductory copy in subtitle or description.
      const summary = translated || shortDescription?.trim() || (origin === "admin" ? "" : subtitle?.trim() || description?.trim());
      return { id, title, slug, shortDescription: summary || "" };
    });
}

function entitlementStatus(entitlement: ProductEntitlement | null) {
  if (!entitlement) return { allowed: false, source: null, validTo: null, device: null };
  return { allowed: true, source: entitlement.source, validTo: entitlement.validTo, device: entitlement.device || null };
}

export async function checkEntitlement(userId: string, courseId: string) {
  if (!adminCatalogueEnabled()) {
    const view = await readStoreCourseGrants(userId, courseId);
    if (view) {
      const course = publishedCourseById(view, courseId, true);
      if (!course?.adminHidden) return entitlementStatus(course ? activeGrantForCourse(view, userId, course) : null);
    }
  }
  const current = await learnerCourseAccess(courseId, userId);
  return entitlementStatus(current.status === "available" ? current.grant : null);
}

function grantTrialAccess(data: ProductData, userId: string, plan: ProductPlan) {
  if (!plan.trialEligible || plan.device !== "pc") throw new Error("This plan does not include a trial.");
  const course = learnerCourses(data.courses).find((item) => item.status === "published" && planCoversCourse(plan, item));
  if (!course) throw new Error("Course is not available.");
  const existing = activeEntitlement(data, userId, course.id);
  const currentTrial = data.subscriptions.find((item) => item.userId === userId && item.planId === plan.id && item.source === "trial" && new Date(item.validTo) > new Date());
  if (currentTrial && existing) {
    const entitlement = data.entitlements.find((item) => item.userId === userId && item.source === "trial" && item.validTo === currentTrial.validTo) || null;
    return { subscription: currentTrial, entitlement };
  }
  if (existing && !currentTrial) throw new PaymentError("already_subscribed");
  const previousTrial = data.subscriptions.find((item) => item.userId === userId && item.planId === plan.id && item.source === "trial");
  if (previousTrial) {
    if (previousTrial.state === "trial_canceled") throw new Error("This trial payment attempt cannot be completed.");
    if (new Date(previousTrial.validTo) <= new Date()) {
      previousTrial.state = "expired";
      throw new Error("The three-day trial has ended.");
    }
    previousTrial.state = "active";
    const previousEntitlement = data.entitlements.find((item) => item.userId === userId && item.source === "trial" && item.validTo === previousTrial.validTo);
    if (previousEntitlement) {
      previousEntitlement.state = "active";
      return { subscription: previousTrial, entitlement: previousEntitlement };
    }
  }
  const validFrom = now();
  const trialEnd = new Date(validFrom);
  trialEnd.setUTCDate(trialEnd.getUTCDate() + TRIAL_DAYS);
  const subscription = subscriptionForPlan(userId, plan, "trial", validFrom, trialEnd.toISOString());
  const entitlement = entitlementForPlan(userId, plan, "trial", subscription.validTo, subscription.id);
  data.subscriptions.unshift(subscription);
  data.entitlements.unshift(entitlement);
  data.notifications.unshift({ id: id("notification"), userId, title: "Trial activated", body: `${course.title} is available for ${TRIAL_DAYS} days.`, readAt: null, createdAt: now() });
  return { subscription, entitlement };
}

export async function activateTrial(userId: string, courseId: string) {
  return editData((data) => {
    const plan = data.plans.find((item) => item.courseId === courseId && planScope(item).scope === "course" && item.device === "pc");
    if (!plan) throw new Error("Trial plan not found.");
    return grantTrialAccess(data, userId, plan).entitlement;
  });
}

export async function createQuote(userId: string, planId: string, kind: "purchase" | "trial" = "purchase") {
  const view = kind === "purchase" && paymentMode() === "stripe" ? await readPurchaseEligibility(userId) : undefined;
  const current = view ?? await ensureProductData({ paymentRead: "eligibility" });
  const candidate = current.plans.find(item => item.id === planId);
  if (candidate) assertPlanPurchaseAllowed(current, userId, candidate);
  const resolved = paymentMode() === "stripe" ? await readSubscriptionPrice(planId) : undefined;
  const price = resolved?.snapshot;
  let preview: ProductQuote["stripeSubscriptionPreview"];
  if (resolved && kind === "purchase") {
    try {
      preview = await previewSubscriptionPurchase(resolved.snapshot, resolved.price.livemode);
    } catch (error) {
      // No write on failure. Only resume the original matching, already submitted Checkout.
      if (!(error instanceof PaymentError) || !candidate) throw error;
      const data = await ensureProductData({ paymentRead: "conflicts" });
      const conflicts = pendingStripeCheckoutConflicts(data, userId, candidate, "");
      const pending = conflicts.length === 1 ? conflicts[0] : undefined;
      if (!pending?.stripeCheckoutSessionId || pending.status !== "pending" || pending.planId !== planId ||
          !pending.price || !matchingPriceSnapshots(pending.price, resolved.snapshot) ||
          pending.amountMinor !== resolved.snapshot.amountMinor || pending.currency !== resolved.snapshot.currency) throw error;
      const original = data.quotes.find(q => q.id === pending.quoteId && q.userId === userId);
      if (!original || !matchesStripeCheckoutQuote(pending, original)) throw error;
      return { quote: original, plan: original.planSnapshot ?? candidate, resumePending: true };
    }
  }
  return editCheckoutData("quote", (data, allow) => {
    const plan = data.plans.find((item) => item.id === planId);
    if (!plan) throw new Error("Plan not found.");
    if (price) { plan.amountMinor = price.amountMinor; plan.currency = price.currency; }
    const createdAt = now();
    const expiresAt = new Date(Date.now() + QUOTE_MINUTES * 60_000).toISOString();
    if (kind === "trial" && (!plan.trialEligible || plan.device !== "pc")) throw new Error("This plan does not include a trial.");
    assertPlanPurchaseAllowed(data, userId, plan);
    const offer = withPlanAiPoints(data.plans).find(item => item.id === planId)!;
    const quote: ProductQuote = { price, planSnapshot: { ...offer }, id: id("quote"), userId, planId, amountMinor: kind === "trial" ? 0 : plan.amountMinor, currency: plan.currency, kind, expiresAt, createdAt };
    if (preview) quote.stripeSubscriptionPreview = preview;
    data.quotes.unshift(quote);
    const purchase = kind === "purchase" && Boolean(price);
    const conflicts = purchase ? pendingStripeCheckoutConflicts(data, userId, offer, quote.id) : [];
    if (purchase && !conflicts.length && data.plans.filter(item => item.id === planId).length === 1 &&
      !data.quotes.some((item, i) => i > 0 && item.id === quote.id)) allow();
    return { quote, plan: offer, resumePending: purchase && canResumeQuotedCheckout(data, quote, offer, conflicts) };
  }, kind === "purchase" && price ? {} : undefined);
}

function upgradeCalculation(data: ProductData, userId: string, subscriptionId: string, allowCanceledRenewal = false) {
  // Do not credit a payment already verified as fully refunded, even after a lost cancellation response.
  if (data.orders.some(item => item.userId === userId && item.refundOperation?.subscriptionId === subscriptionId
    && item.refundOperation.stopRenewal && !item.refundOperation.completedAt)) throw new PaymentError("upgrade_unavailable");
  if (subscriptionCoverage(data.subscriptions, data.plans, userId).categoryIds.length >= 2) throw new PaymentError("upgrade_unavailable");
  const source = data.subscriptions.find((item) => item.id === subscriptionId && item.userId === userId);
  if (!source || source.source !== "purchase" || source.scope !== "category" || source.device !== "pc"
    || !(source.state === "active" || allowCanceledRenewal && source.state === "cancel_at_period_end")
    || source.cancelAtPeriodEnd && !allowCanceledRenewal || new Date(source.validTo) <= new Date()) {
    throw new Error("Only an active PC category subscription can be upgraded.");
  }
  const plans = withPlanAiPoints(data.plans);
  const sourcePlan = plans.find((item) => item.id === source.planId);
  if (!sourcePlan) throw new Error("The current subscription plan could not be found.");
  const target = plans.find((item) => item.scope === "everything" && item.device === "pc" && item.termMonths === sourcePlan.termMonths);
  if (!target) throw new Error("The matching PC Everything plan could not be found.");
  if (subscriptionCoverage(data.subscriptions, data.plans, userId).everything) {
    throw new Error("You already have PC Everything access.");
  }
  const paidOrders = data.orders.filter(item => item.userId === userId && item.planId === source.planId && item.status === "paid" && item.kind !== "trial_activation"
    && (source.stripeSubscriptionId ? item.stripeSubscriptionId === source.stripeSubscriptionId : !item.stripeSubscriptionId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const paidOrder = paidOrders[0];
  if (!paidOrder) throw new Error("The source subscription payment could not be verified.");
  const creditMinor = paidOrder.amountMinor;
  const amountMinor = target.amountMinor - creditMinor;
  // Older renewal orders do not contain a Price snapshot. The original paid
  // order still pins the source Price, which must match Stripe's current item.
  const sourcePrice = paidOrders.find(item => item.price)?.price;
  const sourceCheckoutOrder = paidOrders.find(item => item.paymentMode === "stripe" && item.stripeCheckoutSessionId);
  return { source, sourcePlan, target, paidOrder, sourcePrice, sourceCheckoutOrder, creditMinor, amountMinor };
}

export async function createProrationUpgradeQuote(userId: string, subscriptionId: string) {
  const quoteData = await ensureProductData();
  const pendingUpgrade = quoteData.orders.find(order => order.userId === userId && order.status === "pending" && order.upgradeProration && order.sourceSubscriptionId === subscriptionId);
  if (pendingUpgrade) throw new PaymentError("upgrade_in_progress", 409, undefined, pendingUpgrade.id);
  const preliminary = upgradeCalculation(quoteData, userId, subscriptionId);
  const previousVoid = quoteData.orders.find(order => order.userId === userId && order.sourceSubscriptionId === subscriptionId && order.status === "canceled" && order.lastStripeStatus === "void" && order.upgradeProration && order.stripeInvoiceId);
  if (paymentMode() !== "stripe") throw new PaymentError("payment_unavailable", 503, "upgrade_stripe_mode_required");
  if (!preliminary.source.stripeSubscriptionId) throw new PaymentError("payment_unavailable", 503, "upgrade_subscription_missing");
  if (!preliminary.source.stripeCustomerId) throw new PaymentError("payment_unavailable", 503, "upgrade_customer_missing");
  const checkout = preliminary.sourceCheckoutOrder;
  if (!preliminary.sourcePrice && !checkout?.stripeCheckoutSessionId) throw new PaymentError("payment_unavailable", 503, "upgrade_checkout_missing");
  const sourcePriceId = preliminary.sourcePrice?.stripePriceId || await resolveLegacyUpgradeSourcePrice({
    checkoutSessionId: checkout!.stripeCheckoutSessionId!, orderId: checkout!.id, userId, planId: preliminary.source.planId,
    subscriptionId: preliminary.source.stripeSubscriptionId, customerId: preliminary.source.stripeCustomerId,
    amountMinor: checkout!.amountMinor, currency: checkout!.currency,
  });
  const price = await resolveSubscriptionPrice(preliminary.target.id);
  const upgradeProration = await previewStripeUpgrade({ subscriptionId: preliminary.source.stripeSubscriptionId, customerId: preliminary.source.stripeCustomerId,
    sourcePriceId, sourceValidTo: preliminary.source.validTo, price, verifiedLegacyCheckout: !preliminary.sourcePrice, sourceVoidedUpgradeInvoiceId: previousVoid?.stripeInvoiceId || undefined });
  return editData((data) => {
    const calculation = upgradeCalculation(data, userId, subscriptionId);
    if (calculation.target.id !== preliminary.target.id || calculation.source.stripeSubscriptionId !== upgradeProration.subscriptionId || calculation.source.stripeCustomerId !== upgradeProration.customerId
      || (upgradeProration.sourceRecordedValidTo !== undefined ? calculation.source.validTo !== upgradeProration.sourceRecordedValidTo
        : Math.floor(Date.parse(calculation.source.validTo) / 1000) !== upgradeProration.periodEnd)
      || (calculation.sourcePrice ? calculation.sourcePrice.stripePriceId !== sourcePriceId
        : calculation.sourceCheckoutOrder?.id !== checkout?.id || calculation.sourceCheckoutOrder?.stripeCheckoutSessionId !== checkout?.stripeCheckoutSessionId
          || calculation.sourceCheckoutOrder?.amountMinor !== checkout?.amountMinor || calculation.sourceCheckoutOrder?.currency !== checkout?.currency)) throw new PaymentError("quote_expired");
    const createdAt = now();
    const quote: ProductQuote = {
      price, upgradeProration, planSnapshot: { ...calculation.target, amountMinor: price.amountMinor, currency: price.currency },
      id: id("quote"),
      userId,
      planId: calculation.target.id,
      amountMinor: upgradeProration.amountDueMinor,
      currency: price.currency,
      kind: "upgrade",
      sourceSubscriptionId: subscriptionId,
      creditMinor: upgradeProration.creditMinor,
      expiresAt: new Date(Math.min(Date.now() + QUOTE_MINUTES * 60_000, upgradeProration.periodEnd * 1000)).toISOString(),
      createdAt
    };
    data.quotes.unshift(quote);
    return { quote, plan: quote.planSnapshot!, sourcePlan: calculation.sourcePlan };
  });
}

export async function createUpgradeQuote(userId: string, subscriptionId: string) {
  const preliminary = upgradeCalculation(await ensureProductData(), userId, subscriptionId);
  if (paymentMode() !== "stripe") throw new PaymentError("payment_unavailable", 503, "upgrade_stripe_mode_required");
  const source = preliminary.source;
  if (!source.stripeSubscriptionId || !source.stripeCustomerId) throw new PaymentError("upgrade_unavailable");
  const original = preliminary.sourceCheckoutOrder;
  const sourcePriceId = preliminary.sourcePrice?.stripePriceId || (original?.stripeCheckoutSessionId ? await resolveLegacyUpgradeSourcePrice({
    checkoutSessionId: original.stripeCheckoutSessionId, orderId: original.id, userId, planId: original.planId,
    subscriptionId: source.stripeSubscriptionId, customerId: source.stripeCustomerId, amountMinor: original.amountMinor, currency: original.currency,
  }) : undefined);
  if (!sourcePriceId) throw new PaymentError("upgrade_unavailable");
  const { price: target, snapshot: price } = await readSubscriptionPrice(preliminary.target.id);
  const upgradeCredit = await resolveUpgradeCredit({ sourceOrderId: preliminary.paidOrder.id, subscriptionId: source.stripeSubscriptionId,
    customerId: source.stripeCustomerId, sourcePriceId, paidAmountMinor: preliminary.paidOrder.amountMinor, price }, target);
  return editData(data => {
    const current = upgradeCalculation(data, userId, subscriptionId);
    if (current.paidOrder.id !== upgradeCredit.sourceOrderId || current.source.stripeSubscriptionId !== upgradeCredit.sourceStripeSubscriptionId
      || current.source.stripeCustomerId !== upgradeCredit.customerId || current.target.id !== preliminary.target.id) throw new PaymentError("quote_expired");
    const quote: ProductQuote = { id: id("quote"), userId, planId: current.target.id, kind: "upgrade", sourceSubscriptionId: subscriptionId,
      price, upgradeCredit, creditMinor: upgradeCredit.creditMinor, amountMinor: upgradeCredit.amountDueMinor, currency: "usd",
      planSnapshot: { ...current.target, amountMinor: price.amountMinor, currency: "usd" }, createdAt: now(),
      expiresAt: new Date(Math.min(Date.now() + QUOTE_MINUTES * 60000, upgradeCredit.sourcePeriodEnd * 1000)).toISOString() };
    data.quotes.unshift(quote);
    return { quote, plan: quote.planSnapshot!, sourcePlan: current.sourcePlan, resumePending: canResumeQuotedCheckout(data, quote, quote.planSnapshot!) };
  });
}

function checkoutQuote(data: ProductData, userId: string, quoteId: string, replacedOrderId?: string) {
  const replacement = data.quotes.find(item => item.userId === userId && item.replacesQuoteId === quoteId);
  if (replacement) return replacement;
  const quote = data.quotes.find(item => item.id === quoteId && item.userId === userId);
  if (!quote || !replacedOrderId) return quote;
  const old = data.orders.find(order => order.id === replacedOrderId && order.userId === userId && order.quoteId === quote.id);
  if (!old || old.status !== "canceled" || old.paymentMode !== "stripe" || old.lastStripeStatus !== "expired") return quote;
  // A quote is unique per order. Preserve the confirmed terms and deadline, and link retries under the write lock.
  const next = { ...quote, id: id("quote"), replacesQuoteId: quote.id };
  data.quotes.unshift(next);
  return next;
}

export async function getQuoteForUser(userId: string, quoteId: string, recoveryId?: string, submitting = false, verify = false) {
  const data = await ensureProductData({ paymentRead: submitting ? "submission" : verify ? "verify" : undefined,
    orderCheck: verify || (submitting && paymentMode() === "stripe") ? { quoteId, userId } : undefined });
  const quote = checkoutQuote(data, userId, quoteId);
  if (!quote && submitting) throw new SubscriptionChanged();
  if (!quote) return null;
  const stripeOrder = data.orders.find(order => order.userId === userId && order.quoteId === quote.id && order.paymentMode === "stripe");
  const resumable = stripeOrder && ["pending", "paid"].includes(stripeOrder.status)
    && (quote.upgradeProration || quote.upgradeCredit || quote.kind === "purchase" && stripeOrder.stripeCheckoutSessionId);
  if (new Date(quote.expiresAt) <= new Date() && !resumable) return null;
  const plan = quote.planSnapshot || withPlanAiPoints(data.plans).find((item) => item.id === quote.planId);
  const source = quote.kind === "upgrade" ? data.subscriptions.find(item => item.id === quote.sourceSubscriptionId && item.userId === userId) : undefined;
  const sourcePlan = source ? withPlanAiPoints(data.plans).find(item => item.id === source.planId) : undefined;
  const upgradeOrder = quote.upgradeProration || quote.upgradeCredit ? stripeOrder : undefined;
  if (!plan) return null;
  const trialOrder = quote.kind === "trial" ? stripeOrder || (recoveryId ? data.orders.find(item =>
    item.userId === userId && item.paymentMode === "stripe" && item.kind === "trial_activation" && item.status === "pending"
    && item.id === recoveryId && item.planId === quote.planId && item.price && quote.price && matchingPriceSnapshots(item.price, quote.price)) : undefined) : undefined;
  const blocker = recoveryId && quote.kind !== "trial" && !quote.upgradeProration
    ? pendingStripeCheckoutConflicts(data, userId, plan, quote.id, { id: recoveryId, since: quote.createdAt })[0] : undefined;
  return { quote, plan, demo: paymentMode() === "demo", sourceSubscription: source, sourcePlan, upgradeOrder, purchaseOrder: quote.kind === "purchase" ? stripeOrder : undefined,
    trialOrder, blocker };
}

export async function completeDemoCheckout(userId: string, quoteId: string) {
  return editData((data) => {
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
    if (!quote || new Date(quote.expiresAt) <= new Date()) throw new Error("This quote has expired. Please calculate the price again.");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    let order = data.orders.find((item) => item.userId === userId && item.quoteId === quote.id && item.paymentMode === "demo" && item.kind === "purchase");
    if (!order) {
      order = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: quote.amountMinor, currency: quote.currency, status: "pending", paymentMode: "demo", kind: "purchase", stripeCheckoutSessionId: null, stripeSubscriptionId: null, stripePaymentIntentId: null, createdAt: now() };
      data.orders.unshift(order);
    }
    if (order.status === "paid") {
      const subscription = data.subscriptions.find((item) => item.userId === userId && item.planId === plan.id && item.source === "purchase" && item.state !== "expired");
      const entitlement = data.entitlements.find((item) => item.userId === userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan));
      if (subscription && entitlement) return { order, subscription, entitlement };
    }
    return fulfilDemoPurchase(data, userId, order, plan);
  });
}

function fulfilDemoPurchase(data: ProductData, userId: string, order: ProductOrder, plan: ProductPlan) {
    if (order.status === "paid") {
      const subscription = data.subscriptions.find((item) => item.userId === userId && item.planId === plan.id && item.source === "purchase" && item.state !== "expired");
      const entitlement = data.entitlements.find((item) => item.userId === userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan));
      if (subscription && entitlement) return { order, subscription, entitlement };
    }
    if (!["pending", "paid"].includes(order.status)) throw new Error("This payment attempt cannot be completed.");
    assertPlanPurchaseAllowed(data, userId, plan);
    order.status = "paid";
    order.failureReason = null;
    const validFrom = now();
    const subscription = subscriptionForPlan(userId, plan, "purchase", validFrom, addMonths(validFrom, plan.termMonths), { stripeSubscriptionId: null });
    order.servicePeriodStart = subscription.validFrom;
    order.servicePeriodEnd = subscription.validTo;
    const entitlement = entitlementForPlan(userId, plan, "purchase", subscription.validTo, subscription.id);
    data.subscriptions.unshift(subscription);
    data.subscriptions.forEach((item) => { if (item.userId === userId && item.source === "trial" && item.state === "active" && item.planId === plan.id) item.state = "expired"; });
    data.entitlements.forEach((item) => {
      if (item.userId === userId && item.source === "trial" && item.state === "active" && entitlementOverlapsPlan(data, item, plan)) item.state = "expired";
    });
    data.entitlements = data.entitlements.filter((item) => !(item.userId === userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan)));
    data.entitlements.unshift(entitlement);
    notifySafely(data, {
      userId,
      templateId: "SUB_SUCCESS",
      eventKey: `${order.id}:SUB_SUCCESS`,
      params: { plan_name: planDisplayName(plan), scope_name: planScopeName(plan, data), valid_to: subscription.validTo, ai_points: plan.aiPoints },
    });
    return { order, subscription, entitlement };
}

function fulfilUpgrade(data: ProductData, userId: string, order: ProductOrder, targetPlan: ProductPlan) {
  const sourceId = order.sourceSubscriptionId;
  if (!sourceId) throw new Error("The source subscription is missing.");
  if (order.status === "paid") {
    const existing = data.subscriptions.find((item) => item.userId === userId && item.planId === targetPlan.id && item.source === "purchase" && item.state !== "expired");
    const entitlement = data.entitlements.find((item) => item.userId === userId && item.source === "purchase" && item.state === "active" && item.scope === "everything");
    if (existing && entitlement) return { order, subscription: existing, entitlement };
  }
  const calculation = upgradeCalculation(data, userId, sourceId, Boolean(order.upgradeProration));
  if (calculation.target.id !== targetPlan.id || (order.upgradeProration?.amountDueMinor ?? order.upgradePrice?.amountMinor ?? calculation.amountMinor) !== order.amountMinor) throw new Error("The upgrade quote is no longer valid. Please calculate the price again.");
  if (!(["pending", "paid"] as string[]).includes(order.status)) throw new Error("This upgrade payment attempt cannot be completed.");
  const source = data.subscriptions.find((item) => item.id === sourceId && item.userId === userId);
  if (!source) throw new Error("The source subscription could not be found.");
  source.state = "expired";
  source.cancelAtPeriodEnd = true;
  data.entitlements.forEach((item) => {
    if (item.userId === userId && item.state === "active" && entitlementMatchesSubscription(item, source)) item.state = "expired";
  });
  order.status = "paid";
  order.failureReason = null;
  const validFrom = order.upgradeProration ? new Date(order.upgradeProration.periodStart * 1000).toISOString() : now();
  const validTo = order.upgradeProration ? new Date(order.upgradeProration.periodEnd * 1000).toISOString() : source.validTo;
  const subscription = subscriptionForPlan(userId, targetPlan, "purchase", validFrom, validTo, { ...inheritedStripeEnvironment(order, source), stripeSubscriptionId: order.stripeSubscriptionId || null, stripeCustomerId: source.stripeCustomerId || null });
  order.servicePeriodStart = subscription.validFrom;
  order.servicePeriodEnd = subscription.validTo;
  const entitlement = entitlementForPlan(userId, targetPlan, "purchase", subscription.validTo, subscription.id, order.id);
  data.subscriptions.unshift(subscription);
  data.entitlements.unshift(entitlement);
  const sourcePlan = data.plans.find((plan) => plan.id === source.planId);
  notifySafely(data, {
    userId,
    templateId: "SUB_UPGRADE_SUCCESS",
    eventKey: `${order.id}:SUB_UPGRADE_SUCCESS`,
    params: {
      old_scope_name: sourcePlan ? planScopeName(sourcePlan, data) : "Previous plan",
      new_scope_name: planScopeName(targetPlan, data),
      amount_paid: order.amountMinor,
      renewal_amount: targetPlan.amountMinor,
      new_valid_to: subscription.validTo,
      ai_points: targetPlan.aiPoints,
    },
  });
  return { order, subscription, entitlement };
}

export async function createPendingDemoOrder(userId: string, quoteId: string) {
  return editData((data) => {
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
    if (!quote || new Date(quote.expiresAt) <= new Date()) throw new Error("This quote has expired. Please calculate the price again.");
    if (quote.kind !== "purchase") throw new Error("This quote must use its matching checkout flow.");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    const existing = data.orders.find((item) => item.userId === userId && item.quoteId === quote.id && item.paymentMode === "demo" && item.kind === "purchase" && ["pending", "paid"].includes(item.status));
    if (existing?.status !== "paid") assertPlanPurchaseAllowed(data, userId, plan);
    if (existing) return { order: existing, plan };
    const order: ProductOrder = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: quote.amountMinor, currency: quote.currency, status: "pending", paymentMode: "demo", kind: "purchase", stripeCheckoutSessionId: null, stripeSubscriptionId: null, stripePaymentIntentId: null, createdAt: now() };
    data.orders.unshift(order);
    return { order, plan };
  });
}

export async function createPendingDemoUpgradeOrderFromQuote(userId: string, quoteId: string) {
  return editData((data) => {
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
    if (!quote || quote.kind !== "upgrade" || new Date(quote.expiresAt) <= new Date()) throw new Error("This upgrade quote has expired. Please calculate the price again.");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    const existing = data.orders.find((item) => item.userId === userId && item.quoteId === quote.id && item.paymentMode === "demo" && item.kind === "upgrade" && ["pending", "paid"].includes(item.status));
    if (existing?.status === "paid") return { order: existing, plan };
    upgradeCalculation(data, userId, quote.sourceSubscriptionId || "");
    if (existing) return { order: existing, plan };
    const order: ProductOrder = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: quote.amountMinor, currency: quote.currency, status: "pending", paymentMode: "demo", kind: "upgrade", sourceSubscriptionId: quote.sourceSubscriptionId || null, creditMinor: quote.creditMinor || 0, stripeCheckoutSessionId: null, stripeSubscriptionId: null, stripePaymentIntentId: null, createdAt: now() };
    data.orders.unshift(order);
    return { order, plan };
  });
}

export async function completeDemoOrder(userId: string, orderId: string) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === orderId && item.userId === userId && item.paymentMode === "demo" && ["purchase", "upgrade"].includes(item.kind || ""));
    if (!order) throw new Error("Payment order not found.");
    const plan = order.planSnapshot || data.plans.find((item) => item.id === order.planId);
    if (!plan) throw new Error("Plan not found.");
    return order.kind === "upgrade" ? fulfilUpgrade(data, userId, order, plan) : fulfilDemoPurchase(data, userId, order, plan);
  });
}

export async function completeDemoUpgradeOrder(userId: string, orderId: string) {
  return completeDemoOrder(userId, orderId);
}

export async function completeStripeUpgradeOrder(userId: string, orderId: string) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === orderId && item.userId === userId && item.paymentMode === "stripe" && item.kind === "upgrade");
    if (!order) throw new Error("Upgrade order not found.");
    const plan = data.plans.find((item) => item.id === order.planId);
    if (!plan) throw new Error("Plan not found.");
    return fulfilUpgrade(data, userId, order, plan);
  });
}

function linkReplacedOrders(data: ProductData, quote: ProductQuote, order: ProductOrder) {
  for (const old of data.orders) {
    const replacement = old.closureIntent?.replacementQuoteId;
    if (old.userId === order.userId && old.status === "canceled" && !old.replacementOrderId
      && replacement && (replacement === quote.id || replacement === quote.replacesQuoteId)) old.replacementOrderId = order.id;
  }
}

function pendingTrialOrder(data: ProductData, userId: string, plan: ProductPlan, paymentMode: "demo" | "stripe", suppliedQuote?: ProductQuote) {
  if (!plan.trialEligible || plan.device !== "pc") throw new Error("This plan does not include a trial.");
  const course = learnerCourses(data.courses).find((item) => item.status === "published" && planCoversCourse(plan, item));
  if (!course) throw new Error("Course is not available.");
  const existing = data.orders.find((item) => item.userId === userId && item.planId === plan.id && item.paymentMode === paymentMode && item.kind === "trial_activation" && ["pending", "paid"].includes(item.status));
  if (existing) return { order: existing, plan };
  if (paymentMode === "stripe" && pendingStripeCheckoutConflicts(data, userId, plan, suppliedQuote?.id || "").length) {
    throw new PaymentError("payment_pending", 409);
  }
  if (data.courses.some((item) => item.status === "published" && planCoversCourse(plan, item) && activeEntitlement(data, userId, item.id))) throw new PaymentError("already_subscribed");
  if (data.subscriptions.some((item) => item.userId === userId && item.planId === plan.id && item.source === "trial")) throw new Error("The three-day trial has already been used for this plan.");
  const createdAt = now();
  const quote = suppliedQuote || { id: id("trial_quote"), userId, planId: plan.id, amountMinor: 0, currency: plan.currency, kind: "trial" as const, expiresAt: new Date(Date.now() + QUOTE_MINUTES * 60_000).toISOString(), createdAt };
  if (quote.kind !== "trial") throw new Error("This quote is not a trial quote.");
  if (!suppliedQuote) data.quotes.unshift(quote);
  const order: ProductOrder = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: 0, currency: plan.currency, status: "pending", paymentMode, kind: "trial_activation", price: quote.price, planSnapshot: quote.planSnapshot, stripeCheckoutSessionId: null, stripeSubscriptionId: null, stripePaymentIntentId: null, createdAt };
  if (paymentMode === "stripe") order.checkoutStage = "reserved";
  if (paymentMode === "stripe") linkReplacedOrders(data, quote, order);
  data.orders.unshift(order);
  return { order, plan };
}

export async function createPendingDemoTrialOrder(userId: string, planId: string, courseId?: string) {
  return editData((data) => {
    const plan = data.plans.find((item) => item.id === planId) || data.plans.find((item) => !planId && item.courseId === courseId);
    if (!plan) throw new Error("Plan not found.");
    return pendingTrialOrder(data, userId, plan, "demo");
  });
}

export async function createPendingDemoTrialOrderFromQuote(userId: string, quoteId: string) {
  return editData((data) => {
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
    if (!quote || quote.kind !== "trial" || new Date(quote.expiresAt) <= new Date()) throw new Error("This trial quote has expired. Please calculate the price again.");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    return pendingTrialOrder(data, userId, plan, "demo", quote);
  });
}

export async function completeDemoTrialOrder(userId: string, orderId: string) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === orderId && item.userId === userId && item.paymentMode === "demo" && item.kind === "trial_activation");
    if (!order) throw new Error("Trial order not found.");
    const plan = data.plans.find((item) => item.id === order.planId);
    if (!plan) throw new Error("Plan not found.");
    if (!["pending", "paid"].includes(order.status)) throw new Error("This trial payment attempt cannot be completed.");
    const result = grantTrialAccess(data, userId, plan);
    order.status = "paid";
    order.failureReason = null;
    return { order, subscription: result.subscription, entitlement: result.entitlement };
  });
}

export async function updateDemoOrderStatus(userId: string, orderId: string, status: "failed" | "canceled", reason: string) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === orderId && item.userId === userId && item.paymentMode === "demo");
    if (!order) throw new Error("Payment order not found.");
    if (order.status === "paid") throw new Error("A completed payment cannot be changed here.");
    if (order.status === "pending") {
      order.status = status;
      order.failureReason = reason;
    }
    return order;
  });
}

export async function createPendingStripeOrder(userId: string, quoteId: string, replacedOrderId?: string) {
  return reserveStripePurchase(userId, quoteId, replacedOrderId);
}

export async function createPreparedStripePurchaseOrder<T = never>(userId: string, quoteId: string, origin: string, locale: Locale,
  replacedOrderId?: string, prepareRequest?: (order: ProductOrder, plan: ProductPlan, quote: ProductQuote) =>
    { creation: NonNullable<ProductOrder["checkoutCreation"]>; prepared: T }) {
  let prepared = false;
  let preparedRequest: T | undefined;
  let failure: { error: unknown } | undefined;
  const pending = await reserveStripePurchase(userId, quoteId, replacedOrderId, (data, order, plan, quote) => {
    // Preparation used to run after the reservation committed. A rejected preparation
    // must still leave the pending order available to a later recovery attempt.
    try {
      const staged = prepareCheckoutInData(data, { ...order }, userId, origin, locale);
      Object.assign(order, staged);
      prepared = true;
      // Synchronous only. A failed build keeps the prepared pending order, without
      // asserting an attempt. The request itself never enters the product snapshot.
      if (prepareRequest) {
        const { creation, prepared: request } = prepareRequest(order, plan, quote);
        order.checkoutCreation = creation;
        order.checkoutStage = "started";
        preparedRequest = request;
      }
    } catch (error) {
      failure = { error };
    }
  });
  if (failure) throw failure.error;
  if (prepared) return { ...pending, preparedRequest };
  const order = await prepareStripeCheckout(userId, pending.order.id, origin, locale);
  return { order, plan: pending.plan, preparedRequest: undefined };
}

function reserveStripePurchase(userId: string, quoteId: string, replacedOrderId?: string,
  prepareNew?: (data: ProductData, order: ProductOrder, plan: ProductPlan, quote: ProductQuote) => void) {
  return editData((data) => {
    const quote = checkoutQuote(data, userId, quoteId, replacedOrderId);
    if (!quote || new Date(quote.expiresAt) <= new Date()) throw new Error("This quote has expired. Please calculate the price again.");
    if (quote.kind !== "purchase") throw new Error("This quote must use its matching checkout flow.");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    const existing = data.orders.find((item) => item.userId === userId && item.quoteId === quote.id && item.paymentMode === "stripe");
    if (existing?.status !== "paid") assertPlanPurchaseAllowed(data, userId, plan);
    if (existing) return { order: existing, plan };
    const pending = pendingStripeCheckoutConflicts(data, userId, plan, quote.id)[0];
    if (pending) throw new PaymentError("payment_pending", 409, undefined, pending.id);
    if (!quote.price) throw new PaymentError("quote_expired");
    const order: ProductOrder = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: quote.amountMinor, currency: quote.currency, status: "pending", paymentMode: "stripe", kind: "purchase", price: quote.price, planSnapshot: quote.planSnapshot, stripeCheckoutSessionId: null, stripeSubscriptionId: null, stripePaymentIntentId: null, createdAt: now() };
    order.checkoutStage = "reserved";
    linkReplacedOrders(data, quote, order);
    data.orders.unshift(order);
    if (prepareNew && !replacedOrderId && !quote.replacesQuoteId && !data.orders.some(item => item.replacementOrderId === order.id)) {
      prepareNew(data, order, plan, quote);
    }
    return { order, plan };
  }, undefined, "reserve", { quoteId, userId });
}

export async function createPendingStripeUpgradeOrderFromQuote(userId: string, quoteId: string, replacedOrderId?: string) {
  return editData((data) => {
    const quote = checkoutQuote(data, userId, quoteId, replacedOrderId);
    if (!quote || quote.kind !== "upgrade") throw new PaymentError("quote_expired");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    const existing = data.orders.find((item) => item.userId === userId && item.quoteId === quote.id && item.paymentMode === "stripe" && item.kind === "upgrade" && ["pending", "paid"].includes(item.status));
    if (existing?.status === "paid") return { order: existing, plan };
    if (new Date(quote.expiresAt) <= new Date() && !existing?.upgradeProration && !existing?.upgradeCredit) throw new PaymentError("quote_expired");
    upgradeCalculation(data, userId, quote.sourceSubscriptionId || "", Boolean(existing?.upgradeProration));
    if (existing) return { order: existing, plan };
    const blocking = quote.upgradeCredit ? pendingStripeCheckoutConflicts(data, userId, plan, quote.id)[0] : data.orders.find(item => item.userId === userId && item.status === "pending"
      && (item.sourceSubscriptionId === quote.sourceSubscriptionId && item.kind === "upgrade" && (item.upgradeProration || item.upgradeCredit)
        || item.kind === "purchase" && ["category", "everything"].includes((item.planSnapshot || data.plans.find(plan => plan.id === item.planId))?.scope || "")));
    if ((quote.upgradeProration || quote.upgradeCredit) && blocking) throw new PaymentError("upgrade_in_progress", 409, undefined, blocking.id);
    const order: ProductOrder = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: quote.amountMinor, currency: quote.currency, status: "pending", paymentMode: "stripe", kind: "upgrade", price: quote.price, upgradePrice: quote.upgradePrice, upgradeProration: quote.upgradeProration, upgradeCredit: quote.upgradeCredit, planSnapshot: quote.planSnapshot, sourceSubscriptionId: quote.sourceSubscriptionId || null, creditMinor: quote.creditMinor || 0, stripeCheckoutSessionId: null, stripeSubscriptionId: quote.upgradeProration?.subscriptionId || null, stripePaymentIntentId: null, createdAt: now() };
    if (quote.upgradeCredit) order.checkoutStage = "reserved";
    linkReplacedOrders(data, quote, order);
    data.orders.unshift(order);
    return { order, plan };
  });
}

export async function createPendingStripeTrialOrder(userId: string, planId: string) {
  return editData((data) => {
    const plan = data.plans.find((item) => item.id === planId);
    if (!plan) throw new Error("Plan not found.");
    return pendingTrialOrder(data, userId, plan, "stripe");
  });
}

export async function createPendingStripeTrialOrderFromQuote(userId: string, quoteId: string) {
  return editData((data) => {
    const previous = data.orders.find(item => item.userId === userId && item.quoteId === quoteId && item.paymentMode === "stripe");
    const quote = checkoutQuote(data, userId, quoteId, previous?.id);
    if (!quote || quote.kind !== "trial" || new Date(quote.expiresAt) <= new Date()) throw new Error("This trial quote has expired. Please calculate the price again.");
    if (data.orders.some(item => item.quoteId === quote.id && !["pending", "paid"].includes(item.status))) throw new PaymentError("quote_expired");
    const plan = quote.planSnapshot || data.plans.find((item) => item.id === quote.planId);
    if (!plan) throw new Error("Plan not found.");
    return pendingTrialOrder(data, userId, plan, "stripe", quote);
  });
}

export async function activateStripeTrial(input: { eventId?: string; eventType?: string; orderId: string; sessionId: string; subscriptionId: string; customerId?: string | null }) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === input.orderId && item.kind === "trial_activation");
    if (!order) throw new Error("Trial order not found.");
    if (input.eventId && data.stripeEvents.some((item) => item.id === input.eventId)) return order;
    if (order.status === "paid") return order;
    if (input.eventId) data.stripeEvents.unshift({ id: input.eventId, type: input.eventType || "checkout.session.completed", processedAt: now() });
    const plan = data.plans.find((item) => item.id === order.planId);
    if (!plan) throw new Error("Plan not found.");
    const validFrom = now();
    const trialEnd = new Date(validFrom);
    trialEnd.setUTCDate(trialEnd.getUTCDate() + TRIAL_DAYS);
    order.status = "paid";
    order.stripeCheckoutSessionId = input.sessionId;
    order.stripeSubscriptionId = input.subscriptionId;
    const subscription = subscriptionForPlan(order.userId, plan, "trial", validFrom, trialEnd.toISOString(), { stripeSubscriptionId: input.subscriptionId, stripeCustomerId: input.customerId || null, graceEndsAt: null });
    const entitlement = entitlementForPlan(order.userId, plan, "trial", subscription.validTo, subscription.id);
    data.subscriptions.unshift(subscription);
    data.entitlements = data.entitlements.filter((item) => !(item.userId === order.userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan)));
    data.entitlements.unshift(entitlement);
    data.notifications.unshift({ id: id("notification"), userId: order.userId, title: "Trial activated", body: `${plan.name} is available for ${TRIAL_DAYS} days.`, readAt: null, createdAt: now() });
    return order;
  });
}

export async function convertStripeTrial(input: { subscriptionId: string; invoiceId: string; amountMinor: number; paymentIntentId?: string | null; paidAt?: string; currentPeriodStart?: string | null; currentPeriodEnd?: string | null }) {
  return editData((data) => {
    const trial = data.subscriptions.find((item) => item.stripeSubscriptionId === input.subscriptionId && item.source === "trial" && item.state !== "expired");
    if (!trial) return null;
    if (subscriptionPriceSnapshot(data, trial)?.billingPeriod) throw new Error("Snapshot trial requires verified invoice processing.");
    const plan = data.plans.find((item) => item.id === trial.planId);
    if (!plan) throw new Error("Plan not found.");
    trial.state = "expired";
    const trialEntitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, trial) && item.state === "active");
    if (trialEntitlement) trialEntitlement.state = "expired";
    const validFrom = input.currentPeriodStart || now();
    const validTo = input.currentPeriodEnd || addMonths(validFrom, plan.termMonths);
    if (!(Date.parse(validFrom) < Date.parse(validTo))) throw new Error("Invalid trial conversion period.");
    const subscription = subscriptionForPlan(trial.userId, plan, "purchase", validFrom, validTo, { stripeSubscriptionId: input.subscriptionId, stripeCustomerId: trial.stripeCustomerId || null, graceEndsAt: null });
    const order: ProductOrder = { id: id("order"), userId: trial.userId, planId: plan.id, quoteId: `invoice_${input.invoiceId}`, amountMinor: input.amountMinor, currency: plan.currency, servicePeriodStart: subscription.validFrom, servicePeriodEnd: subscription.validTo, status: "paid", paymentMode: "stripe", kind: "purchase", stripeCheckoutSessionId: null, stripeSubscriptionId: input.subscriptionId, stripePaymentIntentId: input.paymentIntentId || null, stripeInvoiceId: input.invoiceId, lastStripeStatus: "paid", lastSyncedAt: now(), createdAt: now() };
    order.paidAt = input.paidAt;
    const entitlement = entitlementForPlan(trial.userId, plan, "purchase", subscription.validTo, subscription.id, order.id);
    data.subscriptions.unshift(subscription);
    data.entitlements = data.entitlements.filter((item) => !(item.userId === trial.userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan)));
    data.entitlements.unshift(entitlement);
    data.orders.unshift(order);
    notifySafely(data, {
      userId: trial.userId,
      templateId: "SUB_SUCCESS",
      eventKey: `${order.id}:SUB_SUCCESS`,
      params: { plan_name: planDisplayName(plan), scope_name: planScopeName(plan, data), valid_to: subscription.validTo, ai_points: plan.aiPoints },
    });
    return order;
  });
}

function subscriptionPriceSnapshot(data: ProductData, subscription: ProductSubscription) {
  if (!subscription.stripeSubscriptionId) return;
  return data.orders.find(order => order.stripeSubscriptionId === subscription.stripeSubscriptionId
    && order.userId === subscription.userId && order.planId === subscription.planId && order.paymentMode === "stripe"
    && (order.status === "paid" || order.status === "refunded") && order.price)?.price;
}

function stripeInvoiceOrder(data: ProductData, subscription: ProductSubscription, invoiceId: string) {
  const order = data.orders.find(item => item.stripeInvoiceId === invoiceId);
  if (order && (order.paymentMode !== "stripe" || order.userId !== subscription.userId
    || (order.stripeSubscriptionId && order.stripeSubscriptionId !== subscription.stripeSubscriptionId))) {
    throw new Error("Invoice order identity mismatch.");
  }
  return order;
}

type StripeRenewalFailure = { invoiceId: string; amountDueMinor?: number; currency?: string; paymentIntentId?: string | null;
  period?: Pick<ProductOrder, "price" | "servicePeriodStart" | "servicePeriodEnd"> };

function recordFailedStripeRenewal(data: ProductData, subscription: ProductSubscription, failure: StripeRenewalFailure) {
  const existing = stripeInvoiceOrder(data, subscription, failure.invoiceId);
  if (existing || subscription.source !== "purchase" || subscription.supersededBy || failure.currency !== "usd"
    || typeof failure.amountDueMinor !== "number" || !Number.isSafeInteger(failure.amountDueMinor) || failure.amountDueMinor <= 0) return;
  const plan = data.plans.find(item => item.id === subscription.planId);
  if (!plan) throw new Error("Plan not found.");
  data.orders.unshift({ ...inheritedStripeEnvironment(subscription), id: id("order"), userId: subscription.userId, planId: plan.id, planSnapshot: plan,
    quoteId: `invoice_${failure.invoiceId}`, amountMinor: failure.amountDueMinor, currency: "usd", status: "failed",
    paymentMode: "stripe", kind: "purchase", stripeSubscriptionId: subscription.stripeSubscriptionId,
    stripeInvoiceId: failure.invoiceId, stripePaymentIntentId: failure.paymentIntentId || null,
    ...failure.period,
    lastStripeStatus: "failed", lastSyncedAt: now(), createdAt: now() });
}

export async function applyStripePaidInvoice(input: { subscriptionId: string; invoiceId: string; amountMinor: number; paymentIntentId?: string | null; currentPeriodStart?: string | null; currentPeriodEnd?: string | null; paidAt?: string; billingReason?: string | null }) {
  return editData((data) => {
    const subscription = data.subscriptions.find((item) => item.stripeSubscriptionId === input.subscriptionId && item.source === "purchase");
    if (!subscription) return null;
    const invoiceOrder = stripeInvoiceOrder(data, subscription, input.invoiceId);
    if (invoiceOrder && invoiceOrder.status !== "failed") return invoiceOrder;
    if (subscriptionPriceSnapshot(data, subscription)?.billingPeriod) {
      if (subscription.supersededBy || subscription.terminatedByRefundOrderId) return null;
      throw new Error("Snapshot subscription requires verified invoice processing.");
    }
    const plan = data.plans.find((item) => item.id === subscription.planId);
    if (!plan) throw new Error("Plan not found.");
    const start = input.currentPeriodStart || now();
    const end = input.currentPeriodEnd || addMonths(start, plan.termMonths);
    const refunded = subscription.terminatedByRefundOrderId || stripePeriodWasRefunded(data, input.subscriptionId, start, end);
    const periodIsCurrent = new Date(end).getTime() >= new Date(subscription.validTo).getTime();
    if (!subscription.supersededBy && !refunded && periodIsCurrent) {
      subscription.state = "active";
      subscription.cancelAtPeriodEnd = false;
      subscription.validFrom = start;
      subscription.validTo = end;
      subscription.graceEndsAt = null;
    }
    // D3: a paid renewal revives the entitlement even after a sweep expired it,
    // mirroring the invoice branch of applyVerifiedStripeEvent.
    const entitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, subscription));
    if (entitlement && !subscription.supersededBy && !refunded && periodIsCurrent) {
      entitlement.state = "active";
      entitlement.validTo = end;
    }
    const initialOrder = !invoiceOrder && input.billingReason === "subscription_create"
      ? data.orders.find((order) => order.stripeSubscriptionId === input.subscriptionId && order.kind === "purchase" && !order.stripeInvoiceId)
      : undefined;
    if (initialOrder) {
      initialOrder.stripeInvoiceId = input.invoiceId;
      initialOrder.servicePeriodStart = start;
      initialOrder.servicePeriodEnd = end;
      initialOrder.stripePaymentIntentId = input.paymentIntentId || initialOrder.stripePaymentIntentId || null;
      initialOrder.paidAt = input.paidAt ?? initialOrder.paidAt;
      if (entitlement && !subscription.supersededBy && !refunded && periodIsCurrent) entitlement.sourceOrderId = initialOrder.id;
      initialOrder.lastStripeStatus = "paid";
      initialOrder.lastSyncedAt = now();
      return initialOrder;
    }
    const order: ProductOrder = invoiceOrder ?? { ...inheritedStripeEnvironment(subscription), id: id("order"), userId: subscription.userId, planId: plan.id, quoteId: `invoice_${input.invoiceId}`, amountMinor: input.amountMinor, currency: plan.currency, status: "paid", paymentMode: "stripe", kind: "purchase", stripeCheckoutSessionId: null, stripeSubscriptionId: input.subscriptionId, stripeInvoiceId: input.invoiceId, createdAt: now() };
    Object.assign(order, { status: "paid", amountMinor: input.amountMinor, servicePeriodStart: start, servicePeriodEnd: end,
      stripePaymentIntentId: input.paymentIntentId || null, lastStripeStatus: "paid", lastSyncedAt: now(), paidAt: input.paidAt });
    const renewalApplied = entitlement && !subscription.supersededBy && !refunded && periodIsCurrent;
    if (renewalApplied) entitlement.sourceOrderId = order.id;
    if (!invoiceOrder) data.orders.unshift(order);
    if (subscription.terminatedByRefundOrderId) order.exceptionCode = "status_mismatch";
    // An archived invoice can be recorded without extending access. It must not announce a renewal.
    if (renewalApplied && input.billingReason !== "subscription_create" && Date.parse(end) > Date.now()) {
      notifySafely(data, {
        userId: subscription.userId,
        templateId: "SUB_RENEWAL_SUCCESS",
        eventKey: `${subscription.id}:${input.currentPeriodStart || input.currentPeriodEnd || end}:SUB_RENEWAL_SUCCESS`,
        params: { plan_name: planDisplayName(plan), new_valid_to: end, renewal_amount: input.amountMinor, ai_points: plan.aiPoints },
      });
    }
    return order;
  });
}

export async function markStripeTrialGrace(subscriptionId: string) {
  return editData((data) => {
    const subscription = data.subscriptions.find((item) => item.stripeSubscriptionId === subscriptionId && item.source === "trial" && item.state !== "expired");
    if (!subscription) return null;
    if (subscription.state === "grace") return subscription;
    const graceEnd = new Date();
    graceEnd.setUTCDate(graceEnd.getUTCDate() + TRIAL_DAYS);
    subscription.state = "grace";
    subscription.graceEndsAt = graceEnd.toISOString();
    subscription.validTo = graceEnd.toISOString();
    const entitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, subscription) && item.state === "active");
    if (entitlement) entitlement.validTo = subscription.validTo;
    data.notifications.unshift({ id: id("notification"), userId: subscription.userId, title: "Payment requires attention", body: "Your course access remains available while payment is resolved.", readAt: null, createdAt: now() });
    return subscription;
  });
}

/**
 * Frozen variables for the failed-renewal notification. Both write points share
 * this so the deferred email channel always receives every variable the template
 * needs — `user_name` included. Email rendering fails closed on a missing
 * variable, so a write point that forgets one silently loses the email.
 */
export function renewalFailedNotificationParams(
  data: ProductData,
  subscription: ProductSubscription,
  plan: ProductPlan | undefined,
  graceEnd: string,
  amountMinor?: number,
) {
  const user = data.users.find((item) => item.id === subscription.userId);
  return {
    user_name: (user?.nickname || "").trim() || "there",
    plan_name: plan ? planDisplayName(plan) : "subscription",
    scope_name: plan ? planScopeName(plan, data) : "",
    renewal_amount: amountMinor ?? plan?.amountMinor ?? 0,
    grace_end_date: graceEnd,
  };
}

export async function markStripeSubscriptionGrace(subscriptionId: string, amountDueMinor?: number, billingPeriodKey?: string, invoiceId?: string, invoicePeriodEnd?: string,
  renewal?: Pick<StripeRenewalFailure, "currency" | "paymentIntentId">) {
  return editData((data) => {
    const subscription = data.subscriptions.find(item => item.stripeSubscriptionId === subscriptionId && item.source === "purchase");
    if (!subscription) return null;
    const existing = invoiceId ? stripeInvoiceOrder(data, subscription, invoiceId) : undefined;
    if (existing?.status === "paid" || existing?.status === "refunded") return subscription;
    if (subscriptionPriceSnapshot(data, subscription)?.billingPeriod) throw new Error("Snapshot subscription requires verified invoice processing.");
    if (invoiceId && renewal) recordFailedStripeRenewal(data, subscription, { ...renewal, invoiceId, amountDueMinor });
    if (subscription.state === "expired") return subscription;
    if (invoicePeriodEnd && Date.parse(invoicePeriodEnd) <= Date.parse(subscription.validTo)) return subscription;
    if (subscription.state === "grace") return subscription;
    const periodEnd = subscription.validTo;
    const graceEnd = new Date();
    graceEnd.setUTCDate(graceEnd.getUTCDate() + TRIAL_DAYS);
    subscription.state = "grace";
    subscription.graceEndsAt = graceEnd.toISOString();
    subscription.validTo = graceEnd.toISOString();
    const entitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, subscription) && item.state === "active");
    if (entitlement) entitlement.validTo = subscription.validTo;
    const plan = data.plans.find((item) => item.id === subscription.planId);
    notifySafely(data, {
      userId: subscription.userId,
      templateId: "SUB_RENEWAL_FAILED",
      eventKey: `${subscription.id}:${billingPeriodKey || periodEnd}:SUB_RENEWAL_FAILED`,
      params: renewalFailedNotificationParams(data, subscription, plan, graceEnd.toISOString(), amountDueMinor),
    });
    return subscription;
  });
}

/** Re-check identity, payment facts and eligibility after network reads. */
export async function authorizeCheckoutAction(order: ProductOrder, intent?: NonNullable<ProductOrder["closureIntent"]>) {
  function authorize(data: ProductData) {
    const current = data.orders.find(item => item.id === order.id && item.userId === order.userId);
    if (!current || current.status !== "pending" || current.paymentMode !== "stripe"
      || current.stripeCheckoutSessionId !== order.stripeCheckoutSessionId || current.stripeInvoiceId !== order.stripeInvoiceId
      || paymentProtected(current)) return false;
    if (!intent) {
      if (current.closureIntent) return false;
      const plan = current.planSnapshot || data.plans.find(item => item.id === current.planId);
      if (!plan) return false;
      if (current.kind === "upgrade") upgradeCalculation(data, current.userId, current.sourceSubscriptionId || "", Boolean(current.upgradeProration));
      else assertPlanPurchaseAllowed(data, current.userId, plan);
      return true;
    }
    if (intent.replacementQuoteId) {
      const quote = data.quotes.find(item => item.id === intent.replacementQuoteId && item.userId === current.userId);
      const plan = quote?.planSnapshot || data.plans.find(item => item.id === quote?.planId);
      if (!quote || !plan || !(Date.parse(quote.expiresAt) > Date.now())) {
        // The provider is still open but the replacement offer is no longer valid.
        if (current.closureIntent?.requestedAt === intent.requestedAt) delete current.closureIntent;
        return false;
      }
      if (quote.kind === "upgrade") upgradeCalculation(data, current.userId, quote.sourceSubscriptionId || "");
      else assertPlanPurchaseAllowed(data, current.userId, plan);
    }
    if (current.closureIntent && current.closureIntent.actorId === intent.actorId
      && current.closureIntent.reason === intent.reason && current.closureIntent.replacementQuoteId === intent.replacementQuoteId) return true;
    if (current.closureIntent && current.closureIntent.requestedAt !== intent.requestedAt
      && current.closureIntent.requestedAt !== order.closureIntent?.requestedAt) return false;
    current.closureIntent = intent;
    return true;
  }
  return intent ? editData(authorize) : authorize(await ensureProductData());
}

export async function prepareStripeCheckout(userId: string, orderId: string, origin: string, locale: Locale) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.userId === userId);
    if (!order) throw new PaymentError("quote_expired");
    return prepareCheckoutInData(data, order, userId, origin, locale);
  }, undefined, "prepare");
}

function prepareCheckoutInData(data: ProductData, order: ProductOrder, userId: string, origin: string, locale: Locale) {
  if (!["pending", "paid"].includes(order.status)) throw new PaymentError("quote_expired");
  if (!order.price) throw new PaymentError("quote_expired");
  if (order.status === "pending" && (paymentProtected(order)
    || order.closureIntent && !order.stripeCheckoutSessionId)) throw new PaymentError("payment_pending", 409, undefined, order.id);
  if (order.status === "pending" && (order.kind || "purchase") === "purchase") {
    const plan = order.planSnapshot || data.plans.find(item => item.id === order.planId);
    if (!plan) throw new PaymentError("invalid_request");
    assertPlanPurchaseAllowed(data, userId, plan);
  }
  if (order.status === "pending" && order.kind === "upgrade") upgradeCalculation(data, userId, order.sourceSubscriptionId || "", Boolean(order.upgradeProration));
  const environment = stripeSandboxEnvironment();
  if (order.stripeEnvironment && order.stripeEnvironment !== environment) throw new PaymentError("payment_unavailable", 503);
  // Older attempts must resend exactly the original parameters under the same Stripe idempotency key.
  if (environment && order.status === "pending" && !order.checkoutOrigin && !order.stripeCheckoutSessionId && order.kind !== "trial_activation") {
    order.stripeEnvironment = environment;
  }
  order.checkoutOrigin ||= origin;
  order.checkoutLocale ||= locale;
  if (order.checkoutStage === "reserved") order.checkoutStage = "prepared";
  return order;
}

function firstPurchaseAttachment(data: ProductData, order: ProductOrder, initial: ProductOrder) {
  const creation = order.checkoutCreation;
  return order.id === initial.id && order.userId === initial.userId && order.quoteId === initial.quoteId &&
    order.planId === initial.planId && order.kind === "purchase" && order.paymentMode === "stripe" &&
    order.status === "pending" && order.checkoutStage === "started" && creation?.state === "started" &&
    isDeepStrictEqual(creation, initial.checkoutCreation) && !order.stripeCheckoutSessionId &&
    !order.closureIntent && !order.paymentReview && !order.reconciliation && !order.checkoutPaymentAttempt &&
    !order.paidAt && !order.closedAt && !order.stripeSubscriptionId && !order.stripeInvoiceId &&
    !order.stripePaymentIntentId && !paymentProtected(order) && !order.replacementOrderId &&
    !data.orders.some(item => item.replacementOrderId === order.id) &&
    data.orders.filter(item => item.id === order.id).length === 1 &&
    data.quotes.filter(q => q.id === order.quoteId || q.replacesQuoteId === order.quoteId).length === 1 &&
    data.quotes.some(q => q.id === order.quoteId && q.userId === order.userId && q.kind === "purchase" &&
      q.planId === order.planId && !q.replacesQuoteId && Date.parse(q.expiresAt) > Date.now());
}

// Keep the measured batch strategy for application callers. Only the
// persistence comparisons explicitly request the candidate order writer.
export async function attachStripeCheckoutSession(userId: string, orderId: string, sessionId: string,
  timing?: { created: number; expires_at: number }, initial?: ProductOrder,
  kind: ProductOrder["kind"] = initial?.kind ?? "purchase", persistence: "batch" | "local" = "batch") {
  return editCheckoutData("attach", (data, allow) => {
    const order = data.orders.find((item) => item.id === orderId && item.userId === userId);
    if (!order) throw new Error("Order not found.");
    if (order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== sessionId) throw new Error("Checkout session conflict.");
    if (data.orders.some(item => item.id !== orderId && item.stripeCheckoutSessionId === sessionId)) throw new Error("Checkout session conflict.");
    if (initial && sessionId && timing && timing.created > 0 && timing.expires_at > timing.created &&
      firstPurchaseAttachment(data, order, initial)) allow();
    order.stripeCheckoutSessionId = sessionId;
    if (order.checkoutCreation || order.checkoutStage) order.checkoutStage = "attached";
    if (order.checkoutCreation) order.checkoutCreation.state = "attached";
    if (timing && timing.created > 0 && timing.expires_at > timing.created) {
      order.checkoutCreatedAt = new Date(timing.created * 1000).toISOString();
      order.checkoutExpiresAt = new Date(timing.expires_at * 1000).toISOString();
    }
    return order;
  }, kind === "purchase" ? { orderId, persistence } : undefined);
}

function grantPurchaseAccess(data: ProductData, userId: string, plan: ProductPlan, amountMinor: number, quoteId: string, stripeCheckoutSessionId?: string, stripeSubscriptionId?: string, stripeCustomerId?: string, stripePaymentIntentId?: string, paidAt?: string) {
  let order = data.orders.find((item) => item.userId === userId && (item.id === quoteId || (Boolean(stripeCheckoutSessionId) && item.stripeCheckoutSessionId === stripeCheckoutSessionId)));
  if (!order) order = data.orders.find((item) => item.userId === userId && item.quoteId === quoteId);
  if (!order) throw new Error("Order not found.");
  if (order.status === "paid" || order.status === "refunded") return order;
  if (order.price?.billingPeriod) throw new Error("Snapshot checkout requires a verified payment period.");
  order.status = "paid";
  order.paidAt = paidAt;
  order.amountMinor = amountMinor;
  order.paymentMode = "stripe";
  order.stripeCheckoutSessionId = stripeCheckoutSessionId || order.stripeCheckoutSessionId || null;
  order.stripeSubscriptionId = stripeSubscriptionId || order.stripeSubscriptionId || null;
  order.stripePaymentIntentId = stripePaymentIntentId || order.stripePaymentIntentId || null;
  const validFrom = now();
  const subscription = subscriptionForPlan(userId, plan, "purchase", validFrom, addMonths(validFrom, plan.termMonths), { ...inheritedStripeEnvironment(order), stripeSubscriptionId: stripeSubscriptionId || null, stripeCustomerId: stripeCustomerId || null });
  order.servicePeriodStart = subscription.validFrom;
  order.servicePeriodEnd = subscription.validTo;
  const entitlement = entitlementForPlan(userId, plan, "purchase", subscription.validTo, subscription.id, order.id);
  data.subscriptions.unshift(subscription);
  const trial = data.subscriptions.find((item) => item.userId === userId && item.planId === plan.id && item.source === "trial" && item.state === "active");
  if (trial) trial.state = "expired";
  data.entitlements.forEach((item) => {
    if (item.userId === userId && item.source === "trial" && item.state === "active" && entitlementOverlapsPlan(data, item, plan)) item.state = "expired";
  });
  data.entitlements = data.entitlements.filter((item) => !(item.userId === userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan)));
  data.entitlements.unshift(entitlement);
  data.notifications.unshift({ id: id("notification"), userId, title: "Purchase complete", body: "Your course access is now available in My Learning.", readAt: null, createdAt: now() });
  return order;
}

export async function fulfilStripeCheckout(input: { eventId: string; eventType: string; sessionId: string; userId: string; quoteId: string; planId: string; amountMinor?: number; currency?: string; subscriptionId?: string; customerId?: string; paymentIntentId?: string; paidAt?: string }) {
  return editData((data) => {
    data.stripeEvents ||= [];
    if (data.stripeEvents.some((item) => item.id === input.eventId)) return { duplicate: true, order: null };
    data.stripeEvents.unshift({ id: input.eventId, type: input.eventType, processedAt: now() });
    const order = data.orders.find((item) => item.userId === input.userId && (item.stripeCheckoutSessionId === input.sessionId || item.quoteId === input.quoteId));
    const plan = data.plans.find((item) => item.id === input.planId);
    if (!order || !plan) throw new Error("Checkout order or plan not found; retry this event.");
    if (order.paymentMode !== "stripe" || order.planId !== plan.id) throw new Error("Checkout does not match the order.");
    if (input.amountMinor !== undefined && input.amountMinor !== order.amountMinor) throw new Error("Checkout amount does not match the order.");
    if (input.currency !== undefined && input.currency !== order.currency) throw new Error("Checkout currency does not match the order.");
    if (order.kind === "upgrade") {
      order.stripeCheckoutSessionId = input.sessionId;
      order.stripeSubscriptionId = input.subscriptionId || order.stripeSubscriptionId || null;
      order.stripePaymentIntentId = input.paymentIntentId || order.stripePaymentIntentId || null;
    }
    const paid = order.kind === "upgrade"
      ? fulfilUpgrade(data, input.userId, order, plan)
      : grantPurchaseAccess(data, input.userId, plan, order.amountMinor, order.quoteId, input.sessionId, input.subscriptionId, input.customerId, input.paymentIntentId, input.paidAt);
    return { duplicate: false, order: paid };
  });
}

export async function stripeEventProcessed(eventId: string) {
  const data = await ensureProductData();
  return data.stripeEvents.some(item => item.id === eventId);
}

export async function completeStripeEvent(eventId: string, eventType: string) {
  return editData((data) => {
    data.stripeEvents ||= [];
    if (data.stripeEvents.some((item) => item.id === eventId)) return false;
    data.stripeEvents.unshift({ id: eventId, type: eventType, processedAt: now() });
    return true;
  });
}

export async function recordStripeCheckoutFailure(input: { eventId: string; eventType: string; orderId: string; sessionId: string; status: "failed" | "canceled" }) {
  return editData(data => {
    if (data.stripeEvents.some(item => item.id === input.eventId)) return;
    const order = data.orders.find(item => item.id === input.orderId && item.paymentMode === "stripe");
    if (!order) throw new Error("Checkout order not found; retry this event.");
    if (order.stripeCheckoutSessionId !== input.sessionId) throw new Error("Checkout session does not match the order.");
    if (order.status !== "paid" && order.status !== "refunded") {
      order.status = input.status;
      order.lastStripeStatus = input.status;
      order.failureReason = input.eventType;
    }
    data.stripeEvents.unshift({ id: input.eventId, type: input.eventType, processedAt: now() });
  });
}

function notifyAutoRenewCancelledInData(data: ProductData, subscription: ProductSubscription, operationId?: string) {
  if (subscription.source !== "purchase") return;
  const plan = data.plans.find(item => item.id === subscription.planId);
  notifySafely(data, {
    userId: subscription.userId,
    templateId: "SUB_AUTORENEW_CANCELLED",
    eventKey: operationId ? `${subscription.id}:${operationId}:SUB_AUTORENEW_CANCELLED` : `${subscription.id}:${subscription.validTo}:SUB_AUTORENEW_CANCELLED`,
    params: { plan_name: plan ? planDisplayName(plan) : "subscription", valid_to: subscription.validTo },
  });
}

function cancelSubscriptionInData(data: ProductData, userId: string, subscriptionId: string, reason?: { code?: ProductSubscription["cancelReasonCode"]; text?: string }, operationId?: string) {
    const subscription = data.subscriptions.find((item) => item.id === subscriptionId && item.userId === userId);
    if (!subscription) throw new SubscriptionManagementError("not_found", 404);
    if (Date.parse(subscription.validTo) <= Date.now() || subscription.state === "expired") throw new SubscriptionManagementError("expired");
    if (["cancel_at_period_end", "trial_canceled"].includes(subscription.state)) {
      if (reason) {
        subscription.cancelReasonCode = reason.code || null;
        subscription.cancelReasonText = reason.code === "other" ? (reason.text || "").trim().slice(0, 500) : null;
      }
      if (operationId) notifyAutoRenewCancelledInData(data, subscription, operationId);
      return subscription;
    }
    subscription.cancelReasonCode = reason?.code || null;
    subscription.cancelReasonText = reason?.code === "other" ? (reason.text || "").trim().slice(0, 500) : null;
    if (subscription.source === "trial") {
      subscription.state = "trial_canceled";
      const entitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, subscription) && item.validTo === subscription.validTo);
      if (entitlement) entitlement.state = "expired";
      data.notifications.unshift({ id: id("notification"), userId, title: "Subscription updated", body: "Trial access has ended.", readAt: null, createdAt: now() });
    } else {
      subscription.state = "cancel_at_period_end";
      subscription.cancelAtPeriodEnd = true;
      notifyAutoRenewCancelledInData(data, subscription, operationId);
    }
    return subscription;
}

export async function cancelSubscription(userId: string, subscriptionId: string, reason?: { code?: ProductSubscription["cancelReasonCode"]; text?: string }) {
  return editData(data => cancelSubscriptionInData(data, userId, subscriptionId, reason));
}

export async function resumeSubscription(userId: string, subscriptionId: string) {
  return editData(data => resumeSubscriptionInData(data, userId, subscriptionId));
}

function resumeSubscriptionInData(data: ProductData, userId: string, subscriptionId: string) {
    const subscription = data.subscriptions.find((item) => item.id === subscriptionId && item.userId === userId);
    if (!subscription) throw new Error("Subscription not found.");
    if (subscription.state === "active" && Date.parse(subscription.validTo) > Date.now()) return subscription;
    if (!(subscription.source === "purchase" ? subscription.state === "cancel_at_period_end" : ["trial_canceled", "cancel_at_period_end"].includes(subscription.state)) || Date.parse(subscription.validTo) <= Date.now()) throw new SubscriptionManagementError("resume_unavailable");
    subscription.state = "active";
    subscription.cancelAtPeriodEnd = false;
    const entitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, subscription) && item.validTo === subscription.validTo);
    if (entitlement && subscription.source === "trial") entitlement.state = "active";
    // PRD §5: turning auto-renewal back on sends no notification.
    return subscription;
}

export async function prepareSubscriptionChange(userId: string, input: SubscriptionChange) {
  return editData(data => {
    const subscription = data.subscriptions.find(item => item.id === input.subscriptionId && item.userId === userId);
    if (!subscription) throw new SubscriptionManagementError("not_found", 404);
    if (data.orders.some(({ refundOperation: task }) => task?.subscriptionId === subscription.id && task.stopRenewal
      && !task.completedAt && (input.action === "resume" || Date.parse(task.leaseUntil) > Date.now()))) throw new SubscriptionManagementError("change_pending", 409);
    if (subscription.state === "expired" || Date.parse(subscription.validTo) <= Date.now()) throw new SubscriptionManagementError("expired");
    if (input.action === "resume" && (data.orders.some(item => item.historicalResolution && item.userId === userId &&
      subscription.stripeSubscriptionId && item.stripeSubscriptionId === subscription.stripeSubscriptionId)
      || !["active", "cancel_at_period_end", ...(subscription.source === "trial" ? ["trial_canceled"] : [])].includes(subscription.state))) throw new SubscriptionManagementError("resume_unavailable");
    const previous = subscription.renewalChange;
    if (previous && !previous.completed) {
      if (previous.action !== input.action) throw new SubscriptionManagementError("change_pending", 409);
      previous.reasonCode = input.reasonCode;
      previous.reasonText = input.reasonText;
      return { subscription, operation: previous };
    }
    const done = input.action === "cancel" ? ["cancel_at_period_end", "trial_canceled"].includes(subscription.state) : subscription.state === "active";
    if (done) return { subscription, operation: null };
    subscription.renewalChange = { ...input, id: id("renewal"), completed: false };
    return { subscription, operation: subscription.renewalChange };
  });
}

export async function completeSubscriptionChange(userId: string, subscriptionId: string, operationId: string) {
  return editData(data => {
    const source = data.subscriptions.find(item => item.id === subscriptionId && item.userId === userId);
    const operation = source?.renewalChange;
    if (!source || !operation || operation.id !== operationId) throw new SubscriptionManagementError("change_pending", 409);
    if (operation.completed) return source;
    const current = source.state === "expired" && source.stripeSubscriptionId
      ? data.subscriptions.find(item => item.userId === userId && item.stripeSubscriptionId === source.stripeSubscriptionId && ["active", "cancel_at_period_end", "grace"].includes(item.state)) || source : source;
    const subscription = operation.action === "cancel" ? cancelSubscriptionInData(data, userId, current.id, { code: operation.reasonCode, text: operation.reasonText }, operation.id)
      : resumeSubscriptionInData(data, userId, current.id);
    operation.completed = true;
    return subscription;
  });
}

function courseCompletion(course: ProductCourse, events: ProductStudyEvent[], language?: string) {
  const siteLanguage = language ? localeFrom(language) : localeFrom(course.defaultContentLanguage);
  const completedLessonIds = completedLessonIdsForEffectiveLanguage(course, events, siteLanguage);
  const lessons = lessonSlots(course).filter((lesson): lesson is ProductLesson => lesson !== null);
  return { completedLessonIds, completedContentIds: completedContents(course, siteLanguage, lessons, completedLessonIds) };
}

function completedContents(course: ProductCourse, siteLanguage: Locale, lessons: ProductLesson[], ids: string[]) {
  if (!ids.length) return [];
  const completed = new Set(ids);
  const contents = new Set<string>();
  for (const mode of ["text", "video"] as const) {
    for (const lesson of lessons) {
      if (!completed.has(lesson.id)) continue;
      const effective = lessonEffectiveLanguage(course, lesson, siteLanguage);
      for (const point of courseKnowledgePoints({ sections: [{ id: "", title: "", lessons: [lesson] }], defaultContentLanguage: course.defaultContentLanguage }, mode, effective)) {
        if (point.contentId) contents.add(point.contentId);
      }
    }
  }
  return [...contents];
}

function recentModeForTrack(course: ProductCourse, snapshot: ReturnType<typeof lessonBookmarkSnapshot>, events: readonly ProductStudyEvent[], siteLanguage: Locale, language: Locale, record?: ProductStudyRecord): CourseLearningMode | null {
  let mode: CourseLearningMode | null = null;
  let at = "";
  const consider = (candidate: CourseLearningMode | null | undefined, timestamp: string) => {
    if (!isCourseLearningMode(candidate)) return;
    if (!mode || timestamp >= at) { mode = candidate; at = timestamp; }
  };
  if (record && language === localeFrom(course.defaultContentLanguage)) consider(record.currentMode, "");
  const lessons = new Map(lessonSlots(course).filter((lesson): lesson is ProductLesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  for (const event of events) {
    if (!event.learningMode) continue;
    const lesson = lessons.get(event.lessonId);
    if (!lesson || eventEffectiveLanguage(course, lesson, event) !== language) continue;
    consider(event.learningMode, event.createdAt);
  }
  for (const [lessonId, modes] of Object.entries(snapshot.bookmarks)) {
    const lesson = lessons.get(lessonId);
    if (!lesson || lessonEffectiveLanguage(course, lesson, siteLanguage) !== language) continue;
    const bookmark = latestValidBookmarkForLesson(snapshot.bookmarks, snapshot.versions[lessonId], lessonId);
    if (bookmark) consider(bookmark.mode, bookmark.updatedAt);
  }
  return mode;
}

/** The lesson route already resolved access and the published edition.
 * Return only completion for that course without projecting unrelated cards. */
export async function getCourseCompletion(userId: string, course: ProductCourse, language: "en-GB" | "zh-CN") {
  const data = await ensureProductData();
  const { events } = studyHistoryFor(data, userId, course);
  return courseCompletion(course, events, language);
}

export async function getLearningOverview(userId: string, requestedLanguage?: "en-GB" | "zh-CN") {
  return (await readLearningSnapshot(userId, requestedLanguage, true)).overview;
}

export function publicSubscription(subscription: ProductSubscription | null) {
  if (!subscription?.stripeEnvironment && !subscription?.stripeGraceInvoiceId) return subscription;
  const copy = { ...subscription };
  delete copy.stripeEnvironment;
  delete copy.stripeGraceInvoiceId;
  return copy;
}

function subscriptionSummary(data: SubscriptionView, at: Date) {
  const subscriptions = data.subscriptions.map(subscription => ({
    ...publicSubscription(subscription)!,
    state: subscriptionDisplayState(subscription, at.getTime()),
    plan: data.plans.find(plan => plan.id === subscription.planId) || null,
  }));
  const orders = data.orders.map(order => ({ ...order, plan: order.planSnapshot || data.plans.find(plan => plan.id === order.planId) || null }));
  return { subscriptions, orders };
}

export async function getSubscriptionOverview(userId: string) {
  return subscriptionSummary(await readSubscriptionView(userId), new Date());
}

/** Resolve visibility first. Cards and access share a single read-only snapshot. */
export async function getLearningDashboard(userId: string, requestedLanguage?: "en-GB" | "zh-CN", options?: { prepareCardDetails?: boolean }) {
  return loadLearningDashboard(userId, requestedLanguage, options?.prepareCardDetails ? "cards" : "dashboard");
}

// Only the API returns the overview alone. Dashboard callers also consume course metadata.
export async function getSyncedLearningOverview(userId: string, requestedLanguage?: "en-GB" | "zh-CN") {
  return (await loadLearningDashboard(userId, requestedLanguage, "overview")).overview;
}

async function loadLearningDashboard(userId: string, requestedLanguage: "en-GB" | "zh-CN" | undefined, scope: "dashboard" | "overview" | "cards") {
  const withPortalCategories = scope === "cards";
  const source = adminCatalogueEnabled() && deliverySource();
  if (source) {
    const current = await readDeliveredLearningView(userId, source, withPortalCategories, scope === "overview");
    if (current) return readLearningSnapshot(userId, requestedLanguage, true, current);
  }
  const verified = await ensureCourseSourceSynced();
  let view = await readLearningView(userId, withPortalCategories);
  if (withPortalCategories && verified && adminCatalogueEnabled() && await refreshLearningCardDetails(view, userId)) {
    view = await readLearningView(userId, withPortalCategories);
  }
  return readLearningSnapshot(userId, requestedLanguage, verified, view);
}

function learningHistoryCourseIds(data: LearningView, userId: string) {
  return new Set([
    ...data.studyRecords.filter(record => record.userId === userId).map(record => record.courseId),
    ...data.studyEvents.filter(event => event.userId === userId && event.accessContext !== "preview").map(event => event.courseId),
  ]);
}

/** Only cold, currently authorised courses on this learner's dashboard need their syllabus. */
async function refreshLearningCardDetails(data: LearningView, userId: string) {
  const history = learningHistoryCourseIds(data, userId);
  const courses = currentLearnerCourses(data, true, true).filter(course =>
    course.origin === "admin" && course.status === "published" && history.has(course.id)
    && !hasCurrentSyllabus(course) && activeLearningEntitlement(data, userId, course.id));
  if (!courses.length) return false;
  const { refreshVerifiedCourseDetail } = await import("./adminCourseMirror");
  const concurrency = 4;
  // Keep the card read responsive if a lookup stalls. A lookup shared with
  // another page may finish after this request and warm the next card read.
  const deadline = AbortSignal.timeout(2_000);
  const stopped = Promise.withResolvers<null>();
  deadline.addEventListener("abort", () => stopped.resolve(null), { once: true });
  let next = 0;
  const hydrate = async () => {
    while (!deadline.aborted && next < courses.length) await refreshVerifiedCourseDetail(courses[next++]);
  };
  await Promise.race([Promise.all(Array.from({ length: Math.min(concurrency, courses.length) }, hydrate)), stopped.promise]);
  // An attempted refresh may have committed a syllabus or raced an access
  // change. Re-read the learner and courses together before projecting cards.
  return true;
}

function currentLearnerCourses<T extends CourseVisibility>(data: { courses: T[] }, verified: boolean, includeHidden = false) {
  return learnerCourses(data.courses, adminCatalogueEnabled(), includeHidden).filter(course => verified || course.origin !== "admin");
}

export async function getLearnerCatalogue() {
  const adminMode = adminCatalogueEnabled();
  const verified = await ensureCourseSourceSynced();
  const data = await ensureProductData();
  return { data, courses: currentLearnerCourses(data, verified), catalogueVerified: verified, adminMode };
}

function firstById<T extends { id: string }>(items: T[]) {
  const index = new Map<string, T>();
  for (const item of items) if (!index.has(item.id)) index.set(item.id, item);
  return index;
}

async function readLearningSnapshot(userId: string, requestedLanguage: "en-GB" | "zh-CN" | undefined, verified: boolean,
  prepared?: LearningView) {
  const view = prepared ?? await readLearningView(userId);
  const currentTime = new Date();
  const data = {
    ...view,
    entitlements: view.entitlements.map(grant => grant.state === "active" && new Date(grant.validTo) <= currentTime
      ? { ...grant, state: "expired" as const } : grant),
  };
  const courseIds = learningHistoryCourseIds(data, userId);
  const { subscriptions, orders } = subscriptionSummary(data, currentTime);
  const accessState = accessStateFromSubscriptions(subscriptions);
  const user = data.users.find(item => item.id === userId);
  // Keep input order, including preview events needed to rebuild mixed history.
  const records = Map.groupBy(data.studyRecords, record => record.courseId);
  const events = Map.groupBy(data.studyEvents, event => event.courseId);
  // A category or global grant can precede a direct grant. Keep the original priority in that case.
  const directGrants = data.entitlements.every(grant => grant.scope === "course" || !grant.scope && grant.courseId !== "*")
    ? Map.groupBy(data.entitlements, grant => grant.scopeId || grant.courseId) : null;
  const forCourse = (id: string): LearningView => ({
    ...data,
    studyRecords: records.get(id) ?? [],
    studyEvents: events.get(id) ?? [],
    entitlements: directGrants ? directGrants.get(id) ?? [] : data.entitlements,
  });
  // Local duplicates may have different statuses. Access uses the first published
  // edition with its original syllabus, display the first visible one.
  const catalogue = currentLearnerCourses(data, verified, true);
  const publishedById = firstById(catalogue.filter(course => course.status === "published"));
  const available = catalogue
    .filter(course => !course.adminHidden || canAccessHiddenCourse(forCourse(course.id), userId, course))
    .map(course => courseIds.has(course.id) && hasCurrentSyllabus(course) ? course : { ...course, adminDetailSyncedAt: undefined, sections: [] });
  const visibleById = firstById(available);
  // Server-only. Keep card positions on the same verified revision as their access and syllabus.
  const cardRecords = new Map<string, ProductStudyRecord>();
  const cardEvents = new Map<string, ProductStudyEvent[]>();
  const courses = [...courseIds].flatMap((courseId) => {
    const course = visibleById.get(courseId);
    if (!course) return [];
    // Recover authorised Study events even if the aggregate record is missing.
    const scoped = forCourse(courseId);
    const { record, events: courseEvents } = studyHistoryFor(scoped, userId, course);
    if (!record) return [];
    const published = publishedById.get(courseId);
    const entitlement = published ? learningGrantForCourse(scoped, userId, published) : null;
    if (entitlement) {
      cardRecords.set(courseId, record);
      cardEvents.set(courseId, courseEvents);
    }
    const siteLanguage = localeFrom(requestedLanguage || user?.locale || course.defaultContentLanguage);
    const defaultLanguage = localeFrom(course.defaultContentLanguage);
    const learningLanguage = courseTrackLanguage(course, siteLanguage);
    const { lessons, lessonMap, siteEvents, openedLessonIds, completedLessonIds, snapshot, bookmarkRevision, lastViewed } =
      studyTrack(course, record, courseEvents, siteLanguage);
    const preferredMode = preferredCourseMode(user, courseId, "entitled", learningLanguage, defaultLanguage, record);
    let latestBookmarkMode: CourseLearningMode | null = null;
    let latestBookmarkAt = "";
    for (const [lessonId, modes] of Object.entries(snapshot.bookmarks)) {
      for (const candidate of ["video", "text"] as const) {
        const bookmark = modes[candidate];
        if (!bookmark || bookmark.contentVersion !== snapshot.versions[lessonId]?.[candidate]) continue;
        if (!latestBookmarkMode || bookmark.updatedAt >= latestBookmarkAt) {
          latestBookmarkMode = bookmark.mode;
          latestBookmarkAt = bookmark.updatedAt;
        }
      }
    }
    let latestEventMode: CourseLearningMode | null = null;
    let latestEventAt = "";
    for (const event of siteEvents) {
      if (!event.learningMode) continue;
      if (!latestEventMode || event.createdAt >= latestEventAt) {
        latestEventMode = event.learningMode;
        latestEventAt = event.createdAt;
      }
    }
    const lastMode = preferredMode || latestBookmarkMode || latestEventMode
      || (learningLanguage === defaultLanguage && isCourseLearningMode(record.currentMode) ? record.currentMode : null)
      || "text";
    const modes = availableCourseLearningModes(course, learningLanguage);
    const mode = modes.includes(lastMode) ? lastMode : modes[0] || "text";
    const points = courseKnowledgePoints(course, mode, learningLanguage);
    const cursor = localizedStudyPosition(course, record, courseEvents, mode, learningLanguage, {
      lessons: lessonMap, points, snapshot: learningLanguage === siteLanguage ? snapshot : undefined,
    });
    const pointProgress = cursor ? knowledgeProgressForPoints(points, mode, cursor) : null;
    const lastViewedLessonId = lastViewed(lessons);
    const legacyCurrentLessonId = learningLanguage === defaultLanguage ? record.currentLessonId : null;
    const position = pointProgress?.lessonId ? pointProgress
      : points.find(point => point.lessonId === (lastViewedLessonId ?? legacyCurrentLessonId)) || points[0];
    const currentLessonId = lastViewedLessonId || position?.lessonId || legacyCurrentLessonId || null;
    const computed = { progress: 0, progressFailed: false, completed: false };
    const completedContentIds = completedContents(course, siteLanguage, lessons, completedLessonIds);
    const previewLesson = publicFirstLesson(course);
    const previewLessons = previewLesson ? [previewLesson] : [];
    const previewLessonIds = previewLessons.map((lesson) => lesson.id);
    const completedPreviewIds = previewLessonIds.filter((id) => completedLessonIds.includes(id));
    const accessEnded = scoped.entitlements.some((item) => item.userId === userId && (item.state === "expired" || item.state === "revoked") && learningGrantCoversCourse(item, course));
    const { cardState, cta } = resolveOverviewCard({
      courseStatus: course.status,
      progressFailed: computed.progressFailed,
      completed: computed.completed,
      hasLiveEntitlement: Boolean(entitlement),
      previewLessonIds,
      openedLessonIds,
      completedPreviewIds,
      accessEnded,
    });
    return {
      id: record.id || `access_${userId}_${courseId}`,
      userId,
      courseId,
      startedAt: record.startedAt || null,
      updatedAt: record.updatedAt || entitlement?.validTo || null,
      bookmarkRevision,
      currentLessonId,
      currentContentId: position?.contentId || null,
      mode,
      preferredMode,
      currentLessonTitle: lessons.find((lesson) => lesson.id === currentLessonId)?.title || null,
      lessonCount: course.origin === "admin" && !course.adminDetailSyncedAt ? course.catalogueLessonCount ?? lessons.length : lessons.length,
      courseDescription: course.description || "",
      courseCategory: course.category || "European Humanities",
      totalMinutes: lessons.reduce((total, lesson) => total + (Number.isFinite(lesson.durationMinutes) ? lesson.durationMinutes : 0), 0),
      courseStatus: course.status || "draft",
      totalSeconds: record.totalSeconds || 0,
      openedLearningPointCount: pointProgress?.current ?? openedLessonIds.length,
      totalLearningPoints: pointProgress?.total ?? lessons.length,
      progress: computed.progress,
      progressFailed: computed.progressFailed,
      completedAt: computed.completed ? record.completedAt || now() : null,
      completedLessonIds,
      legacyCompletedLessonIds: [...completedLessonIds],
      completedContentIds,
      nextPreviewLessonId: previewLessons.find((lesson) => !openedLessonIds.includes(lesson.id))?.id || null,
      previewAvailable: previewLessons.length > 0,
      courseTitle: course.title || courseId,
      entitlement,
      cardState,
      cta,
      accessEnded,
    };
  });
  const empty = overviewEmptyState(courses.length, accessState);
  // D2 LEARN-04: the "Current access" list follows the same existence + published
  // requirement as activeEntitlement; an entitlement only covers an unpublished
  // course must not be presented as live access.
  const publishedCourses = available.filter(course => course.status === "published");
  const publishedIds = directGrants && new Set(publishedCourses.map(course => course.id));
  const entitlements = data.entitlements.filter(item => item.userId === userId && item.state === "active" && new Date(item.validTo) > currentTime
    && (publishedIds ? publishedIds.has(item.scopeId || item.courseId) : publishedCourses.some(course => learningGrantCoversCourse(item, course))));
  const overview = {
    courses,
    subscriptions,
    orders,
    notifications: [],
    unreadCount: 0,
    notificationsPlaceholder: true,
    entitlements,
    accessState,
    emptyState: empty.emptyState,
    emptyCta: empty.emptyCta,
  };
  return { overview, cardRecords, cardEvents, portalCategories: view.portalCategories ?? defaultPortalContent.categories,
    courses: publishedCourses };
}

export async function getOrderForUser(userId: string, orderId: string) {
  const data = await readOrderView(userId, orderId);
  const order = data.orders.find(item => item.id === orderId && item.userId === userId);
  if (!order) return null;
  return { ...order, plan: order.planSnapshot || data.plans.find((plan) => plan.id === order.planId) || null };
}

export async function listOrdersForUser(userId: string) {
  const data = await readOrderView(userId);
  return data.orders.map(order => ({ ...order,
    plan: order.planSnapshot || data.plans.find(plan => plan.id === order.planId) || null,
  })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function recordOrderPaymentReview(userId: string, orderId: string, review: PaymentReview, action: OrderAction, actorId = userId, actorRole: "learner" | "operator" = "learner", closureRequested = false) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.userId === userId);
    if (!order) return null;
    // A concurrent Webhook's terminal result always wins over an in-flight query.
    // A delayed open/unavailable response cannot erase an earlier paid discrepancy.
    if (order.status === "pending" && !order.paymentReview?.paidMismatch) {
      order.paymentReview = review;
      if (review.expiresAt && order.stripeCheckoutSessionId) order.checkoutExpiresAt ||= review.expiresAt;
    }
    if (order.status === "canceled") {
      const intent = order.closureIntent;
      if ((action === "cancel" && closureRequested || intent) && !order.cancellation) {
        order.cancellation = { actorId: intent?.actorId || actorId, actorRole: intent?.actorRole || actorRole, createdAt: review.checkedAt };
      }
      order.closedAt ||= review.checkedAt;
      order.closureReason ||= intent?.reason || (order.cancellation ? "customer_canceled" : "checkout_expired");
    }
    order.lastSyncedAt = review.checkedAt;
    if (review.providerStatus && (order.status === "pending" || order.status === "paid" && ["paid", "complete"].includes(review.providerStatus)
      || order.status === "canceled" && ["expired", "void"].includes(review.providerStatus) || order.status === "failed" && ["failed", "uncollectible"].includes(review.providerStatus))) order.lastStripeStatus = review.providerStatus;
    order.exceptionCode = order.status === "pending" && review.state === "unavailable" ? "synchronization_failed" : order.status === "pending" && review.state === "synchronising" ? "event_missing" : null;
    order.failureReason = order.status === "pending" ? review.reason : null;
    const key = `${order.id}:${action}:${order.status}:${review.state}:${review.providerStatus}:${review.reason}`;
    const cancellationFailed = action === "cancel" && order.status !== "canceled" && (order.status !== "pending" || review.state === "awaiting_payment");
    if (!data.orderActivities.some(item => item.deduplicationKey === key)) addOrderActivity(data, {
      orderId, operatorId: actorId, actorRole, deduplicationKey: key, action: `${action}_payment`,
      result: review.state === "unavailable" || cancellationFailed ? "failed" : order.status === "pending" && review.state !== "awaiting_payment" ? "processing" : "succeeded",
      reason: review.reason || (cancellationFailed ? order.status === "paid" ? "payment_already_completed" : "payment_still_open" : null), providerReference: order.stripeInvoiceId || order.stripeCheckoutSessionId || null,
    });
    return order;
  }, undefined, "review");
}

export function addOrderActivity(data: ProductData, input: Omit<ProductOrderActivity, "id" | "createdAt">) {
  const activity: ProductOrderActivity = { id: id("order_activity"), createdAt: now(), ...input };
  data.orderActivities.unshift(activity);
  return activity;
}

export async function listOperatorOrders(filters?: { search?: string; status?: string; paymentMode?: string }) {
  const data = await ensureProductData();
  const search = filters?.search?.trim().toLowerCase();
  return data.orders.filter((order) => {
    const email = data.users.find((user) => user.id === order.userId)?.email || order.userId;
    return (!search || order.id.toLowerCase().includes(search) || email.toLowerCase().includes(search))
      && (!filters?.status || order.status === filters.status)
      && (!filters?.paymentMode || order.paymentMode === filters.paymentMode);
  }).map((order) => ({
    ...order,
    userEmail: data.users.find((user) => user.id === order.userId)?.email || order.userId,
    plan: data.plans.find((plan) => plan.id === order.planId) || null,
    subscription: publicSubscription(data.subscriptions.find((subscription) => subscription.userId === order.userId && subscription.planId === order.planId && subscription.source === "purchase") || null),
    activities: data.orderActivities.filter((activity) => activity.orderId === order.id),
  })).sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function recordOrderActivity(input: Omit<ProductOrderActivity, "id" | "createdAt">) {
  return editData((data) => addOrderActivity(data, input));
}

function stripePeriodWasRefunded(data: ProductData, subscriptionId: string | undefined, start: string, end: string) {
  return Boolean(subscriptionId) && data.orders.some(order => order.stripeSubscriptionId === subscriptionId && order.status === "refunded"
    && (!order.refundConfirmedAt || !order.servicePeriodStart || !order.servicePeriodEnd
      || (Date.parse(start) < Date.parse(order.servicePeriodEnd) && Date.parse(end) > Date.parse(order.servicePeriodStart))));
}

function refundGrants(data: ProductData, order: ProductOrder) {
  const plan = order.planSnapshot ?? data.plans.find(item => item.id === order.planId);
  const subscriptions = new Map(data.subscriptions.filter(item => item.userId === order.userId && item.source === "purchase"
    && (order.stripeSubscriptionId ? item.stripeSubscriptionId === order.stripeSubscriptionId
      : !item.stripeSubscriptionId && item.planId === order.planId && item.validFrom === order.servicePeriodStart))
    .map(item => [item.id, item]));
  const grants: ProductEntitlement[] = [];
  for (const grant of data.entitlements) {
    if (grant.userId !== order.userId || grant.source !== "purchase") continue;
    if (grant.sourceOrderId) {
      if (grant.sourceOrderId === order.id) grants.push(grant);
      continue;
    }
    // A cancellation webhook can expire the exact grants selected by the in-flight operation.
    if (grant.state !== "active" || !(Date.parse(grant.validTo) > Date.now())) {
      if (order.refundOperation?.grantIds.includes(grant.id) && order.refundOperation.subscriptionId === grant.subscriptionId) grants.push(grant);
      continue;
    }
    const subscription = grant.subscriptionId && subscriptions.get(grant.subscriptionId);
    if (!subscription) {
      // An older unbound grant may overlap this purchase, but overlap alone cannot prove ownership.
      if (!grant.subscriptionId && (!plan || entitlementOverlapsPlan(data, grant, plan))) return null;
      if (!order.stripeSubscriptionId && !order.servicePeriodStart && (!plan || entitlementOverlapsPlan(data, grant, plan))) return null;
      continue;
    }
    if (!entitlementMatchesSubscription(grant, subscription)) return null;
    const periodOrders = data.orders.filter(item => item.userId === order.userId && item.planId === subscription.planId
      && item.paymentMode === "stripe" && item.status === "paid" && item.amountMinor > 0
      && (item.stripeSubscriptionId || null) === (subscription.stripeSubscriptionId || null)
      && item.servicePeriodStart && item.servicePeriodEnd
      && (item.upgradeProration ? new Date(item.upgradeProration.periodStart * 1000).toISOString() : item.servicePeriodStart) === subscription.validFrom
      && (item.servicePeriodEnd === subscription.validTo || (subscription.state === "grace" && Date.parse(item.servicePeriodEnd) < Date.parse(subscription.validTo))));
    if (periodOrders.length !== 1) return null;
    if (periodOrders[0].id === order.id) grants.push(grant);
  }
  return grants;
}

export function refundContext(data: ProductData, orderId: string) {
  const order = data.orders.find(item => item.id === orderId && item.paymentMode === "stripe" && item.amountMinor > 0 && item.kind !== "trial_activation");
  if (!order) throw new BackofficeOrderProblem("order_not_found");
  if (order.status !== "paid" && !(order.status === "refunded" && order.refundConfirmedAt)) throw new BackofficeOrderProblem("order_not_paid");
  const start = Date.parse(order.servicePeriodStart || ""), end = Date.parse(order.servicePeriodEnd || "");
  const matches = data.subscriptions.filter(item => item.stripeSubscriptionId === order.stripeSubscriptionId);
  const subscription = matches[0];
  if (!order.stripeSubscriptionId || matches.length !== 1 || subscription.userId !== order.userId || subscription.source !== "purchase"
    || !subscription.stripeCustomerId || !(start < end) || order.kind === "upgrade" || order.upgradeCredit || order.upgradeProration
    || subscription.supersededBy || (subscription.renewalChange && !subscription.renewalChange.completed)) throw new BackofficeOrderProblem("refund_review");
  const environment = stripeSandboxEnvironment();
  if ((order.stripeEnvironment && order.stripeEnvironment !== environment)
    || (subscription.stripeEnvironment && subscription.stripeEnvironment !== environment)) throw new BackofficeOrderProblem("refund_review");
  const grants = refundGrants(data, order);
  if (!grants || grants.some(grant => !entitlementMatchesSubscription(grant, subscription))) throw new BackofficeOrderProblem("access_unresolved");
  const related = data.orders.filter(item => item.id !== order.id && item.stripeSubscriptionId === order.stripeSubscriptionId && item.status === "paid");
  const historical = end <= Date.parse(subscription.validFrom) && end <= Date.now();
  // Credit-based upgrades do not have a Stripe subscription ID until their own Checkout completes.
  if (!historical && data.orders.some(item => item.kind === "upgrade" && item.status === "pending"
    && (item.sourceSubscriptionId === subscription.id || item.stripeSubscriptionId === order.stripeSubscriptionId))) {
    throw new BackofficeOrderProblem("refund_review");
  }
  if (related.some(item => item.userId !== order.userId || !item.servicePeriodStart || !item.servicePeriodEnd
    || !(Date.parse(item.servicePeriodStart) < Date.parse(item.servicePeriodEnd))
    || (Date.parse(item.servicePeriodEnd) > start && (!historical || Date.parse(item.servicePeriodStart) < end)))
    || (historical && grants.some(item => item.state === "active" && Date.parse(item.validTo) > Date.now()))
    || (!historical && (subscription.planId !== order.planId || Date.parse(subscription.validFrom) !== start || Date.parse(subscription.validTo) !== end
      || data.entitlements.some(item => item.subscriptionId === subscription.id && item.state === "active" && !grants.includes(item))))) {
    throw new BackofficeOrderProblem("refund_review");
  }
  if (!historical && subscription.state !== "expired" && end > Date.now() && !grants.length) throw new BackofficeOrderProblem("access_unresolved");
  return { order, subscription, customer: subscription.stripeCustomerId, historical, grants };
}

export function finishRefund(data: ProductData, orderId: string, operatorId: string, operationId: string,
  payment: { intentId: string; invoiceId?: string | null }) {
  const { order, grants, historical, subscription } = refundContext(data, orderId);
  const operation = order.refundOperation;
  if (!operation || operation.id !== operationId || operation.subscriptionId !== subscription.id || operation.completedAt
    || (historical && operation.stopRenewal) || grants.some(grant => !operation.grantIds.includes(grant.id))) {
    throw new BackofficeOrderProblem("refund_changed");
  }
  for (const grant of grants) grant.state = "revoked";
  if (!historical) {
    subscription.state = "expired";
    subscription.terminatedByRefundOrderId = order.id;
    subscription.cancelAtPeriodEnd = false;
  }
  order.status = "refunded";
  order.refundedAmountMinor = order.amountMinor;
  order.stripeRefundChargeId = operation.chargeId;
  order.stripePaymentIntentId ??= payment.intentId;
  order.stripeInvoiceId ??= payment.invoiceId;
  operation.completedAt = addOrderActivity(data, { orderId, operatorId, actorRole: "operator", action: "confirm_refund", result: "succeeded",
    reason: historical ? "historical" : "subscription_ended", providerReference: operation.chargeId, newStatus: "refunded",
    accessResult: grants.length ? "revoked" : undefined }).createdAt;
  order.refundConfirmedAt ??= operation.completedAt;
}

function refundOrderInData(data: ProductData, orderId: string, operatorId: string, providerReference: string | null, reason: string | null) {
    const order = data.orders.find((item) => item.id === orderId);
    if (!order) throw new Error("Order not found.");
    if (order.status === "refunded") return order;
    if (order.status !== "paid") throw new Error("Only a paid order can be refunded.");
    order.status = "refunded";
    const candidates = data.subscriptions.filter(item => item.userId === order.userId && item.planId === order.planId && item.source === "purchase"
      && (order.stripeSubscriptionId ? item.stripeSubscriptionId === order.stripeSubscriptionId
        : !item.stripeSubscriptionId && item.validFrom === order.servicePeriodStart && item.validTo === order.servicePeriodEnd));
    for (const subscription of candidates) {
      subscription.state = "expired";
      data.entitlements.filter(item => entitlementMatchesSubscription(item, subscription)).forEach(item => { item.state = "revoked"; });
    }
    data.notifications.unshift({ id: id("notification"), userId: order.userId, title: "Order refunded", body: "The demo order was refunded and course access was removed.", readAt: null, createdAt: now() });
    addOrderActivity(data, { orderId, operatorId, action: "refund", result: "succeeded", reason, providerReference });
    return order;
}

export async function refundOrder(orderId: string, operatorId: string, providerReference: string | null = null, reason: string | null = null) {
  return editData(data => refundOrderInData(data, orderId, operatorId, providerReference, reason));
}

export async function refundDemoOrder(orderId: string, operatorId = "operator", reason: string | null = null) {
  const data = await ensureProductData();
  const order = data.orders.find((item) => item.id === orderId);
  if (!order) throw new Error("Order not found.");
  if (order.paymentMode !== "demo") throw new Error("Live Stripe refunds must be completed through Stripe and then synchronised.");
  return refundOrder(orderId, operatorId, null, reason);
}

export async function applyStripeOrderState(input: { orderId: string; operatorId: string; stripeStatus: "paid" | "processing" | "failed" | "canceled"; checkoutSessionId?: string | null; paymentIntentId?: string | null; subscriptionId?: string | null; customerId?: string | null; reason?: string | null }) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === input.orderId);
    if (!order) throw new Error("Order not found.");
    if (order.status === "paid") {
      addOrderActivity(data, { orderId: order.id, operatorId: input.operatorId, action: "resynchronise", result: "succeeded", reason: "Order is already paid.", providerReference: order.stripeCheckoutSessionId || null });
      return order;
    }
    const plan = data.plans.find((item) => item.id === order.planId);
    if (!plan) throw new Error("Plan not found.");
    order.lastStripeStatus = input.stripeStatus;
    order.lastSyncedAt = now();
    order.failureReason = input.reason || null;
    order.exceptionCode = input.stripeStatus === "processing" ? "processing_too_long" : input.stripeStatus === "failed" || input.stripeStatus === "canceled" ? null : null;
    if (input.checkoutSessionId) order.stripeCheckoutSessionId = input.checkoutSessionId;
    if (input.paymentIntentId) order.stripePaymentIntentId = input.paymentIntentId;
    if (input.subscriptionId) order.stripeSubscriptionId = input.subscriptionId;
    if (input.stripeStatus === "paid") {
      if (order.kind === "trial_activation") {
        const validFrom = now();
        const trialEnd = new Date(validFrom);
        trialEnd.setUTCDate(trialEnd.getUTCDate() + TRIAL_DAYS);
        order.status = "paid";
        const subscription = subscriptionForPlan(order.userId, plan, "trial", validFrom, trialEnd.toISOString(), { stripeSubscriptionId: order.stripeSubscriptionId || input.subscriptionId || null, stripeCustomerId: input.customerId || null, graceEndsAt: null });
        const entitlement = entitlementForPlan(order.userId, plan, "trial", subscription.validTo, subscription.id);
        data.subscriptions.unshift(subscription);
        data.entitlements = data.entitlements.filter((item) => !(item.userId === order.userId && item.state === "active" && entitlementOverlapsPlan(data, item, plan)));
        data.entitlements.unshift(entitlement);
        data.notifications.unshift({ id: id("notification"), userId: order.userId, title: "Trial activated", body: `${plan.name} is available for ${TRIAL_DAYS} days.`, readAt: null, createdAt: now() });
        addOrderActivity(data, { orderId: order.id, operatorId: input.operatorId, action: "resynchronise", result: "succeeded", reason: null, providerReference: order.stripeCheckoutSessionId || null });
        return order;
      }
      const paid = order.kind === "upgrade"
        ? fulfilUpgrade(data, order.userId, order, plan)
        : grantPurchaseAccess(data, order.userId, plan, order.amountMinor, order.quoteId, order.stripeCheckoutSessionId || undefined, order.stripeSubscriptionId || undefined, input.customerId || undefined, order.stripePaymentIntentId || undefined);
      addOrderActivity(data, { orderId: order.id, operatorId: input.operatorId, action: "resynchronise", result: "succeeded", reason: null, providerReference: order.stripeCheckoutSessionId || null });
      return paid;
    }
    order.status = input.stripeStatus === "processing" ? "pending" : input.stripeStatus;
    addOrderActivity(data, { orderId: order.id, operatorId: input.operatorId, action: "resynchronise", result: input.stripeStatus === "processing" ? "processing" : "succeeded", reason: input.reason || null, providerReference: order.stripeCheckoutSessionId || null });
    return order;
  });
}

export async function recordStudyEvent(input: StudyProgressInput & { userId: string }, access: "paid" | "preview" = "paid") {
  const { userId, courseId } = input;
  const verified = await verifyStudyCourse(courseId, userId);
  type EventSource = { kind: "rows"; data: StudyEventRows } | { kind: "aggregate"; data: ProductData };
  function prepare(source: EventSource) {
    const { data } = source;
    if (!input.clientEventId.trim()) throw new Error("A client event id is required.");
    if (input.contentLanguage !== undefined && !["en-GB", "zh-CN"].includes(input.contentLanguage)) throw new Error("Invalid content language.");
    if (!["open", "video_progress", "text_progress", "complete"].includes(input.event)) throw new Error("Invalid study event.");
    const course = studyCourseById(data, courseId, verified);
    if (!course) throw new Error("Course is not available.");
    if (access === "paid") {
      const grant = source.kind === "rows" ? activeGrantForCourse(source.data, userId, course)
        : learningGrantForCourse(source.data, userId, course);
      if (!grant) throw new Error("Course access is required.");
    }
    const target = validateStudyTarget(course, input, access);
    if (!target) return { result: null };
    const history = source.kind === "rows"
      ? entitledStudyHistory(course, source.data.studyRecords[0], source.data.studyEvents,
        { hasAccessHistory: true, firstAccessAt: null })
      : studyHistoryFor(source.data, userId, course);
    const duplicate = source.kind === "rows" ? source.data.duplicateEvent
      : source.data.studyEvents.some(event => event.userId === userId && event.clientEventId === input.clientEventId);
    if (duplicate) return { result: history.record ?? null };
    const stored = data.studyRecords.find(item => item.userId === userId && item.courseId === courseId);
    const { event, record } = projectStudyEvent({
      input: target.input, previous: history.record, events: history.events,
      timestamp: now(), eventId: id("study_event"),
      recordId: history.record?.id ?? stored?.id ?? id("study"),
      lessonSeconds: target.duration, courseSeconds: courseStudyDurationSeconds(course),
      defaultContentLanguage: course.defaultContentLanguage,
    });
    return { event, result: record };
  }

  if (access === "preview") return prepare({ kind: "aggregate", data: await ensureProductData() }).result;

  // Admin aliases and hidden enrolment need more evidence than exact local rows.
  if (verified && !(verified === "local" && adminCatalogueEnabled())) {
    const saved = await writeStudyEventRows(userId, courseId, input, data => {
      const active = data.entitlements.filter(grant => grant.state === "active");
      const change = prepare({ kind: "rows", data });
      // Retain the aggregate's treatment of expired grants preceding the chosen grant.
      return active.some(grant => grant.state === "expired") ? undefined : change;
    });
    if (saved) return saved.result;
  }

  const change = await editData(data => {
    const change = prepare({ kind: "aggregate", data });
    if (change.event) {
      const index = data.studyRecords.findIndex(item => item.userId === userId && item.courseId === courseId);
      data.studyEvents.push(change.event);
      if (index >= 0) data.studyRecords[index] = change.result;
      else data.studyRecords.unshift(change.result);
    }
    return change;
  }, change => change.event !== undefined);
  return change.result;
}

export async function getConversation(userId: string, conversationId: string | undefined, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic") {
  // Lecture and Socratic share one history for the same lesson.
  const key = { userId, courseId, id: conversationId || undefined, lessonId: lessonId || null };
  const row = await readConversationRow(key);
  const existing = row === undefined ? findConversation(await ensureProductData(), key) : row;
  if (existing) return existing;
  return emptyTutorConversation(userId, courseId, lessonId, mode);
}

type ChatKey = Pick<ProductConversation, "id" | "userId" | "courseId" | "lessonId">;
function findConversation(data: ProductData, key: Omit<ChatKey, "id"> & { id?: string }) {
  return data.conversations.find(item => (!key.id || item.id === key.id)
    && item.userId === key.userId && item.courseId === key.courseId && item.lessonId === key.lessonId);
}

async function editExistingChat<T>(key: ChatKey, change: (current: ProductConversation) => T | null, guard?: CardGuard) {
  const result = await editConversationRow(key, change, guard);
  if (result !== undefined) return result;
  return editConversationList(data => {
    if (guard && !guard.allows(data, data)) return null;
    const current = key.id && findConversation(data, key);
    return current ? change(current) : null;
  });
}

export async function resolveTutorSend(userId: string, courseId: string, lessonId: string, mode: "lecture" | "socratic",
  conversationId?: string, eventId?: string): Promise<{ conversation: ProductConversation; initialConversationHash?: string } | null> {
  const key = { userId, courseId, lessonId };
  const row = await readConversationRow(key);
  // A legacy store may have more than one matching conversation.
  const data = row === undefined ? await ensureProductData() : undefined;
  const current = data ? findConversation(data, key) : row;
  const match = conversationId && current?.id !== conversationId
    ? data && findConversation(data, { ...key, id: conversationId })
    : current;
  if (match) return { conversation: match };
  if (!current) {
    // GET 不落库。仅把临时 ID 的摘要绑定到首轮操作，正式会话 ID 仍由服务端生成。
    return {
      conversation: emptyTutorConversation(userId, courseId, lessonId, mode),
      initialConversationHash: conversationId && eventId ? hashToken(conversationId) : undefined,
    };
  }
  // 旧 ID 只能重放原操作，不能追加到另一会话或 New Chat 预留的空会话。
  const last = current.messages.at(-1);
  if (conversationId && eventId && last?.role === "assistant" && last.operation?.id === eventId &&
      last.operation.initialConversationHash === hashToken(conversationId)) {
    return { conversation: current };
  }
  return null;
}

function emptyTutorConversation(userId: string, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic"): ProductConversation {
  return { id: id("conversation"), userId, courseId, lessonId: lessonId || null, mode, messages: [], updatedAt: now() };
}
export async function saveConversation(conversation: ProductConversation) {
  return editConversationList((data) => {
    const existingIndex = data.conversations.findIndex((item) => item.id === conversation.id && item.userId === conversation.userId);
    const next = { ...conversation, messages: conversation.messages.slice(-40), updatedAt: now() };
    if (existingIndex >= 0) data.conversations[existingIndex] = next;
    else data.conversations.unshift(next);
    return next;
  });
}

/** Prevent an older stream from restoring history removed by Undo or New chat. */
export async function saveTutorReplyIfUnchanged(conversation: ProductConversation, expectedHistory: ProductConversationMessage[], expectExisting: boolean, signal?: AbortSignal) {
  const messages = conversation.messages.slice(-40);
  const next = (current?: ProductConversation) => ({
    ...conversation, messages, coursewareStates: keepCoursewareStates(messages, current?.coursewareStates), updatedAt: now(),
  });
  function append(current: ProductConversation) {
    if (signal?.aborted || JSON.stringify(current.messages) !== JSON.stringify(expectedHistory)) return null;
    Object.assign(current, next(current));
    return true;
  }
  if (expectExisting) return (await editExistingChat(conversation, append)) === true;
  return editConversationList(data => {
    if (signal?.aborted) return false;
    const current = findConversation(data, conversation);
    if (current) return append(current) === true;
    if (data.conversations.some(item => item.id === conversation.id)
      || findConversation(data, { ...conversation, id: undefined })) return false;
    data.conversations.unshift(next());
    return true;
  });
}

function keepCoursewareStates(messages: ProductConversationMessage[], states?: Record<string, CoursewareState>) {
  if (!states) return undefined;
  const ids = new Set(messages.flatMap((message) => message.courseware ? [message.courseware.instanceId] : []));
  return Object.fromEntries(Object.entries(states).filter(([key]) => ids.has(key)));
}

type CardAuthorization = {
  token: string;
  verified: NonNullable<Awaited<ReturnType<typeof verifyStudyCourse>>>;
  reference: CoursewareReference;
  signal?: AbortSignal;
};

export async function saveCoursewareState(userId: string, courseId: string, lessonId: string,
  conversationId: string, instanceId: string, state: CoursewareState, auth?: CardAuthorization) {
  const guard: CardGuard | undefined = auth && {
    tokenHash: hashToken(auth.token),
    needsAggregate: auth.verified === "local" ? adminCatalogueEnabled() : Boolean(auth.verified.source.adminHidden),
    allows(session, study) {
      if (auth.signal?.aborted) return false;
      if (learnerFromSessionRows(session, auth.token)?.id !== userId) return false;
      const course = studyCourseById(study, courseId, auth.verified);
      if (!course?.sections.some(section => section.lessons.some(lesson => lesson.id === lessonId))) return false;
      // Saving a card must not expire grants in the aggregate fallback.
      const at = Date.now();
      if (course.adminHidden && (!("orders" in study) || !hasHiddenEnrollment(study, userId, course))) return false;
      return study.entitlements.some(grant => grant.userId === userId && grant.state === "active"
        && learningGrantCoversCourse(grant, course) && Date.parse(grant.validTo) > at);
    },
  };
  return (await editExistingChat({ id: conversationId, userId, courseId, lessonId }, conversation => {
    const card = conversation.messages.find(message => message.courseware?.instanceId === instanceId)?.courseware;
    if (!card || (auth && !isDeepStrictEqual(card.reference, auth.reference))) return null;
    conversation.coursewareStates = { ...conversation.coursewareStates, [instanceId]: state };
    return true;
  }, guard)) === true;
}

export async function trimLastTutorTurn(userId: string, conversationId: string, courseId: string, lessonId: string, lastUserAt: string) {
  return editExistingChat({ id: conversationId, userId, courseId, lessonId }, item => {
    const index = item.messages.findLastIndex((message) => message.role === "user");
    if (index < 0 || item.messages[index].createdAt !== lastUserAt) return null;
    const question = item.messages[index].content;
    item.messages = item.messages.slice(0, index);
    item.coursewareStates = keepCoursewareStates(item.messages, item.coursewareStates);
    item.updatedAt = now();
    return { question, history: item.messages };
  });
}

/** New chat：清除当前用户在该课程/课时下的对话记录（2026-10-27：不再按 mode 隔离，幂等）。 */
export async function deleteConversation(userId: string, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic") {
  return editConversationList((data) => removeTutorConversations(data, userId, courseId, lessonId));
}

function removeTutorConversations(data: ProductData, userId: string, courseId: string, lessonId: string | undefined) {
  const before = data.conversations.length;
  data.conversations = data.conversations.filter((item) => !(item.userId === userId && item.courseId === courseId && item.lessonId === (lessonId || null)));
  return before - data.conversations.length;
}

export async function resetTutorConversation(userId: string, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic") {
  return editConversationList((data) => {
    removeTutorConversations(data, userId, courseId, lessonId);
    // A reserved conversation also blocks a late reply from an empty, unsaved chat.
    const conversation = emptyTutorConversation(userId, courseId, lessonId, mode);
    data.conversations.unshift(conversation);
    return conversation.id;
  });
}

// The portal reminders strip (GET /api/study-groups?view=reminders): only
// currently valid T-10 reminders are pending prompts (BUG-0109). The
// cancellation notice ("Study Group cancelled" / "学习小组已取消") is a
// notification-center fact, not a reminder, so a cancelled Study Group
// contributes nothing here.
// Validity is decided by the caller's predicate over each row (the Study
// Group module's rule over its own Session, Group, membership and
// Plan-to-Attend state; it also resolves pre-linkage rows written before the
// sessionId field existed) — the read-side backstop for reminder rows the
// cancelling actions could not withdraw.
export type StudyGroupReminderKind = "reminder" | "rescheduled";

export async function listStudyGroupReminders(
  userId: string,
  isPendingReminder: (item: { body: string; createdAt: string; sessionId?: string; kind: StudyGroupReminderKind; planGeneration?: number }) => boolean | Promise<boolean>,
  locale?: Locale
) {
  const notices = await readReminderNotices(userId, [...STUDY_GROUP_REMINDER_TITLES, ...STUDY_GROUP_RESCHEDULE_TITLES])
    ?? (await readProductAggregate()).notifications;
  const reminders: Array<{ body: string; createdAt: string; sessionId?: string; kind?: "rescheduled" }> = [];
  const seenSessionIds = new Set<string>();
  const pendingReminderFor = async (sessionId: string) => {
    for (const row of notices) {
      if (row.userId !== userId || row.sessionId !== sessionId || !isStudyGroupReminderRow(row)) continue;
      if (await isPendingReminder({ body: row.body, createdAt: row.createdAt, sessionId, kind: "reminder", planGeneration: row.planGeneration })) return true;
    }
    return false;
  };
  for (const item of notices) {
    if (reminders.length >= 5) break;
    if (item.userId !== userId) continue;
    const kind: StudyGroupReminderKind | null = isStudyGroupReminderRow(item)
      ? "reminder"
      : isStudyGroupRescheduleRow(item) && item.sessionId ? "rescheduled" : null;
    if (!kind) continue;
    // One row per Session. A pending T-10 reminder replaces the moved Start
    // Time's notice whichever was written last: a move inside the reminder
    // window sends the reminder for the new time and then tells the planned
    // members, so the notice is often the newer row (N9-a / M10-a).
    if (item.sessionId && seenSessionIds.has(item.sessionId)) continue;
    if (kind === "rescheduled" && await pendingReminderFor(item.sessionId!)) continue;
    if (!await isPendingReminder({ body: item.body, createdAt: item.createdAt, sessionId: item.sessionId, kind, planGeneration: item.planGeneration })) continue;
    if (item.sessionId) seenSessionIds.add(item.sessionId);
    const body = (locale && item.copies?.[locale]?.body) || item.body;
    const row: { body: string; createdAt: string; sessionId?: string; kind?: "rescheduled" } = item.sessionId ? { body, createdAt: item.createdAt, sessionId: item.sessionId } : { body, createdAt: item.createdAt };
    if (kind === "rescheduled") row.kind = "rescheduled";
    reminders.push(row);
  }
  return reminders;
}

// The write-side counterpart (BUG-0109): cancelling a Study Group, cancelling
// a Live Session, cancelling attendance or leaving the group withdraws the
// pending reminder rows those actions invalidate, so storage matches the
// reminders view without waiting for the read-side filter. Only session-linked
// reminder rows are touched; other notifications are left untouched. A moved
// Start Time withdraws only the rows recorded before the move (`sentBefore`):
// a reminder already sent for the new time stays.
export async function withdrawStudyGroupReminders(input: ReminderWithdrawal) {
  const rules = reminderPolicy(input);
  if (!rules.sessionIds.length) return 0;
  if (input.userId && !input.move && !input.sentBefore) {
    const count = await withdrawReminderRows(input.userId, rules);
    if (count !== undefined) return count;
  }
  return editData((data, execute) => withdrawFromSnapshot(data, rules, execute));
}

export async function recordUserNotification(userId: string, title: string, body: string, sessionId?: string, copies?: ProductNotification["copies"]) {
  return editData((data) => recordLegacyNotificationInData(data, { userId, title, body, sessionId, copies }));
}

/** The language the user last chose (the header switch, Settings). Mail and the AI Tutor use it. */
export async function setUserLocale(userId: string, locale: Locale) {
  return (await updateUserProfile({ userId, locale })).locale;
}

export async function setNotificationRead(userId: string, notificationId: string, read: boolean) {
  return editData((data) => {
    const item = data.notifications.find((notification) => notification.id === notificationId && notification.userId === userId);
    if (!item) throw new Error("Notification not found.");
    item.readAt = read ? now() : null;
    return item;
  });
}

export async function markNotificationRead(userId: string, notificationId: string) {
  return setNotificationRead(userId, notificationId, true);
}

export async function saveCourseDraftForOperator(operatorId: string, courseId: string, input: import("@/contracts/course-authoring").CourseDraftInput) {
  return editData(async (data, read) => {
    const course = managedCourse(data, operatorId, courseId);
    const index = data.courses.indexOf(course);
    const updated = applyCourseDraft(course, input);
    validateCatalogueSelection(data, updated, course);
    const { assertCourseMediaReferences } = await import("./courseMedia");
    try {
      await assertCourseMediaReferences(updated, read);
    } catch { throw new AuthoringError("invalid"); }
    data.courses[index] = updated;
    authoringActivity(data, operatorId, "save-draft", courseId);
    return updated;
  });
}

export const saveCourseDraftForAuthor = saveCourseDraftForOperator;

function managedCourse(data: ProductData, actorId: string, courseId: string) {
  const actor = data.users.find(user => user.id === actorId);
  if (!canAuthorCourses(actor)) throw new AuthoringError("restricted");
  const course = data.courses.find(course => course.id === courseId);
  // Admin-projected courses are a read-only mirror; Portal must never edit them.
  if (!course || course.origin === "admin" || !canManageCourse(actor, course)) throw new AuthoringError("notFound");
  return course;
}

function authoringActivity(data: ProductData, actorId: string, action: string, courseId?: string, targetUserId?: string) {
  (data.authoringActivities ||= []).push({ id: id("authoring"), actorId, action, courseId, targetUserId, createdAt: now() });
}

function validateCatalogueSelection(data: ProductData, course: CourseMetadata, previous?: CourseMetadata) {
  const category = data.catalogue?.find(item => item.id === course.categoryId && item.parentId === null);
  const subject = data.catalogue?.find(item => item.id === course.subjectId && item.parentId === course.categoryId);
  if (course.categoryId && (!category || category.status !== "active" && course.categoryId !== previous?.categoryId)) throw new AuthoringError("invalid");
  if (course.subjectId && (!subject || subject.status !== "active" && course.subjectId !== previous?.subjectId)) throw new AuthoringError("invalid");
}

export async function listCoursesForAuthor(actorId: string, query: CourseListQuery = {}) {
  const data = await ensureProductData();
  const actor = data.users.find(user => user.id === actorId);
  if (!actor || !canAuthorCourses(actor)) throw new AuthoringError("restricted");
  // The embedded backoffice must not offer Admin-mirrored rows for editing.
  return { ...selectAuthorCourses(data.courses.filter(course => course.origin !== "admin"), actor, query), operator: canOperateBackoffice(actor) };
}

export async function getCourseForAuthor(actorId: string, courseId: string) {
  return managedCourse(await ensureProductData(), actorId, courseId);
}

export async function getCourseCatalogue(actorId: string) {
  const data = await ensureProductData();
  if (!canAuthorCourses(data.users.find(user => user.id === actorId))) throw new AuthoringError("restricted");
  return data.catalogue || [];
}

export async function saveCatalogueEntry(actorId: string, entryId: string | null, input: CatalogueInput) {
  return editData(data => {
    if (!canOperateBackoffice(data.users.find(user => user.id === actorId))) throw new AuthoringError("restricted");
    const catalogue = data.catalogue ||= [];
    const existing = entryId ? catalogue.find(entry => entry.id === entryId) : undefined;
    if (entryId && !existing) throw new AuthoringError("notFound");
    if (existing && input.expectedUpdatedAt !== existing.updatedAt) throw new AuthoringError("conflict");
    if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 100 || input.description !== undefined && (typeof input.description !== "string" || input.description.length > 1000)) throw new AuthoringError("invalid");
    const parentId = input.parentId === undefined ? existing?.parentId ?? null : input.parentId;
    if (existing && parentId !== existing.parentId) throw new AuthoringError("invalid");
    if (parentId && !catalogue.some(entry => entry.id === parentId && entry.parentId === null && entry.status === "active")) throw new AuthoringError("invalid");
    const status = input.status ?? existing?.status ?? "active";
    if (!["active", "archived"].includes(status)) throw new AuthoringError("invalid");
    if (catalogue.some(entry => entry.id !== entryId && entry.parentId === parentId && entry.status === "active" && entry.name.toLocaleLowerCase() === input.name.trim().toLocaleLowerCase())) throw new AuthoringError("conflict");
    if (existing && status === "archived" && (catalogue.some(entry => entry.parentId === existing.id && entry.status === "active") || data.courses.some(course => course.status !== "archived" && (course.categoryId === existing.id || course.subjectId === existing.id)))) throw new AuthoringError("inUse");
    const entry: CatalogueEntry = { id: existing?.id || id(parentId ? "subject" : "category"), name: input.name.trim(), description: input.description?.trim() ?? existing?.description ?? "", parentId, status, createdAt: existing?.createdAt || now(), updatedAt: new Date(Math.max(Date.now(), Date.parse(existing?.updatedAt || "1970-01-01") + 1)).toISOString() };
    if (existing) catalogue[catalogue.indexOf(existing)] = entry; else catalogue.push(entry);
    authoringActivity(data, actorId, `catalogue-${status}`);
    return entry;
  });
}

export async function assignCourseOwner(actorId: string, courseId: string, input: { email: string; expectedUpdatedAt: string }) {
  return editData(data => {
    if (!canOperateBackoffice(data.users.find(user => user.id === actorId))) throw new AuthoringError("restricted");
    const course = managedCourse(data, actorId, courseId);
    if (input.expectedUpdatedAt !== course.updatedAt) throw new AuthoringError("conflict");
    if (typeof input.email !== "string" || input.email.length > 254) throw new AuthoringError("invalid");
    const owner = data.users.find(user => user.email?.toLowerCase() === input.email.trim().toLowerCase() && user.status === "active" && Boolean(user.emailVerifiedAt));
    if (!owner) throw new AuthoringError("notFound");
    if (owner.role === "student") owner.role = "teacher";
    course.authorIds = [owner.id];
    course.updatedAt = new Date(Math.max(Date.now(), Date.parse(course.updatedAt) + 1)).toISOString();
    authoringActivity(data, actorId, "assign-owner", courseId, owner.id);
    return course;
  });
}

export async function createCourseForOperator(input: { title: string; description?: string; category?: ProductCourse["category"] } & CourseMetadata, actorId?: string) {
  return editData((data) => {
    if (actorId && !canAuthorCourses(data.users.find(user => user.id === actorId))) throw new AuthoringError("restricted");
    if (typeof input.title !== "string" || input.title.length > 255 || input.description !== undefined && (typeof input.description !== "string" || input.description.length > 5000)) throw new AuthoringError("invalid");
    const title = input.title.trim();
    if (!title) throw new AuthoringError("invalid");
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || id("course");
    if (data.courses.some((course) => course.slug === slug)) throw new AuthoringError("conflict");
    const category = input.category && ["Chinese Humanities", "European Humanities", "Science"].includes(input.category) ? input.category : "European Humanities";
    const course: ProductCourse = { ...validateCourseMetadata(input), id: id("course"), slug, title, description: input.description?.trim() || "", category, thumbnailPath: null, authorIds: actorId ? [actorId] : [], status: "draft", sections: [], createdAt: now(), updatedAt: now() };
    validateCatalogueSelection(data, course);
    data.courses.unshift(course);
    if (actorId) authoringActivity(data, actorId, "create", course.id);
    return course;
  });
}

export async function addLessonToCourse(input: { courseId: string; title: string; body: string; summary?: string; durationMinutes: number; videoDurationSeconds?: number | null; isPublic?: boolean }, actorId?: string) {
  return editData((data) => {
    const course = actorId ? managedCourse(data, actorId, input.courseId) : data.courses.find((item) => item.id === input.courseId);
    if (!course) throw new Error("Course not found.");
    if (course.origin === "admin") throw new AuthoringError("notFound");
    if (course.status !== "draft") throw new AuthoringError(course.status === "archived" ? "archived" : "published");
    const title = input.title.trim();
    const body = input.body.trim();
    if (input.summary !== undefined && (typeof input.summary !== "string" || input.summary.length > 500)) throw new AuthoringError("invalid");
    const summary = input.summary?.trim() || "";
    const durationMinutes = Math.round(input.durationMinutes);
    if (!title) throw new Error("Lesson title is required.");
    if (!body) throw new Error("Lesson content is required.");
    if (!Number.isFinite(durationMinutes) || durationMinutes < 1 || durationMinutes > 600) throw new Error("Lesson duration must be between 1 and 600 minutes.");
    if (input.videoDurationSeconds != null && (!Number.isInteger(input.videoDurationSeconds) || input.videoDurationSeconds < 0 || input.videoDurationSeconds > 36000)) throw new Error("Video duration must be a whole number between 0 and 36000 seconds.");
    if (course.sections.some((section) => section.lessons.some((lesson) => lesson.title.toLowerCase() === title.toLowerCase()))) throw new Error("A lesson with this title already exists.");
    const section = course.sections[0] || { id: id("section"), title: "Course content", lessons: [] };
    if (!course.sections.length) course.sections.push(section);
    if (input.isPublic && course.sections.some((item) => item.lessons.length > 0)) throw new Error("Only the first lesson can be public.");
    const lesson: ProductLesson = { id: id("lesson"), title, body, summary, durationMinutes, videoDurationSeconds: input.videoDurationSeconds ?? null, isPublic: Boolean(input.isPublic) };
    section.lessons.push(lesson);
    course.updatedAt = now();
    return lesson;
  });
}

export async function setCourseStatus(courseId: string, status: ProductCourse["status"], actorId?: string, expectedUpdatedAt?: string) {
  return editData(async (data, read) => {
    const course = actorId ? managedCourse(data, actorId, courseId) : data.courses.find((item) => item.id === courseId);
    if (!course) throw new Error("Course not found.");
    if (course.origin === "admin") throw new AuthoringError("notFound");
    if (!["draft", "published", "archived"].includes(status)) throw new AuthoringError("invalid");
    if (actorId && expectedUpdatedAt !== course.updatedAt) throw new AuthoringError("conflict");
    if (course.status === "archived" && status === "published") throw new AuthoringError("archived");
    if (status === "published" && !course.sections.some((section) => section.lessons.length > 0)) throw new AuthoringError("invalid");
    if (status === "published" && course.sections.some(section => section.lessons.some(lesson => !lesson.body.trim() && !lesson.contents?.length))) throw new AuthoringError("invalid");
    if (status === "published") {
      validateCatalogueSelection(data, course);
      const { assertCourseMediaReferences } = await import("./courseMedia");
      try { await assertCourseMediaReferences(course, read); } catch { throw new AuthoringError("invalid"); }
    }
    course.status = status;
    course.archivedAt = status === "archived" ? now() : null;
    course.updatedAt = new Date(Math.max(Date.now(), Date.parse(course.updatedAt) + 1)).toISOString();
    if (actorId) authoringActivity(data, actorId, status, course.id);
    return course;
  });
}

function reconcileStripeInvoiceInData(data: ProductData, event: VerifiedStripeEvent, subscription: ProductSubscription, sendNotifications = true) {
  if (!event.invoiceId) throw new Error("Subscription cannot be reconciled yet.");
  const invoiceOrder = stripeInvoiceOrder(data, subscription, event.invoiceId);
  if (event.status === "paid" && (!invoiceOrder || invoiceOrder.status === "failed")) {
    if (data.orders.some(item => item.stripeSubscriptionId === subscription.stripeSubscriptionId && item.refundOperation && !item.refundOperation.completedAt)) throw new Error("Refund in progress.");
  }
  const price = subscriptionPriceSnapshot(data, subscription);
  const freeTrial = subscription.source === "trial" && event.billingReason === "subscription_create" && event.amountMinor === 0;
  if (event.status === "paid" && event.billingReason === "subscription_cycle" && price?.billingPeriod
    && (event.amountMinor !== price.amountMinor || event.currency !== price.currency)) throw new Error("Invoice amount mismatch.");
  if (price?.billingPeriod && !freeTrial && (!invoiceOrder || invoiceOrder.status === "failed")) {
    if (!event.customerId || event.customerId !== subscription.stripeCustomerId) throw new Error("Invoice customer mismatch.");
    if (!event.invoicePrice || event.invoicePrice.id !== price.stripePriceId || !sameBillingPeriod(event.invoicePrice.billingPeriod, price.billingPeriod)
      || invoiceOrder?.price && !matchingPriceSnapshots(invoiceOrder.price, price)) throw new Error("Invoice price mismatch.");
    if (!event.periodStart || !event.periodEnd || !(Date.parse(event.periodStart) < Date.parse(event.periodEnd))) throw new Error("Invoice period unavailable.");
    if (invoiceOrder?.servicePeriodStart && (invoiceOrder.servicePeriodStart !== event.periodStart || invoiceOrder.servicePeriodEnd !== event.periodEnd)) {
      throw new Error("Invoice period mismatch.");
    }
  }
  if (event.type === "invoice.payment_failed" && event.status === "open" && event.billingReason === "subscription_cycle") {
    recordFailedStripeRenewal(data, subscription, { invoiceId: event.invoiceId, amountDueMinor: event.amountDueMinor,
      currency: event.currency, paymentIntentId: event.paymentIntentId,
      period: price?.billingPeriod ? { price, servicePeriodStart: event.periodStart, servicePeriodEnd: event.periodEnd } : undefined });
  }
  if (event.status === "paid" && (!invoiceOrder || invoiceOrder.status === "failed")) {
    // The free initial trial invoice is not the first paid renewal.
    if (!freeTrial) {
      if (!event.periodStart || !event.periodEnd) throw new Error("Invoice period is missing.");
      const plan = data.plans.find(item => item.id === subscription.planId);
      if (!plan) throw new Error("Plan not found.");
      const wasTrial = subscription.source === "trial";
      if (wasTrial) {
        data.entitlements.filter(item => entitlementMatchesSubscription(item, subscription)).forEach(item => { item.state = "expired"; });
        subscription.source = "purchase";
      }
      const initial = event.billingReason === "subscription_create" ? data.orders.find(item => item.stripeSubscriptionId === event.subscriptionId && item.kind === "purchase" && !item.stripeInvoiceId) : undefined;
      const paid: ProductOrder = invoiceOrder || initial || { ...(wasTrial ? {} : inheritedStripeEnvironment(subscription)), id: id("order"), userId: subscription.userId, planId: subscription.planId, quoteId: "invoice_" + event.invoiceId, amountMinor: event.amountMinor!, currency: "usd", status: "paid", paymentMode: "stripe", kind: "purchase", stripeSubscriptionId: event.subscriptionId, createdAt: now() };
      // A one-day invoice can end before three-day grace. Only the debt for that grace window can shorten it.
      const settlingGrace = paid.status === "failed" && paid.price?.billingPeriod && event.billingReason === "subscription_cycle"
        && subscription.state === "grace" && subscription.stripeGraceInvoiceId === event.invoiceId
        && paid.servicePeriodStart === event.periodStart && paid.servicePeriodEnd === event.periodEnd
        && event.subscriptionStatus === "active" && Date.parse(event.periodEnd) > Date.now();
      if (!initial && price?.billingPeriod) paid.price ??= price;
      if (paid.status === "failed") {
        settledOrder(paid);
        paid.status = "paid";
        paid.stripePaymentIntentId = null;
        paid.lastStripeStatus = "paid";
        paid.lastSyncedAt = now();
      }
      paid.stripeInvoiceId = event.invoiceId;
      paid.stripePaymentIntentId = event.paymentIntentId || paid.stripePaymentIntentId;
      paid.amountMinor = event.amountMinor!;
      paid.paidAt = event.paidAt ?? paid.paidAt;
      paid.servicePeriodStart = event.periodStart;
      paid.servicePeriodEnd = event.periodEnd;
      if (!initial && !invoiceOrder) data.orders.unshift(paid);
      // Historical refunds leave later periods intact. A terminated subscription must never reopen.
      const refundedPeriod = subscription.terminatedByRefundOrderId || stripePeriodWasRefunded(data, event.subscriptionId, event.periodStart, event.periodEnd);
      const duplicatePeriod = event.billingReason === "subscription_cycle" && data.orders.some(item =>
        item.stripeSubscriptionId === subscription.stripeSubscriptionId && item.status === "paid" && item.stripeInvoiceId !== event.invoiceId
        && item.servicePeriodStart === event.periodStart && item.servicePeriodEnd === event.periodEnd);
      const overlaps = event.billingReason !== "subscription_cycle" ? [] : data.orders.filter(item => {
        if (item.userId !== paid.userId || item.status !== "paid" || item.paymentMode !== "stripe" ||
          !item.stripeSubscriptionId || item.stripeSubscriptionId === event.subscriptionId || item.kind === "trial_activation"
          || !(Date.parse(item.servicePeriodStart || "") < Date.parse(event.periodEnd!)
            && Date.parse(item.servicePeriodEnd || "") > Date.parse(event.periodStart!))) return false;
        const other = item.planSnapshot || data.plans.find(product => product.id === item.planId);
        if (!other || plan.device !== other.device) return false;
        if (item.sourceSubscriptionId === subscription.id && Date.parse(event.periodStart!) < Date.parse(item.servicePeriodStart!)) return false;
        if (data.subscriptions.some(s => s.stripeSubscriptionId === item.stripeSubscriptionId && s.supersededBy === subscription.id)) return false;
        return plan.scope === "everything" || other.scope === "everything" || plan.id === other.id
          || (plan.scope === other.scope && Boolean(plan.scopeId) && plan.scopeId === other.scopeId);
      });
      if (duplicatePeriod || overlaps.length) {
        paid.exceptionCode = "status_mismatch";
        paid.reconciliation = { state: "review", checkedAt: now(), paymentConfirmed: true, retryCount: 0, errorCode: "duplicate_payment",
          relatedOrderIds: overlaps.map(item => item.id) };
      }
      const accessApplied = !overlaps.length && (!duplicatePeriod || settlingGrace) && !refundedPeriod && paid.status !== "refunded" && !subscription.supersededBy
        && (settlingGrace || new Date(event.periodEnd) >= new Date(subscription.validTo))
        && !["canceled", "unpaid", "incomplete_expired", "paused"].includes(event.subscriptionStatus || "")
        && !data.entitlements.some(item => item.subscriptionId === subscription.id && item.state === "revoked");
      if (accessApplied) {
        subscription.validFrom = event.periodStart;
        subscription.validTo = event.periodEnd;
        subscription.state = subscription.cancelAtPeriodEnd ? "cancel_at_period_end" : "active";
        subscription.graceEndsAt = null;
        delete subscription.stripeGraceInvoiceId;
        let entitlement = data.entitlements.find(item => entitlementMatchesSubscription(item, subscription));
        if (!entitlement) { entitlement = entitlementForPlan(subscription.userId, plan, "purchase", event.periodEnd, subscription.id); data.entitlements.push(entitlement); }
        entitlement.state = "active";
        entitlement.validTo = event.periodEnd;
        entitlement.sourceOrderId = paid.id;
      }
      if (subscription.terminatedByRefundOrderId) paid.exceptionCode = "status_mismatch";
      // Only the period actually granted can create a success notification, including deferred mail.
      const announceSuccess = sendNotifications && accessApplied && Date.parse(event.periodEnd) > Date.now();
      if (announceSuccess && wasTrial) {
        notifySafely(data, {
          userId: subscription.userId,
          templateId: "SUB_SUCCESS",
          eventKey: `${paid.id}:SUB_SUCCESS`,
          params: { plan_name: planDisplayName(plan), scope_name: planScopeName(plan, data), valid_to: event.periodEnd!, ai_points: plan.aiPoints },
        });
      } else if (announceSuccess && event.billingReason !== "subscription_create") {
        notifySafely(data, {
          userId: subscription.userId,
          templateId: "SUB_RENEWAL_SUCCESS",
          eventKey: `${subscription.id}:${event.periodStart || event.periodEnd}:SUB_RENEWAL_SUCCESS`,
          params: { plan_name: planDisplayName(plan), new_valid_to: event.periodEnd!, renewal_amount: event.amountMinor!, ai_points: plan.aiPoints },
        });
      }
    }
  } else if (!subscription.supersededBy && !subscription.terminatedByRefundOrderId && event.status === "open" && invoiceOrder?.status !== "paid" && invoiceOrder?.status !== "refunded"
    && subscription.state !== "grace" && event.periodEnd && new Date(event.periodEnd) > new Date(subscription.validTo)) {
    // Stable grace boundary; retries must never extend access again.
    const end = new Date(new Date(event.periodStart || subscription.validTo).getTime() + TRIAL_DAYS * 86400000).toISOString();
    subscription.state = "grace";
    subscription.graceEndsAt = end;
    if (price?.billingPeriod) subscription.stripeGraceInvoiceId = event.invoiceId;
    subscription.validTo = end;
    data.entitlements.filter(item => entitlementMatchesSubscription(item, subscription)).forEach(item => { item.validTo = end; });
    if (sendNotifications && subscription.source === "purchase") {
      const plan = data.plans.find(item => item.id === subscription.planId);
      notifySafely(data, {
        userId: subscription.userId,
        templateId: "SUB_RENEWAL_FAILED",
        eventKey: `${subscription.id}:${event.periodStart || event.periodEnd || subscription.validFrom}:SUB_RENEWAL_FAILED`,
        params: renewalFailedNotificationParams(data, subscription, plan, end, event.amountDueMinor ?? event.amountMinor),
      });
    }
  }
}

export function simulateLocalRenewalInData(data: ProductData, subscription: ProductSubscription, input: {
  paid: boolean; amountMinor: number; periodStart: string; periodEnd: string; paidAt: string;
}) {
  if (process.env.APP_ENV !== "DEV" || process.env.STORAGE_BACKEND !== "local" || process.env.STRIPE_SANDBOX !== "1"
    || !isLocalRenewalSubscription(subscription.id) || !data.subscriptions.includes(subscription)
    || subscription.stripeSubscriptionId || subscription.stripeCustomerId) {
    throw new Error("Renewal simulation requires an isolated local Sandbox subscription.");
  }
  const key = subscription.id;
  const plan = data.plans.find(item => item.id === subscription.planId);
  if (!plan) throw new Error("Plan not found.");
  const previous = data.orders.find(order => order.sourceSubscriptionId === key);
  // The shared reducer matches by invoice and subscription. These synthetic references never leave the transaction.
  subscription.stripeSubscriptionId = key;
  if (previous) {
    previous.stripeSubscriptionId = key;
    previous.stripeInvoiceId = key;
  }
  reconcileStripeInvoiceInData(data, {
    id: key, type: input.paid ? "invoice.paid" : "invoice.payment_failed", action: "invoice",
    subscriptionId: key, invoiceId: key, currency: plan.currency, billingReason: "subscription_cycle",
    status: input.paid ? "paid" : "open", amountMinor: input.paid ? input.amountMinor : 0,
    amountDueMinor: input.amountMinor, paidAt: input.paid ? input.paidAt : undefined,
    periodStart: input.periodStart, periodEnd: input.periodEnd,
  }, subscription, false);
  const order = data.orders.find(item => item.stripeInvoiceId === key);
  if (!order) throw new Error("The simulator did not produce a renewal order.");
  subscription.stripeSubscriptionId = null;
  order.sourceSubscriptionId = key;
  order.stripeSubscriptionId = null;
  order.stripeInvoiceId = null;
  order.servicePeriodStart = input.periodStart;
  order.servicePeriodEnd = input.periodEnd;
  order.planSnapshot = { ...plan, name: `Local simulation · ${plan.name}` };
  return order;
}

function settledOrder(order: ProductOrder) {
  delete order.closureIntent;
  delete order.paymentReview;
  delete order.reconciliation;
}

// All state changes and the event marker are saved together. An exception saves neither.
export async function applyVerifiedStripeEvent(event: VerifiedStripeEvent) {
  return editData(data => {
    if (data.stripeEvents.some(item => item.id === event.id)) return { duplicate: true };
    const order = event.orderId ? data.orders.find(item => item.id === event.orderId && item.paymentMode === "stripe") : undefined;
    if (order && (event.action === "credit_upgrade" || event.action === "checkout" || event.action === "upgrade_invoice" && event.status === "paid")) {
      if (order.status === "canceled" || order.status === "failed" || order.refundOperation) throw new Error("Closed checkout payment requires review.");
      if (order.status === "pending") settledOrder(order);
    }
    let subscription = data.subscriptions.find(item => item.stripeSubscriptionId === event.subscriptionId && item.state !== "expired")
      || data.subscriptions.find(item => item.stripeSubscriptionId === event.subscriptionId);
    if (event.action === "refund") {
      if (!order || !event.chargeId || !event.paymentIntentId || order.stripePaymentIntentId !== event.paymentIntentId
        || event.currency !== order.currency || event.amountMinor !== order.amountMinor
        || !Number.isSafeInteger(event.refundedAmountMinor) || event.refundedAmountMinor! < 0 || event.refundedAmountMinor! > order.amountMinor
        || order.stripeRefundChargeId && order.stripeRefundChargeId !== event.chargeId) throw new Error("Refund identity mismatch.");
      order.stripeRefundChargeId = event.chargeId;
      order.refundedAmountMinor = Math.max(order.refundedAmountMinor || 0, event.refundedAmountMinor!);
      if (order.refundedAmountMinor === order.amountMinor && order.amountMinor > 0) refundOrderInData(data, order.id, "stripe", event.chargeId, "provider_refund");
      data.stripeEvents.push({ id: event.id, type: event.type, processedAt: now() });
      return { duplicate: false };
    } else if (event.action === "credit_upgrade") {
      const credit = order?.upgradeCredit;
      const source = data.subscriptions.find(item => item.id === order?.sourceSubscriptionId && item.userId === order?.userId);
      if (!order || !credit || !source || source.stripeSubscriptionId !== credit.sourceStripeSubscriptionId
        || event.customerId !== credit.customerId || !event.subscriptionId || event.subscriptionId === credit.sourceStripeSubscriptionId
        || !event.invoiceId || !event.sessionId || !event.periodStart || !event.periodEnd || event.subscriptionStatus !== "active"
        || event.currency !== "usd" || event.amountMinor !== credit.amountDueMinor + (event.taxAmountMinor || 0)
        || order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== event.sessionId
        || order.stripeInvoiceId && order.stripeInvoiceId !== event.invoiceId
        || data.orders.some(item => item.id !== order.id && (item.stripeInvoiceId === event.invoiceId
          || item.sourceSubscriptionId === source.id && item.upgradeCredit && item.status === "paid"))) throw new Error("Upgrade identity mismatch.");
      if (order.status === "refunded") throw new Error("Refunded order cannot be fulfilled.");
      if (order.status !== "paid") {
        const plan = order.planSnapshot || data.plans.find(item => item.id === order.planId);
        if (!plan || plan.scope !== "everything") throw new Error("Upgrade plan mismatch.");
        const target = subscriptionForPlan(order.userId, plan, "purchase", event.periodStart, event.periodEnd,
          { ...inheritedStripeEnvironment(order, source), stripeSubscriptionId: event.subscriptionId, stripeCustomerId: event.customerId });
        source.state = "expired";
        source.supersededBy = target.id;
        source.cancelAtPeriodEnd = true;
        data.entitlements.filter(item => entitlementMatchesSubscription(item, source)).forEach(item => { item.state = "revoked"; });
        data.subscriptions.unshift(target);
        data.entitlements.push(entitlementForPlan(order.userId, plan, "purchase", event.periodEnd, target.id, order.id));
        Object.assign(order, { status: "paid", stripeCheckoutSessionId: event.sessionId, stripeSubscriptionId: event.subscriptionId,
          stripeInvoiceId: event.invoiceId, stripePaymentIntentId: event.paymentIntentId || null, amountMinor: event.amountMinor, paidAt: event.paidAt,
          listAmountMinor: credit.listAmountMinor, taxAmountMinor: event.taxAmountMinor || 0,
          servicePeriodStart: event.periodStart, servicePeriodEnd: event.periodEnd, lastStripeStatus: "paid", lastSyncedAt: now(),
          upgradeCancellation: { state: "pending", attempts: 0, nextAttemptAt: now() } });
        const sourcePlan = data.plans.find(item => item.id === source.planId);
        notifySafely(data, {
          userId: order.userId,
          templateId: "SUB_UPGRADE_SUCCESS",
          eventKey: `${order.id}:SUB_UPGRADE_SUCCESS`,
          params: {
            old_scope_name: sourcePlan ? planScopeName(sourcePlan, data) : "Previous plan",
            new_scope_name: planScopeName(plan, data),
            amount_paid: event.amountMinor,
            renewal_amount: plan.amountMinor,
            new_valid_to: event.periodEnd,
            ai_points: plan.aiPoints,
          },
        });
      }
      data.stripeEvents.push({ id: event.id, type: event.type, processedAt: now() });
      return { duplicate: false };
    } else if (event.action === "upgrade_invoice") {
      const snapshot = order?.upgradeProration;
      if (!order || !snapshot || !event.invoiceId || event.subscriptionId !== snapshot.subscriptionId || event.customerId !== snapshot.customerId
        || event.amountMinor !== order.amountMinor || event.currency !== order.currency || event.periodStart !== new Date(snapshot.periodStart * 1000).toISOString()
        || event.periodEnd !== new Date(snapshot.periodEnd * 1000).toISOString() || order.stripeInvoiceId && order.stripeInvoiceId !== event.invoiceId
        || data.orders.some(item => item.id !== order.id && item.stripeInvoiceId === event.invoiceId)) throw new Error("Upgrade invoice mismatch.");
      if (order.status === "refunded") throw new Error("Refunded order cannot be fulfilled.");
      order.stripeInvoiceId = event.invoiceId;
      if (event.status === "paid" && order.status !== "paid") {
        const plan = order.planSnapshot || data.plans.find(item => item.id === order.planId);
        if (!plan || event.subscriptionStatus !== "active") throw new Error("Upgrade subscription is not active yet.");
        order.stripePaymentIntentId = event.paymentIntentId || order.stripePaymentIntentId;
        order.paidAt = event.paidAt;
        fulfilUpgrade(data, order.userId, order, plan);
        order.servicePeriodStart = new Date(snapshot.prorationDate * 1000).toISOString();
        subscription = data.subscriptions.find(item => item.stripeSubscriptionId === snapshot.subscriptionId && item.state !== "expired");
      } else if (order.status === "pending" && ["void", "uncollectible"].includes(event.status || "")) order.status = event.status === "void" ? "canceled" : "failed";
      order.lastStripeStatus = event.status || null; order.lastSyncedAt = now();
    } else if (event.action === "checkout") {
      if (!order || !event.subscriptionId || !event.periodStart || !event.periodEnd) throw new Error("Payment cannot be reconciled yet.");
      if (order.status !== "paid") {
        if (order.status === "refunded") throw new Error("Refunded order cannot be fulfilled.");
        const plan = order.planSnapshot || data.plans.find(item => item.id === order.planId);
        if (!plan) throw new Error("Plan not found.");
        if (order.kind === "upgrade") {
          order.stripeSubscriptionId = event.subscriptionId;
          fulfilUpgrade(data, order.userId, order, plan);
          subscription = data.subscriptions.find(item => item.stripeSubscriptionId === event.subscriptionId && item.state !== "expired");
        } else {
          if (alreadySubscribedToPlan(data, order.userId, plan) || (plan.scope === "everything" && plan.device === "pc"
            && subscriptionCoverage(data.subscriptions, data.plans, order.userId).categoryIds.length)) throw new Error("Duplicate checkout payment.");
          order.status = "paid";
          subscription = subscriptionForPlan(order.userId, plan, event.trial ? "trial" : "purchase", event.periodStart, event.periodEnd, { ...(event.trial ? {} : inheritedStripeEnvironment(order)), stripeSubscriptionId: event.subscriptionId, stripeCustomerId: event.customerId });
          data.subscriptions.unshift(subscription);
          data.entitlements.push(entitlementForPlan(order.userId, plan, subscription.source, event.periodEnd, subscription.id, event.trial ? undefined : order.id));
          if (event.trial) {
            data.notifications.unshift({ id: id("notification"), userId: order.userId, title: "Trial activated", body: "Your course access is now available in My Learning.", readAt: null, createdAt: now() });
          } else {
            notifySafely(data, {
              userId: order.userId,
              templateId: "SUB_SUCCESS",
              eventKey: `${order.id}:SUB_SUCCESS`,
              params: { plan_name: planDisplayName(plan), scope_name: planScopeName(plan, data), valid_to: event.periodEnd, ai_points: plan.aiPoints },
            });
          }
        }
        order.stripeCheckoutSessionId = event.sessionId;
        order.stripeSubscriptionId = event.subscriptionId;
        order.stripePaymentIntentId = event.paymentIntentId || null;
        order.paidAt = event.trial ? undefined : event.paidAt;
        order.servicePeriodStart = event.periodStart;
        order.servicePeriodEnd = event.periodEnd;
        order.lastStripeStatus = "paid";
        order.lastSyncedAt = now();
      }
    } else if (event.action === "checkout_attempt") {
      if (!order || !event.sessionId || !event.checkoutAttempt || order.stripeCheckoutSessionId !== event.sessionId) {
        throw new Error("Checkout attempt does not match the order.");
      }
      if (order.status === "pending") {
        if (order.checkoutPaymentAttempt?.eventId !== event.previousCheckoutAttemptId) {
          throw new Error("Checkout attempt changed during verification.");
        }
        order.checkoutPaymentAttempt = { ...event.checkoutAttempt, eventId: event.id };
      }
    } else if (event.action === "processing_checkout") {
      if (order?.status === "pending" && !order.checkoutPaymentAttempt) {
        order.lastStripeStatus = "processing";
        order.lastSyncedAt = event.attemptedAt || order.lastSyncedAt || now();
      }
      // A synthetic read can be followed by a paid reconciliation using the same key.
      if (event.id.startsWith("evt_")) data.stripeEvents.push({ id: event.id, type: event.type, processedAt: now() });
      return { pending: true };
    } else if (event.action === "failed_checkout") {
      if (order?.status === "pending") {
        if (event.sessionId && order.stripeCheckoutSessionId && event.sessionId !== order.stripeCheckoutSessionId) {
          throw new Error("Checkout failure does not match the order.");
        }
        if (event.sessionId && order.checkoutPaymentAttempt?.eventId !== event.previousCheckoutAttemptId && event.status !== "expired") {
          throw new Error("Checkout attempt changed during verification.");
        }
        order.status = event.status === "expired" ? "canceled" : "failed";
        order.closedAt = event.attemptedAt || now();
        order.closureReason = event.status === "expired" ? order.closureIntent?.reason || "checkout_expired" : "payment_failed";
        order.lastStripeStatus = event.status;
        order.lastSyncedAt = event.attemptedAt || now();
        if (event.status === "failed") {
          order.checkoutPaymentAttempt = { eventId: event.id, state: "failed", attemptedAt: order.lastSyncedAt,
            paymentIntentId: event.paymentIntentId, failureReason: "payment_failed", canRetry: false };
        }
      }
    } else if (event.action === "invoice") {
      if (!subscription) throw new Error("Subscription cannot be reconciled yet.");
      reconcileStripeInvoiceInData(data, event, subscription);
    }
    if ((event.action === "subscription" || event.subscriptionStatus) && subscription && !subscription.supersededBy && !subscription.terminatedByRefundOrderId) {
      const remoteStatus = event.subscriptionStatus || event.status;
      subscription.cancelAtPeriodEnd = Boolean(event.cancelAtPeriodEnd);
      if (["canceled", "unpaid", "incomplete_expired", "paused"].includes(remoteStatus || "")) {
        const expiredDate = subscription.validTo;
        subscription.state = "expired";
        data.entitlements.filter(item => entitlementMatchesSubscription(item, subscription!)).forEach(item => { item.state = "expired"; });
        if (subscription.source === "purchase") {
          const plan = data.plans.find(item => item.id === subscription!.planId);
          notifySafely(data, {
            userId: subscription.userId,
            templateId: "SUB_EXPIRED",
            eventKey: `${subscription.id}:SUB_EXPIRED:${expiredDate}`,
            params: { plan_name: plan ? planDisplayName(plan) : "subscription", expired_date: expiredDate },
          });
        }
      } else if (["active", "trialing"].includes(remoteStatus || "") && subscription.state !== "trial_canceled" && subscription.state !== "grace") {
        // An update alone never grants or extends paid access.
        subscription.state = event.cancelAtPeriodEnd ? "cancel_at_period_end" : subscription.state === "expired" ? "expired" : "active";
      }
    }
    data.stripeEvents.push({ id: event.id, type: event.type, processedAt: now() });
    return { duplicate: false };
  }, undefined, event.action === "checkout"
    ? event.type === "order.checkout.retrieved" ? "checkoutCheck" : "checkoutEvent"
    : event.action === "invoice" ? "invoice" : "otherEvent");
}

// Called only after the provider's invoice, charge, subscription and price have been checked.
// A second read under the product lock protects against intervening refunds and upgrades.
export async function repairPaidPeriod(orderId: string, proof: VerifiedStripeEvent) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.paymentMode === "stripe");
    const { subscriptionId, customerId, periodStart, periodEnd, invoiceId } = proof;
    if (order?.historicalResolution || order?.reconciliation?.errorCode === "duplicate_payment") throw new Error("Duplicate payment requires review.");
    if (!order || order.status !== "paid" || !subscriptionId || !invoiceId || !customerId || !periodStart || !periodEnd
      || (order.stripeSubscriptionId ? order.stripeSubscriptionId !== subscriptionId
        : proof.billingReason !== "subscription_create" || proof.orderId !== order.id)
      || order.stripeInvoiceId && order.stripeInvoiceId !== invoiceId
      || order.servicePeriodStart && order.servicePeriodStart !== periodStart || order.servicePeriodEnd && order.servicePeriodEnd !== periodEnd
      || order.amountMinor !== proof.amountMinor || order.currency !== proof.currency || !proof.paymentIntentId
      || order.stripePaymentIntentId && order.stripePaymentIntentId !== proof.paymentIntentId
      || !order.price || order.price.stripePriceId !== proof.invoicePrice?.id
      || data.orders.some(item => item.id !== order.id && (item.stripeInvoiceId === invoiceId || item.stripePaymentIntentId === proof.paymentIntentId))
      || data.orders.some(item => item.stripeSubscriptionId === subscriptionId && item.refundOperation && !item.refundOperation.completedAt)
      || stripePeriodWasRefunded(data, subscriptionId, periodStart, periodEnd)) throw new Error("Payment recovery binding mismatch.");
    const plan = order.planSnapshot || data.plans.find(item => item.id === order.planId);
    const bindings = data.subscriptions.filter(item => item.stripeSubscriptionId === subscriptionId);
    let local = bindings[0];
    if (!plan || bindings.length > 1 || local && (local.userId !== order.userId || local.stripeCustomerId !== customerId
      || local.planId !== order.planId || local.source !== "purchase")) throw new Error("Subscription identity mismatch.");
    order.stripeSubscriptionId = subscriptionId;
    order.stripeInvoiceId = invoiceId;
    order.stripePaymentIntentId = proof.paymentIntentId;
    order.paidAt ??= proof.paidAt;
    order.servicePeriodStart = periodStart;
    order.servicePeriodEnd = periodEnd;
    if (Date.parse(periodEnd) <= Date.now() || local?.terminatedByRefundOrderId || local?.supersededBy
      || local && Date.parse(local.validTo) > Date.parse(periodEnd)) return;
    if (proof.subscriptionStatus !== "active" || Date.parse(periodStart) > Date.now()
      || local && !["active", "cancel_at_period_end"].includes(local.state)
      || data.orders.some(item => item.stripeSubscriptionId === subscriptionId && item.id !== order.id
        && item.status === "paid" && Date.parse(item.servicePeriodEnd || "") >= Date.parse(periodEnd))) throw new Error("Access cannot be restored.");
    const grants = data.entitlements.filter(item => item.sourceOrderId === order.id || local && item.subscriptionId === local.id);
    const grant = grants[0];
    if (grants.length > 1 || grant && (grant.userId !== order.userId || grant.source !== "purchase" || grant.state === "revoked"
      || grant.sourceOrderId && grant.sourceOrderId !== order.id || local && grant.subscriptionId !== local.id
      || !sameScope(grant, plan) || Date.parse(grant.validTo) > Date.parse(periodEnd))) throw new Error("Access cannot be restored.");
    if (!local) {
      if (alreadySubscribedToPlan(data, order.userId, plan) || grant?.subscriptionId && data.subscriptions.some(item => item.id === grant.subscriptionId)
        || data.orders.some(item => item.status === "paid" && item.upgradeCredit?.sourceStripeSubscriptionId === subscriptionId)) throw new Error("Duplicate checkout payment.");
      local = subscriptionForPlan(order.userId, plan, "purchase", periodStart, periodEnd, {
        ...inheritedStripeEnvironment(order), stripeSubscriptionId: subscriptionId, stripeCustomerId: customerId,
        cancelAtPeriodEnd: Boolean(proof.cancelAtPeriodEnd), state: proof.cancelAtPeriodEnd ? "cancel_at_period_end" : "active",
      });
      data.subscriptions.unshift(local);
    }
    local.validFrom = periodStart;
    local.validTo = periodEnd;
    if (!grant) data.entitlements.push(entitlementForPlan(order.userId, plan, "purchase", periodEnd, local.id, order.id));
    else Object.assign(grant, { state: "active", sourceOrderId: order.id, subscriptionId: local.id, validTo: periodEnd });
  });
}

export async function stripeOrderContext(orderId: string) {
  const data = await ensureProductData();
  const order = data.orders.find(item => item.id === orderId && item.paymentMode === "stripe");
  if (!order) return null;
  return { order, source: data.subscriptions.find(item => item.id === order.sourceSubscriptionId), plan: order.planSnapshot || data.plans.find(item => item.id === order.planId) };
}

export async function listPendingStripeCategoryCheckouts(userId: string) {
  const data = await ensureProductData();
  return data.orders.filter(order => order.userId === userId && order.paymentMode === "stripe" && order.kind === "purchase"
    && order.status === "pending" && order.stripeCheckoutSessionId
    && (order.planSnapshot || data.plans.find(plan => plan.id === order.planId))?.scope === "category");
}

export async function stripeUpgradeInvoiceContext(invoiceId: string, subscriptionId: string, created: number) {
  const data = await ensureProductData();
  const candidates = data.orders.filter(order => order.paymentMode === "stripe" && order.upgradeProration?.subscriptionId === subscriptionId
    && (order.stripeInvoiceId === invoiceId || !order.stripeInvoiceId && order.status === "pending" && Math.floor(Date.parse(order.createdAt) / 1000) <= created));
  if (candidates.length > 1) throw new Error("Ambiguous upgrade invoice.");
  return candidates[0] || null;
}

export async function attachStripeUpgradeInvoice(userId: string, orderId: string, invoiceId: string) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.userId === userId && item.paymentMode === "stripe" && item.upgradeProration);
    if (!order || order.stripeInvoiceId && order.stripeInvoiceId !== invoiceId || data.orders.some(item => item.id !== orderId && item.stripeInvoiceId === invoiceId)) throw new Error("Upgrade invoice mismatch.");
    order.stripeInvoiceId = invoiceId;
    return order;
  });
}

export async function assertStripeUpgradeAllowed(orderId: string) {
  const data = await ensureProductData();
  const order = data.orders.find(item => item.id === orderId && item.paymentMode === "stripe" && item.kind === "upgrade");
  if (!order) throw new PaymentError("invalid_request");
  if (order.status !== "paid") upgradeCalculation(data, order.userId, order.sourceSubscriptionId || "", Boolean(order.upgradeProration));
}

export async function isLegacyStripeSubscription(subscriptionId: string) {
  const data = await ensureProductData();
  const orders = data.orders.filter(item => item.stripeSubscriptionId === subscriptionId);
  return orders.length > 0 && !orders.some(item => Boolean(item.price));
}

export async function isSnapshotStripeCheckout(sessionId: string) {
 const data = await ensureProductData();
 return data.orders.some(order => order.stripeCheckoutSessionId === sessionId && Boolean(order.price));
}


type BookmarkAccessSource =
  | { kind: "full"; data: LearningView & Pick<ProductData, "adminCatalogueSnapshot"> }
  | { kind: "scoped"; data: BookmarkView };

/** Only a verified projection can supply content. Recheck the current grant
 * and mirror at the read/write boundary because either can change in flight. */
function requireBookmarkCourse(source: BookmarkAccessSource, userId: string, courseId: string,
  verified: Awaited<ReturnType<typeof verifyStudyCourse>>) {
  const { data } = source;
  const course = studyCourseById(data, courseId, verified);
  if (course) {
    // Scoped reads exclude Hidden courses and contain exactly one course.
    const grant = source.kind === "full" ? learningGrantForCourse(source.data, userId, course)
      : activeGrantForCourse(data, userId, data.courses[0]);
    if (grant) return course;
  } else if (verified !== null && verified !== "local") {
    // Never return the cached row. It can only distinguish an interrupted
    // verification from a denial that should clear the learner's retry queue.
    const matches = data.courses.filter(row => row.id === courseId);
    const [row] = matches;
    if (matches.length === 1 && row.origin === "admin" && row.adminCourseId && row.status === "published" && !row.archivedAt
      && (verified === undefined || sameStudyPermissions(row, verified.source))
      && (row.adminHidden ? source.kind === "full" && canAccessHiddenCourse(source.data, userId, row)
        : activeGrantForCourse(data, userId, row))) {
      throw new LessonBookmarkError("bookmark_unavailable", 503);
    }
  }
  throw new LessonBookmarkError("forbidden", 403);
}

/** Read only: entering a Lesson cannot manufacture a watched/read position. */
export async function getLessonBookmarks(userId: string, courseId: string, language?: "en-GB" | "zh-CN") {
  const verified = await verifyStudyCourseForRender(courseId, userId);
  // Local rows in an Admin catalogue may be shadowed by a different canonical ID.
  const scoped = canUseStudyRows(verified) ? await readIndexedBookmark(userId, courseId) : undefined;
  if (scoped) {
    const course = requireBookmarkCourse({ kind: "scoped", data: scoped }, userId, courseId, verified);
    return lessonBookmarkSnapshot(course, scoped.studyRecords[0], language);
  }
  const data = await readLessonView(courseId, userId);
  const course = requireBookmarkCourse({ kind: "full", data }, userId, courseId, verified);
  const record = data.studyRecords.find(item => item.userId === userId && item.courseId === courseId);
  return lessonBookmarkSnapshot(course, record, language);
}

function prepareLessonBookmark(userId: string, input: LessonBookmarkInput, course: ProductCourse,
  raw: ProductStudyRecord | undefined, record: ProductStudyRecord | undefined): { bookmark: LessonBookmark; record?: ProductStudyRecord } {
  const lpNumber = resolveBookmarkLp(course, input);
  const lesson = lessonSlots(course).find(lesson => lesson?.id === input.lessonId) ?? undefined;
  const site = input.language ?? course.defaultContentLanguage ?? "en-GB";
  const slots = studyBookmarkSlots(course, raw);
  // Snapshot and save must validate the same merged effective-edition view.
  const effectiveBookmarks = lesson ? lessonEffectiveBookmarks(course, slots, lesson, input.language) : undefined;
  const language = effectiveBookmarks?.effective ?? localeFrom(site);
  const defaultLanguage = localeFrom(course.defaultContentLanguage);
  const mirrorLegacy = language === defaultLanguage;
  const lessonBookmarks = effectiveBookmarks?.bookmarks;
  const previous = lessonBookmarks?.[input.mode];
  if (previous?.clientEventId === input.clientEventId) {
    if (previous.contentVersion !== input.contentVersion || !sameLessonBookmarkPosition(previous, input)) throw new LessonBookmarkError("event_conflict", 409);
    return { bookmark: previous };
  }
  const lessonRevision = Object.values(lessonBookmarks || {}).reduce((total, item) => total + item.revision, 0);
  if (lessonRevision !== input.expectedLessonRevision || (previous?.revision || 0) !== input.expectedRevision) throw new LessonBookmarkError("stale_bookmark", 409);
  // Preserve the revision even if an old client wrote an unusable timestamp.
  let nextTime = Date.now();
  for (const bookmarks of Object.values(slots)) {
    for (const item of Object.values(bookmarks[input.lessonId] || {})) {
      const time = typeof item.updatedAt === "string" ? Date.parse(item.updatedAt) : NaN;
      if (Number.isFinite(time) && time < 8.64e15) nextTime = Math.max(nextTime, time + 1);
    }
  }
  const timestamp = new Date(nextTime).toISOString();
  if (!record) {
    record = { id: raw?.id || id("study"), lessonBookmarks: raw?.lessonBookmarks, userId, courseId: input.courseId, startedAt: timestamp, updatedAt: timestamp,
      currentLessonId: mirrorLegacy ? input.lessonId : null,
      totalSeconds: 0, progress: 0, completedAt: null, accessContext: "entitled" };
  }
  const { courseId: _course, lessonId: _lesson, expectedRevision: _revision, expectedLessonRevision: _lessonRevision, ...position } = input;
  const bookmark = { ...position, language, revision: (previous?.revision || 0) + 1, updatedAt: timestamp, lpNumber };
  // Persist only this slot. Reading through a compatibility filter must
  // never rewrite the checkpoints of other devices, lessons or languages.
  const stored = raw?.lessonBookmarksByLanguage ?? slots;
  record.lessonBookmarksByLanguage = {
    ...stored,
    [language]: { ...stored[language], [input.lessonId]: { ...stored[language]?.[input.lessonId], [input.mode]: bookmark } },
  };
  record.lastViewedByLanguage = {
    ...record.lastViewedByLanguage,
    [language]: { lessonId: input.lessonId, contentId: input.contentId ?? null, at: timestamp },
  };
  record.knowledgePositionsByLanguage = {
    ...record.knowledgePositionsByLanguage,
    [language]: { ...record.knowledgePositionsByLanguage?.[language], [input.mode]: { lessonId: input.lessonId, contentId: input.contentId } },
  };
  if (mirrorLegacy) {
    record.currentLessonId = input.lessonId;
    record.currentMode = input.mode;
    record.knowledgePositions = { ...record.knowledgePositions, [input.mode]: { lessonId: input.lessonId, contentId: input.contentId } };
  }
  record.updatedAt = timestamp;
  return { bookmark, record };
}

// A delivered public course can be verified without hydrating this learner's
// history or all their bookmark slots. The write still rechecks this edition,
// permissions and the target lesson after acquiring the learner/course lock.
async function verifyBookmarkEdition(courseId: string, userId: string) {
  const source = adminCatalogueEnabled() && deliverySource();
  if (source) {
    const view = await readCourseView(courseId, undefined, source);
    const course = publishedCourseById(view, courseId);
    if (view.deliveryReady && course?.origin === "admin" && hasCurrentSyllabus(course)) {
      return { course, source: course };
    }
  }
  // Hidden courses, incomplete mirrors and other sources need the full policy.
  return verifyStudyCourse(courseId, userId);
}

/** Transactional optimistic concurrency: late tabs cannot overwrite newer positions. */
export async function saveLessonBookmark(userId: string, body: unknown) {
  const parsed = lessonBookmarkInput.safeParse(body);
  if (!parsed.success) throw new LessonBookmarkError("invalid_request", 400);
  const input = parsed.data;
  const verified = await verifyBookmarkEdition(input.courseId, userId);
  if (verified && !(verified === "local" && adminCatalogueEnabled())) {
    const saved = await writeIndexedBookmark(userId, input.courseId, input.lessonId, view => {
      // Only the aggregate preserves grant order. If any covering grant can expire,
      // let the ordered writer decide which status changes must be persisted.
      const active = view.entitlements.filter(grant => grant.state === "active");
      const course = requireBookmarkCourse({ kind: "scoped", data: view }, userId, input.courseId, verified);
      const at = Date.now();
      if (active.some(grant => learningGrantCoversCourse(grant, course) && !(Date.parse(grant.validTo) > at))) return undefined;
      const raw = view.studyRecords[0];
      // The repository excludes preview and legacy events needing reconstruction.
      const { record } = entitledStudyHistory(course, raw, [], { hasAccessHistory: true, firstAccessAt: null });
      return prepareLessonBookmark(userId, input, course, raw, record);
    });
    if (saved) return saved;
  }
  const change = await editData(data => {
    // An exact replay can still settle a preceding expired grant. Preserve
    // that transition without rewriting a clean, unmodified bookmark.
    const active = data.entitlements.filter(grant => grant.userId === userId && grant.state === "active");
    const course = requireBookmarkCourse({ kind: "full", data }, userId, input.courseId, verified);
    const index = data.studyRecords.findIndex(item => item.userId === userId && item.courseId === input.courseId);
    const { bookmark, record } = prepareLessonBookmark(userId, input, course,
      data.studyRecords[index], studyHistoryFor(data, userId, course).record);
    if (record) {
      if (index >= 0) data.studyRecords[index] = record;
      else data.studyRecords.unshift(record);
    }
    return { bookmark, record, settled: active.some(grant => grant.state === "expired") };
  }, result => result.record !== undefined || result.settled);
  return change.bookmark;
}

export async function pendingUpgradeCancellations() {
  const data = await ensureProductData();
  return data.orders.filter(order => order.upgradeCredit && ["paid", "refunded"].includes(order.status) && order.upgradeCancellation?.state === "pending"
    && Date.parse(order.upgradeCancellation.nextAttemptAt) <= Date.now());
}

export async function recordUpgradeCancellation(orderId: string, completed: boolean) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.upgradeCredit && ["paid", "refunded"].includes(item.status));
    const task = order?.upgradeCancellation;
    if (!task || task.state === "completed") return;
    task.attempts += 1;
    if (completed) task.state = "completed";
    else {
      task.lastFailureAt = now();
      task.nextAttemptAt = new Date(Date.now() + Math.min(3600000, 30000 * 2 ** Math.min(task.attempts - 1, 7))).toISOString();
    }
  });
}
