import { hasMissingLoginDeviceLabels, mergeLoginDeviceLabels, sameLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import type { LoginDevice, LoginDeviceLabels } from "@/contracts/login-devices";
import { lessonPreviewLimit, previewVideoAllowed, videoSegmentRoots } from "@/lib/lessonVideoSegments";
import { lessonBookmarkInput, LessonBookmarkError, type LessonBookmarks, type LessonBookmarksByLanguage } from "@/contracts/lesson-bookmark";
import { lessonBookmarkSnapshot, localizedStudyPosition, resolveBookmarkLp, studyBookmarkSlots } from "./lessonBookmarkPolicy";
import { PaymentError, subscriptionPrices, type CheckoutPaymentAttempt, type StripePriceSnapshot, type VerifiedStripeEvent, type PlanPurchaseAvailability } from "@/contracts/payment";
import { BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import type { PaymentReview, OrderAction } from "@/contracts/order-management";
import { courseStudyDurationSeconds, entitledStudyHistory } from "@/lib/entitledStudyHistory";
import { ProfileError } from "@/contracts/profile";
import { SubscriptionManagementError, type SubscriptionChange, type SubscriptionRenewalChange } from "@/contracts/subscription-management";
import { buildSubscriptionSelection, subscriptionCoverage } from "./subscriptionSelection";
import { withPlanAiPoints } from "./planAiPoints";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { courseModePosition } from "@/lib/courseModePosition";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import { lessonEditionLanguage, lessonForLanguage, toProductCourseDetail } from "@/lib/adminCourseAdapter";
import type { StripeUpgradeProration, StripeUpgradeCredit } from "@/contracts/stripe-upgrade";
import { resolveUpgradeCredit } from "./stripeUpgradeCreditPrice";
import { previewStripeUpgrade } from "./stripeUpgradeProration";
import { resolveLegacyUpgradeSourcePrice } from "./stripeUpgradeSource";
import { isBusinessEmail, normaliseEmail } from "@/lib/emailValidation";
import { configuredStripePrice } from "./stripePrices";
import { resolveSubscriptionPrice } from "./stripePriceService";
import { productTransaction } from "@/repositories/productTransactionRepository";
import { isDeepStrictEqual } from "node:util";
import { hasIndependentEmailBindingHistory } from "@/repositories/emailBindingRepository";
import type { EmailBindingIdentity, EmailBindingResult } from "@/contracts/emailBinding";
import { createHash, randomBytes, scrypt as scryptCallback, timingSafeEqual } from "crypto";
import { constants as fsConstants } from "fs";
import { open as openFile, unlink } from "fs/promises";
import path from "path";
import { promisify } from "util";
import { atomicWriteJson, ensureDir, now, readBinary, readJson, readText, removeDir, systemRoot, writeBinary } from "./fileStore";
import { persistenceEnabled } from "./persistence/config";
import { adminCatalogueEnabled, getCourse as getAdminCourse } from "./adminCatalogue";
import { cache } from "react";
import { query } from "./persistence/db";
import { hydrateOrmFromSql } from "./ormRuntime";
import type { SocialUserInput } from "@/contracts/wechat";
import { isProductionEnvironment, paymentMode } from "./runtimeConfig";
import { defaultPortalContent, mergePortalBannerEdits, PortalContentValidationError, withCurrentBannerDefaults, withSharedBannerImages, type PortalContent, type PortalTranslation } from "@/lib/portalContent";
import {
  accessStateFromSubscriptions,
  overviewEmptyState,
  resolveOverviewCard,
  uniqueOpenedLearningPointIds,
} from "@/lib/myLearningOverview";
import { buildCoursePage, emptyFailedCoursePage, type CoursePage } from "@/lib/coursePage";
import type { CourseMetadata, CatalogueEntry, CatalogueInput, CourseListQuery } from "@/contracts/course-authoring";
import type { LessonContent } from "@/contracts/lesson-content";
import type { LessonResources } from "@/contracts/lesson-resources";
import type { HighestCourseProgress, KnowledgePositions } from "@/contracts/knowledge-progress";
import { knowledgeProgress, courseKnowledgePoints } from "@/lib/knowledgeProgress";
import type { StudyProgressInput } from "@/contracts/knowledge-progress";
import type { CoursewareCard, CoursewareReference, CoursewareState, CoursewareSuggestion } from "@/contracts/courseware";
import { canAuthorCourses, canManageCourse, canOperateBackoffice } from "./backofficeAccess";
import { AuthoringError, applyCourseDraft, validateCourseMetadata, selectAuthorCourses } from "./courseAuthoring";
import { applyDataMigrations } from "./dataMigrations";
import { isValidAccountName, normaliseName, validateAccountName } from "@/lib/nameValidation";
import { CourseLearningModeError, isCourseLearningMode, isCourseLearningModeContext, type CourseLearningMode, type CourseLearningModeContext, type CourseLearningModePreferences, type CourseLearningModeResult, type CourseLearningModeSelection } from "@/contracts/course-learning-mode";
import { availableLessonMode, localizedLessonModes } from "@/lib/previewLessonPresentation";
import { createNotificationInData, ensureNotificationTemplatesInData, recordLegacyNotificationInData } from "./notifications/core";
import type { NotificationBroadcast, NotificationLogEntry, NotificationTemplate } from "./notifications/types";
import { isLocalRenewalSubscription } from "@/contracts/subscription-records";

/** A notification that cannot be written must never undo or fail a payment step. */
function notifySafely(data: ProductData, input: Parameters<typeof createNotificationInData>[1]) {
  try { return createNotificationInData(data, input); }
  catch (error) {
    console.error(JSON.stringify({ type: "notifications.hook_failed", templateId: input.templateId, error: error instanceof Error ? error.name : "unknown" }));
    return null;
  }
}

const scrypt = promisify(scryptCallback);
function productDir() { return path.join(systemRoot(), "learning_guide"); }
function productFile() { return path.join(productDir(), "product.json"); }
function productLock() { return `${productFile()}.lock`; }
const QUOTE_MINUTES = 15;
const TRIAL_DAYS = 3;

export type Locale = "en-GB" | "zh-CN";
export type ProductUser = {
  courseLearningModePreferences?: Record<string, CourseLearningModePreferences>;
  tutorFeedbackEnabled?: boolean;
  /** Historical unscoped choices are retained, but cannot establish a formal-learning preference. */
  courseLearningModes?: Record<string, CourseLearningMode>;
  id: string;
  email: string | null;
  passwordHash: string | null;
  nickname: string;
  locale: Locale;
  role: "student" | "teacher" | "operator";
  status: "pending" | "active" | "disabled";
  emailVerifiedAt: string | null;
  mergedIntoUserId?: string;
  mergedAt?: string;
  avatarPath?: string | null;
  avatarContentType?: string | null;
  country?: string | null;
  ageRange?: string | null;
  education?: string | null;
  areasOfInterest?: string[];
  createdAt: string;
  /** Student Management (PRD 4.2): set while a Backoffice employee has made the account Inactive; blocks every sign-in and session. */
  deactivatedAt?: string | null;
  deactivation?: StaffRecord & { reason: string } | null;
  /** PRD 5.2: ownership of the current email attested by staff (Admin-exempt); cleared when the learner verifies by link. */
  emailExemption?: StaffRecord & { reference: string } | null;
  /** PRD 5.2: the last staff correction of the primary email; a later Google profile email never overwrites it. */
  emailChange?: StaffRecord & { reference: string; previousEmail: string | null } | null;
};
/** Who changed a learner record from the Backoffice, and when (the full trail is in studentAdminEvents). */
export type StaffRecord = { at: string; byId: string; byName: string };

export type ProductLesson = LessonResources & {
  contents?: LessonContent[];
  id: string;
  title: string;
  titlesByLanguage?: Record<string, string>;
  body: string;
  /** Public plain-text syllabus introduction; never derived from protected content. */
  summary?: string;
  durationMinutes: number;
  videoDurationSeconds?: number | null;
  isPublic: boolean;
  assessmentByLanguage?: Record<string, NonNullable<LessonResources["assessments"]>>;
  mediaByLanguage?: Record<string, {
    contents: LessonContent[];
    durationSeconds: number | null;
    videoCutoffSeconds?: number | null;
    textCutoffLearningPointId?: string | null;
    textCutoffCode?: string | null;
    preview?: LessonResources["preview"];
  }>;
};

export type ProductSection = { id: string; title: string; lessons: ProductLesson[]; archivedAt?: string };
export type ProductCourseDetailCopy = {
  shortDescription?: string;
  overview?: string;
  outcomes?: string[];
  features?: string[];
};

export type ProductCourse = CourseMetadata & {
  overview?: string;
  detailByLanguage?: Record<string, ProductCourseDetailCopy>;
  authorIds?: string[];
  archivedSections?: ProductSection[];
  archivedAt?: string | null;
  id: string;
  slug: string;
  title: string;
  titlesByLanguage?: Record<string, string>;
  description: string;
  shortDescription?: string;
  category?: "Chinese Humanities" | "European Humanities" | "Science" | "Society";
  thumbnailPath?: string | null;
  status: "draft" | "published" | "archived";
  sections: ProductSection[];
  defaultContentLanguage?: string;
  learningLanguages?: string[];
  createdAt: string;
  updatedAt: string;
  /** Set when this row is a read-only mirror of an Admin-projected course. */
  origin?: "admin";
  /** Admin UUID used to fetch the projection detail and media; never a Portal key. */
  adminCourseId?: string;
  /** Admin kept this publication open for enrolled learners and removed it from discovery. */
  adminHidden?: boolean;
  /** Opaque identity of the Admin publication represented by this row. */
  adminPublishedVersionId?: string;
  /** A display fallback is never evidence of membership in a paid category. */
  categoryUnmapped?: boolean;
  /** Retired ambiguous key. Never reassign its historical grants or progress. */
  adminConflictedId?: string;
  /** Explicit knowledge library for a legacy course whose alias is shared. */
  tutorKnowledgeCourseId?: string;
  /** Summary counts are available before the Admin detail request completes. */
  catalogueLessonCount?: number;
  catalogueDurationSeconds?: number;
  /** ISO timestamp of the last successful catalogue sync for this row. */
  adminSyncedAt?: string;
  /** ISO timestamp of the last successful detail sync for this row. */
  adminDetailSyncedAt?: string;
};
export type ProductPlan = {
  available?: boolean;
  price?: StripePriceSnapshot;
  id: string;
  courseId: string;
  name: string;
  termMonths: 6 | 12;
  device: "pc" | "mobile";
  amountMinor: number;
  currency: "usd";
  scope?: "category" | "everything" | "course";
  scopeId?: string | null;
  category?: string | null;
  aiPoints?: number;
  trialEligible?: boolean;
};
export type ProductQuote = {
  upgradeCredit?: StripeUpgradeCredit;
  upgradeProration?: StripeUpgradeProration;
  upgradePrice?: StripePriceSnapshot;
  price?: StripePriceSnapshot;
  planSnapshot?: ProductPlan;
  id: string;
  userId: string;
  planId: string;
  amountMinor: number;
  currency: "usd";
  kind?: "purchase" | "trial" | "upgrade";
  sourceSubscriptionId?: string | null;
  creditMinor?: number;
  expiresAt: string;
  createdAt: string;
};
export type ProductOrder = {
  paidAt?: string;
  refundConfirmedAt?: string;
  refundedAmountMinor?: number;
  stripeRefundChargeId?: string;
  upgradeCredit?: StripeUpgradeCredit;
  upgradeCancellation?: { state: "pending" | "completed"; attempts: number; nextAttemptAt: string; lastFailureAt?: string };
  listAmountMinor?: number;
  taxAmountMinor?: number;
  paymentReview?: PaymentReview;
  checkoutPaymentAttempt?: CheckoutPaymentAttempt;
  cancellation?: { actorId: string; actorRole: "learner" | "operator"; createdAt: string };
  upgradeProration?: StripeUpgradeProration;
  upgradePrice?: StripePriceSnapshot;
  price?: StripePriceSnapshot;
  planSnapshot?: ProductPlan;
  checkoutOrigin?: string;
  checkoutLocale?: Locale;
  id: string;
  userId: string;
  planId: string;
  quoteId: string;
  servicePeriodStart?: string | null;
  servicePeriodEnd?: string | null;
  amountMinor: number;
  currency: "usd";
  status: "paid" | "pending" | "failed" | "canceled" | "refunded";
  paymentMode: "demo" | "stripe";
  kind?: "purchase" | "trial_activation" | "upgrade";
  sourceSubscriptionId?: string | null;
  creditMinor?: number;
  stripeCheckoutSessionId?: string | null;
  stripeSubscriptionId?: string | null;
  stripePaymentIntentId?: string | null;
  stripeInvoiceId?: string | null;
  lastStripeStatus?: string | null;
  lastSyncedAt?: string | null;
  exceptionCode?: "processing_too_long" | "status_mismatch" | "event_missing" | "synchronization_failed" | null;
  failureReason?: string | null;
  createdAt: string;
};
export type ProductOrderActivity = { id: string; orderId: string; operatorId: string; actorRole?: "learner" | "operator"; deduplicationKey?: string; action: "refund" | "confirm_refund" | "resynchronise" | "check_payment" | "resume_payment" | "cancel_payment"; result: "succeeded" | "failed" | "processing"; reason: string | null; providerReference: string | null; createdAt: string; previousStatus?: "paid"; newStatus?: "paid" | "refunded"; accessResult?: "revoked" | "failed" };
export type ProductSubscription = {
  supersededBy?: string;
  id: string;
  userId: string;
  planId: string;
  courseId: string;
  state: "active" | "cancel_at_period_end" | "grace" | "expired" | "trial_canceled";
  source: "trial" | "purchase";
  validFrom: string;
  validTo: string;
  cancelAtPeriodEnd: boolean;
  scope?: "course" | "category" | "everything";
  scopeId?: string | null;
  device?: "pc" | "mobile";
  graceEndsAt?: string | null;
  stripeSubscriptionId?: string | null;
  stripeCustomerId?: string | null;
  cancelReasonCode?: "low_usage" | "too_expensive" | "content" | "website" | "other" | null;
  cancelReasonText?: string | null;
  renewalChange?: SubscriptionRenewalChange;
};
export type ProductEntitlement = {
  subscriptionId?: string;
  sourceOrderId?: string;
  id: string;
  userId: string;
  courseId: string;
  state: "active" | "expired" | "revoked";
  source: "trial" | "purchase";
  validTo: string;
  scope?: "course" | "category" | "everything";
  scopeId?: string | null;
  device?: "pc" | "mobile";
};
export type ProductStudyRecord = {
  lessonBookmarks?: LessonBookmarks;
  lessonBookmarksByLanguage?: LessonBookmarksByLanguage;
  accessContext?: "entitled" | "preview";
  selectedMode?: CourseLearningMode;
  highestProgress?: HighestCourseProgress;
  knowledgePositions?: KnowledgePositions;
  currentMode?: CourseLearningMode;
  id: string;
  userId: string;
  courseId: string;
  startedAt: string;
  updatedAt: string;
  currentLessonId: string | null;
  totalSeconds: number;
  progress: number;
  completedAt: string | null;
};
export type ProductStudyEvent = {
  accessContext?: "entitled" | "preview";
  completeLesson?: boolean;
  contentId?: string | null;
  contentLanguage?: Locale;
  learningMode?: CourseLearningMode;
  id: string;
  userId: string;
  courseId: string;
  lessonId: string;
  event: "open" | "video_progress" | "text_progress" | "complete";
  seconds: number;
  clientEventId: string;
  createdAt: string;
};
export type TutorRunMetadata = { releaseId?: string; requestId?: string; model?: string; promptHash?: string; lectureTrace?: string; socraticTrace?: string };
export type ProductConversationMessage = { id?: string; mode?: "lecture" | "socratic"; runtime?: TutorRunMetadata; role: "user" | "assistant"; content: string; createdAt: string; courseware?: CoursewareCard; coursewareSuggestion?: CoursewareSuggestion; coursewareQuestion?: { reference: CoursewareReference; state: CoursewareState; instanceId?: string } };
export type ProductConversation = {
  id: string;
  userId: string;
  courseId: string;
  lessonId: string | null;
  mode: "lecture" | "socratic";
  messages: ProductConversationMessage[];
  coursewareStates?: Record<string, CoursewareState>;
  updatedAt: string;
};
export type ProductNotification = {
  id: string;
  userId: string;
  title: string;
  body: string;
  readAt: string | null;
  createdAt: string;
  // Notification P0 fields (design §2). Older rows keep the bare shape above.
  /** Subscription | Support | Course | Study group | Announcement (PRD §9.2). */
  category?: "subscription" | "support" | "course" | "study_group" | "announcement";
  templateId?: string;
  broadcastId?: string;
  buttonText?: string;
  buttonLink?: string;
  language?: "en" | "zh";
  withdrawnAt?: string | null;
  /** Unique per learner; the same event key never creates a second message. */
  eventKey?: string;
  isTest?: boolean;
  // Set on T-10 reminder rows so the reminders view can be checked against
  // the Live Session's current state (BUG-0109). Rows written before this
  // linkage existed carry no sessionId and are never shown as pending
  // reminders: their validity cannot be verified. The title is localised at
  // write time (hunt L1): "Live Session reminder" for en-GB, "直播课提醒"
  // for zh-CN.
  sessionId?: string;
  // Frozen inbox wording and actions by page locale. Older Study Group copies
  // contain only title and body. Delivery logs keep the original row fields.
  copies?: Partial<Record<Locale, { title: string; body: string; buttonText?: string | null; buttonLink?: string | null; language?: "en" | "zh" }>>;
};
export type ProductSession = {
  id: string;
  tokenHash: string;
  userId: string;
  expiresAt: string;
  createdAt: string;
  device?: LoginDevice;
  browserDevice?: LoginDeviceLabels;
};
export type ProductToken = { id: string; userId: string; tokenHash: string; expiresAt: string; usedAt: string | null; createdAt: string };
export type ProductAccount = { id: string; userId: string; provider: "google" | "wechat"; providerSubject: string; wechatAppId?: string; wechatOpenId?: string; wechatUnionId?: string; createdAt: string };

export class ProductAuthError extends Error {
  constructor(public readonly code: "account_conflict" | "account_disabled" | "account_unavailable", message: string) {
    super(message);
  }
}
export type ProductPaymentSettings = {
  provider: "stripe";
  name: string;
  publishableKey: string;
  returnUrl: string;
  defaultCurrency: "usd";
  paymentNotifications: boolean;
  updatedAt: string | null;
};

export type ProductData = {
  stripeResetReferences?: { sessions: string[]; subscriptions: string[]; invoices: string[] };
  catalogue?: CatalogueEntry[];
  catalogueMigrations?: string[];
  /** Optimistic guard for Admin catalogue snapshots across Portal workers. */
  adminCatalogueSnapshot?: { revision: string; digest: string };
  dataMigrations?: string[];
  authoringActivities?: Array<{ id: string; actorId: string; courseId?: string; action: string; createdAt: string; targetUserId?: string }>;
  portalContent?: PortalContent;
  version: 1;
  users: ProductUser[];
  sessions: ProductSession[];
  courses: ProductCourse[];
  plans: ProductPlan[];
  quotes: ProductQuote[];
  orders: ProductOrder[];
  subscriptions: ProductSubscription[];
  entitlements: ProductEntitlement[];
  studyRecords: ProductStudyRecord[];
  studyEvents: ProductStudyEvent[];
  conversations: ProductConversation[];
  notifications: ProductNotification[];
  notificationTemplates?: NotificationTemplate[];
  notificationBroadcasts?: NotificationBroadcast[];
  notificationLog?: NotificationLogEntry[];
  stripeEvents: Array<{ id: string; type: string; processedAt: string }>;
  verificationTokens: ProductToken[];
  passwordResetTokens: ProductToken[];
  emailBindingTokens: Array<ProductToken & EmailBindingIdentity & { email: string }>;
  paymentSettings: ProductPaymentSettings;
  orderActivities: ProductOrderActivity[];
  accounts: ProductAccount[];
  /** Student Management feature access (PRD 6/7): global defaults, emergency off and per-learner overrides. */
  featureAccess?: FeatureAccessState;
  /** Append-only record of Backoffice changes to learner accounts and feature access (PRD 8 audit trail). */
  studentAdminEvents?: StudentAdminEvent[];
};
export type FeatureAccessState = {
  globals: Array<{ feature: string; enabled: boolean; emergencyOff: (StaffRecord & { reason: string }) | null; updated: StaffRecord | null }>;
  overrides: Array<{ userId: string; feature: string; value: "allow" | "deny"; reason: string; updated: StaffRecord }>;
  /** Bumped on every global change (optimistic concurrency for the settings page). */
  version: number;
};
export type StudentAdminEvent = {
  id: string;
  /** null for a global feature change. */
  userId: string | null;
  action: string;
  actor: { id: string; name: string; role: string };
  before: unknown;
  after: unknown;
  reason: string | null;
  reference: string | null;
  createdAt: string;
};

function id(prefix: string) {
  return `${prefix}_${Date.now()}_${randomBytes(4).toString("hex")}`;
}

function addMonths(iso: string, months: number) {
  const date = new Date(iso);
  date.setUTCMonth(date.getUTCMonth() + months);
  return date.toISOString();
}

function defaultCourse(): ProductCourse {
  const time = now();
  return {
    id: "epicureanism",
    slug: "epicureanism",
    title: "Epicureanism",
    description: "A guided introduction to pleasure, desire, friendship and the Epicurean argument about death.",
    category: "European Humanities",
    thumbnailPath: null,
    status: "published",
    createdAt: time,
    updatedAt: time,
    sections: [
      {
        id: "foundations",
        title: "Foundations",
        lessons: [
          {
            id: "pleasure-and-the-good-life",
            title: "Pleasure and the Good Life",
            durationMinutes: 25,
            isPublic: true,
            body: `Epicurus does not use pleasure to mean luxury or constant stimulation. In the Letter to Menoeceus, pleasure is the starting point and the end of a happy life, but the practical question is which pleasures are worth choosing. A pleasure may be refused when it brings greater trouble later.

For Epicurus, the stable condition matters: freedom from bodily pain (aponia) and mental disturbance (ataraxia). Simple food, friendship, safety and clear judgement can therefore be more valuable than an expensive or intense experience.

The useful question is not “How much pleasure can I obtain?” but “What will this choice do to my future freedom from pain and fear?” This is a course explanation, not a claim that every later interpretation agrees with Epicurus.

Try the distinction: an intense experience can feel pleasant now while creating anxiety later; a modest choice can be less exciting but contribute to a stable life.`,
          },
          {
            id: "death-is-nothing-to-us",
            title: "Why Death Is Nothing to Us",
            durationMinutes: 20,
            isPublic: false,
            body: `Epicurus argues that death is nothing to us because good and bad depend on experience, while death is the absence of experience. The argument is more than the short statement that a dead person cannot feel pain: it also asks what it would mean for a harm to belong to someone who no longer exists as a perceiving subject.

Keep this claim separate from the later deprivation objection. The course can present Epicurus' own position first and then compare it with the view that death is bad because it removes future goods.`,
          },
        ],
      },
    ],
  };
}

function defaultData(): ProductData {
  return {
    version: 1,
    catalogueMigrations: [],
    dataMigrations: [],
    users: [],
    sessions: [],
    courses: [defaultCourse()],
    plans: [
      { id: "epicureanism-pc-6", courseId: "epicureanism", name: "Epicureanism · PC · 6 months", termMonths: 6, device: "pc", amountMinor: 4900, currency: "usd", scope: "course", scopeId: "epicureanism", category: "European Humanities", aiPoints: 1000, trialEligible: true },
      { id: "epicureanism-pc-12", courseId: "epicureanism", name: "Epicureanism · PC · 12 months", termMonths: 12, device: "pc", amountMinor: 7900, currency: "usd", scope: "course", scopeId: "epicureanism", category: "European Humanities", aiPoints: 2200, trialEligible: true },
      { id: "european-humanities-pc-6", courseId: "*", name: "European Humanities · PC · 6 months", termMonths: 6, device: "pc", amountMinor: 6900, currency: "usd", scope: "category", scopeId: "European Humanities", category: "European Humanities", aiPoints: 3000, trialEligible: true },
      { id: "european-humanities-pc-12", courseId: "*", name: "European Humanities · PC · 12 months", termMonths: 12, device: "pc", amountMinor: 10900, currency: "usd", scope: "category", scopeId: "European Humanities", category: "European Humanities", aiPoints: 6500, trialEligible: true },
      { id: "everything-pc-6", courseId: "*", name: "Everything · PC · 6 months", termMonths: 6, device: "pc", amountMinor: 9900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 10000, trialEligible: true },
      { id: "everything-pc-12", courseId: "*", name: "Everything · PC · 12 months", termMonths: 12, device: "pc", amountMinor: 15900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 10000, trialEligible: true },
      ...subscriptionPrices.filter(item => ["Chinese Humanities", "Science"].includes(item.scopeId)).map(item => ({ id: item.id, courseId: "*", name: item.scopeId + " - " + item.termMonths + " months", termMonths: item.termMonths, device: "pc" as const, amountMinor: item.termMonths === 6 ? 3900 : 7800, currency: "usd" as const, scope: item.scope, scopeId: item.scopeId, category: item.scopeId, aiPoints: item.termMonths === 6 ? 3000 : 6500, trialEligible: true })),
      { id: "everything-mobile-6", courseId: "*", name: "Everything · Mobile · 6 months", termMonths: 6, device: "mobile", amountMinor: 3900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 0, trialEligible: false },
      { id: "everything-mobile-12", courseId: "*", name: "Everything · Mobile · 12 months", termMonths: 12, device: "mobile", amountMinor: 5900, currency: "usd", scope: "everything", scopeId: "*", category: null, aiPoints: 0, trialEligible: false },
    ],
    quotes: [],
    orders: [],
    subscriptions: [],
    entitlements: [],
    studyRecords: [],
    studyEvents: [],
    conversations: [],
    notifications: [],
    notificationTemplates: [],
    notificationBroadcasts: [],
    notificationLog: [],
    stripeEvents: [],
    verificationTokens: [],
    emailBindingTokens: [],
    passwordResetTokens: [],
    paymentSettings: defaultPaymentSettings(),
    orderActivities: [],
    accounts: [],
  };
}

function defaultPaymentSettings(): ProductPaymentSettings {
  return {
    provider: "stripe",
    name: "Stripe",
    publishableKey: "",
    returnUrl: "",
    defaultCurrency: "usd",
    paymentNotifications: true,
    updatedAt: null,
  };
}

type NormalisedPlanScope = { scope: "course" | "category" | "everything"; scopeId: string | null };
type ProductReadOptions = { defaultMissingCategories?: boolean };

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
export function planScopeName(plan: ProductPlan, data: ProductData) {
  const scope = planScope(plan);
  if (scope.scope === "everything") return "Everything";
  if (scope.scope === "category") return scope.scopeId || "All courses";
  return data.courses.find((course) => course.id === scope.scopeId)?.title || scope.scopeId || "Course";
}

type AccessCourse = Pick<ProductCourse, "id" | "categoryUnmapped"> & { category?: ProductCourse["category"] | null };

function matchesCategory(course: AccessCourse, categoryId?: string | null) {
  return !course.categoryUnmapped && Boolean(categoryId && categoryId === course.category);
}

function planCoversCourse(plan: ProductPlan, course: ProductCourse) {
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

function entitlementForPlan(userId: string, plan: ProductPlan, source: ProductEntitlement["source"], validTo: string, subscriptionId: string, sourceOrderId?: string): ProductEntitlement {
  const scope = planScope(plan);
  return { id: id("entitlement"), subscriptionId, sourceOrderId, userId, courseId: plan.courseId, state: "active", source, validTo, scope: scope.scope, scopeId: scope.scopeId, device: plan.device };
}

function studyHistoryFor(data: ProductData, userId: string, course: ProductCourse) {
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

function subscriptionForPlan(userId: string, plan: ProductPlan, source: ProductSubscription["source"], validFrom: string, validTo: string, extra: Partial<ProductSubscription> = {}): ProductSubscription {
  const scope = planScope(plan);
  return { id: id("subscription"), userId, planId: plan.id, courseId: plan.courseId, state: "active", source, validFrom, validTo, cancelAtPeriodEnd: false, scope: scope.scope, scopeId: scope.scopeId, device: plan.device, ...extra };
}

function entitlementOverlapsPlan(data: ProductData, entitlement: ProductEntitlement, plan: ProductPlan) {
  return data.courses.some((course) => planCoversCourse(plan, course) && entitlementCoversCourse(entitlement, course));
}

function scopedValue(item: { courseId: string; scope?: ProductEntitlement["scope"] | ProductSubscription["scope"]; scopeId?: string | null }) {
  if (item.scope === "category") return { scope: "category" as const, scopeId: item.scopeId || null };
  if (item.scope === "everything" || item.courseId === "*") return { scope: "everything" as const, scopeId: "*" };
  return { scope: "course" as const, scopeId: item.scopeId || item.courseId };
}

function sameScope(left: { courseId: string; scope?: ProductEntitlement["scope"]; scopeId?: string | null }, right: { courseId: string; scope?: ProductSubscription["scope"]; scopeId?: string | null }) {
  const a = scopedValue(left);
  const b = scopedValue(right);
  return a.scope === b.scope && a.scopeId === b.scopeId;
}

function entitlementMatchesSubscription(entitlement: ProductEntitlement, subscription: ProductSubscription) {
  return entitlement.subscriptionId === subscription.id && entitlement.userId === subscription.userId && entitlement.source === subscription.source && sameScope(entitlement, subscription);
}

// Only unambiguous historical evidence may associate an old access grant.
// This projection is persisted by the next aggregate transaction, not by a read.
function bindLegacyEntitlements(data: ProductData) {
  for (const entitlement of data.entitlements) {
    if (entitlement.subscriptionId) continue;
    const candidates = data.subscriptions.filter(subscription => subscription.userId === entitlement.userId
      && subscription.source === entitlement.source && sameScope(entitlement, subscription)
      && (!entitlement.device || !subscription.device || entitlement.device === subscription.device));
    const period = candidates.filter(subscription => subscription.validTo === entitlement.validTo);
    const matches = period.length ? period : candidates;
    if (matches.length === 1) entitlement.subscriptionId = matches[0].id;
  }
}

function alreadySubscribedToPlan(data: ProductData, userId: string, plan: ProductPlan) {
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

function assertPlanPurchaseAllowed(data: ProductData, userId: string, plan: ProductPlan) {
  if (alreadySubscribedToPlan(data, userId, plan)) throw new PaymentError("already_subscribed");
  if (planScope(plan).scope === "everything" && subscriptionCoverage(data.subscriptions, data.plans, userId).categoryIds.length >= 2) throw new PaymentError("upgrade_unavailable");
}

function pendingStripeCheckoutConflicts(data: ProductData, userId: string, plan: ProductPlan, quoteId: string) {
  const target = planScope(plan);
  return data.orders.filter(order => {
    if (order.userId !== userId || order.status !== "pending" || order.paymentMode !== "stripe"
      || order.kind === "trial_activation" || order.quoteId === quoteId) return false;
    const other = order.planSnapshot || data.plans.find(item => item.id === order.planId);
    if (!other) return true;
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
    && Boolean(quote.price && order.price?.stripePriceId === quote.price.stripePriceId && order.price.termMonths === quote.price.termMonths)
    && (!order.planSnapshot || !quote.planSnapshot || order.planSnapshot.device === quote.planSnapshot.device
      && isDeepStrictEqual(planScope(order.planSnapshot), planScope(quote.planSnapshot)))
    && (order.sourceSubscriptionId || null) === (quote.sourceSubscriptionId || null)
    && isDeepStrictEqual(order.upgradeCredit, quote.upgradeCredit) && isDeepStrictEqual(order.upgradeProration, quote.upgradeProration);
}

export async function listStripeCheckoutConflicts(userId: string, quote: ProductQuote, plan: ProductPlan) {
  const data = await ensureProductData();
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

function canResumeQuotedCheckout(data: ProductData, quote: ProductQuote, plan: ProductPlan) {
  const conflicts = pendingStripeCheckoutConflicts(data, quote.userId, plan, quote.id);
  return conflicts.length === 1 && Boolean(conflicts[0].stripeCheckoutSessionId) && matchesStripeCheckoutQuote(conflicts[0], quote);
}

async function saveData(data: ProductData) {
  await ensureDir(productDir());
  await atomicWriteJson(productFile(), data);
}

let editQueue = Promise.resolve();

/** Read the existing store without running seed or repair writes. */
export async function readPersistedProductSnapshot(): Promise<ProductData> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  const raw = await readText(productFile());
  let data: ProductData;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("Stored product snapshot is unreadable");
  }
  if (data?.version !== 1 || !Array.isArray(data.users) || !Array.isArray(data.sessions) || !Array.isArray(data.courses)) {
    throw new Error("Stored product snapshot is incomplete");
  }
  await hydrateOrmFromSql(data as unknown as Record<string, unknown>, { query });
  return data;
}

export async function readProductAggregate({ defaultMissingCategories = true }: ProductReadOptions = {}) {
  const current = await readJson<ProductData | null>(productFile(), null);
  if (current?.version === 1) {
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
    if (persistenceEnabled()) {
      await hydrateOrmFromSql(current as unknown as Record<string, unknown>, {
        query: async (text, values) => query(text, values),
      });
    }
    return current;
  }
  const seeded = defaultData();
  await saveData(seeded);
  return seeded;
}

export async function ensureProductData(options?: ProductReadOptions) {
  const current = await readProductAggregate(options);
  await applyDataMigrations(current);
  ensureNotificationTemplatesInData(current);
  bindLegacyEntitlements(current);
  return current;
}

export async function persistDataMigrations() {
  return editData((data) => applyDataMigrations(data));
}

export async function persistCatalogueMigrations() {
  return persistDataMigrations();
}

function preferredCourseMode(user: ProductUser | undefined, courseId: string, context: CourseLearningModeContext, record?: ProductStudyRecord) {
  const choices = user?.courseLearningModePreferences;
  const scoped = choices && Object.hasOwn(choices, courseId) ? choices[courseId]?.[context] : undefined;
  // Older bookmark writes could overwrite the User preference after an explicit Study selection.
  if (context === "entitled" && isCourseLearningMode(record?.selectedMode)) return record.selectedMode;
  return isCourseLearningMode(scoped) ? scoped : null;
}

export async function getCourseLearningModeSelection(userId: string, courseId: string): Promise<CourseLearningModeSelection> {
  const verified = await verifyStudyCourseForRender(courseId, userId);
  const data = await ensureProductData();
  const user = data.users.find(item => item.id === userId && item.status === "active");
  const course = studyCourseById(data, courseId, verified);
  if (!user || !course) return { mode: null, preferredMode: null };
  const entitled = Boolean(activeLearningEntitlement(data, userId, course.id));
  const record = entitled ? studyHistoryFor(data, userId, course).record : undefined;
  const preferredMode = preferredCourseMode(user, courseId, entitled ? "entitled" : "preview", record);
  return { preferredMode, mode: preferredMode || (isCourseLearningMode(record?.currentMode) ? record.currentMode : null) };
}

export async function getCourseLearningMode(userId: string, courseId: string): Promise<CourseLearningMode | null> {
  return (await getCourseLearningModeSelection(userId, courseId)).mode;
}

export async function saveCourseLearningMode(userId: string, courseId: string, mode: unknown, lessonId?: string, expectedContext?: CourseLearningModeContext, intent?: "entry", requestedLanguage?: "en-GB" | "zh-CN"): Promise<CourseLearningModeResult> {
  if (!isCourseLearningMode(mode)) throw new CourseLearningModeError("invalid");
  if (intent !== undefined && (intent !== "entry" || !lessonId)) throw new CourseLearningModeError("invalid");
  if (expectedContext !== undefined && !isCourseLearningModeContext(expectedContext)) throw new CourseLearningModeError("invalid");
  if (lessonId !== undefined && (typeof lessonId !== "string" || !lessonId.trim() || lessonId.length > 200)) throw new CourseLearningModeError("invalid");
  const verified = await verifyStudyCourse(courseId, userId);
  return editData(data => {
    const user = data.users.find(item => item.id === userId && item.status === "active");
    if (!user) throw new CourseLearningModeError("unauthorised");
    const course = studyCourseById(data, courseId, verified);
    if (!course) throw new CourseLearningModeError("notFound");
    const entitled = Boolean(activeLearningEntitlement(data, userId, course.id));
    const accessContext = entitled ? "entitled" : "preview";
    if (expectedContext !== undefined && expectedContext !== accessContext) throw new CourseLearningModeError("access_changed");
    const history = studyHistoryFor(data, userId, course);
    const record = entitled ? history.record : undefined;
    let position: CourseLearningModeResult["position"];
    if (lessonId !== undefined) {
      const lessons = course.sections.flatMap(section => section.lessons);
      const preview = publicFirstLesson(course);
      if (!lessons.some(lesson => lesson.id === lessonId) || !entitled && preview?.id !== lessonId) throw new CourseLearningModeError("notFound");
      const contentLanguage = requestedLanguage || user.locale || course.defaultContentLanguage;
      const localizedPreview = preview ? lessonForLanguage(preview, contentLanguage || "", course.defaultContentLanguage) : null;
      const accessiblePoints = courseKnowledgePoints(course, mode, contentLanguage).filter(point => {
        if (entitled) return true;
        if (!preview || point.lessonId !== preview.id) return false;
        if (mode === "text") return !point.contentId || textLessonPreviewPolicy(localizedPreview?.contents || [], localizedPreview?.preview).points[point.contentId] !== "locked";
        const content = localizedPreview?.contents?.find(content => content.id === point.contentId);
        return Boolean(content && previewVideoAllowed(content, lessonPreviewLimit(localizedPreview?.preview)));
      });
      const events = entitled ? history.events : [];
      if (intent === "entry") position = accessiblePoints.find(point => point.lessonId === lessonId) || accessiblePoints[0] || null;
      else {
        const cursor = localizedStudyPosition(course, record, events, mode, contentLanguage);
        const localizedRecord = record ? { ...record, knowledgePositions: { [mode]: cursor } } : undefined;
        position = courseModePosition({ course, mode, userId, record: localizedRecord, events, fallbackLessonId: lessonId, accessiblePoints, language: contentLanguage });
      }
      if (intent === "entry" && !position) throw new CourseLearningModeError("invalid");
    }
    const previous = user.courseLearningModePreferences;
    const scoped = previous && Object.hasOwn(previous, course.id) ? previous[course.id] : {};
    user.courseLearningModePreferences = { ...previous, [course.id]: { ...scoped, [accessContext]: mode } };
    if (record) {
      const index = data.studyRecords.findIndex(item => item.id === record.id);
      if (index >= 0) data.studyRecords[index] = record;
      record.selectedMode = mode;
      record.currentMode = mode;
      record.updatedAt = now();
    }
    return { courseId: course.id, mode, ...(lessonId !== undefined ? { position } : {}) };
  });
}

async function withProductFileLock<T>(fn: () => Promise<T>): Promise<T> {
  // D1 ARCH-01: serialize writers across processes; re-read inside the lock.
  await ensureDir(productDir());
  const started = Date.now();
  while (true) {
    try {
      const handle = await openFile(productLock(), fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY);
      try {
        return await fn();
      } finally {
        await handle.close();
        await unlink(productLock()).catch(() => undefined);
      }
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: string }).code : undefined;
      if (code !== "EEXIST") throw error;
      if (Date.now() - started > 8000) throw new Error("Could not lock product data.");
      await new Promise((resolve) => setTimeout(resolve, 15 + Math.floor(Math.random() * 40)));
    }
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

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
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
  if (!stored) return false;
  const [, salt, value] = stored.split("$");
  if (!salt || !value) return false;
  const actual = await scrypt(password, salt, 64) as Buffer;
  const expected = Buffer.from(value, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function publicUser(user: ProductUser) {
  return { id: user.id, email: user.email, nickname: user.nickname, locale: user.locale, role: user.role || "student", status: user.status, emailVerifiedAt: user.emailVerifiedAt, country: user.country || null, ageRange: user.ageRange || null, education: user.education || null, areasOfInterest: user.areasOfInterest || [] };
}

export function isOperator(user: ProductUser) {
  return canOperateBackoffice(user);
}

export async function getUserById(userId: string) {
  const data = await ensureProductData();
  return data.users.find((user) => user.id === userId) || null;
}

export async function saveTutorFeedbackPreference(userId: string, enabled: boolean) {
  return editData(data => {
    const user = data.users.find(item => item.id === userId && item.status === "active" && !item.deactivatedAt);
    if (!user) return false;
    user.tutorFeedbackEnabled = enabled;
    return true;
  });
}

export async function getActiveUserByEmail(emailValue: string) {
  const email = emailValue.trim().toLowerCase();
  if (!/^\S+@\S+\.\S+$/.test(email)) return null;
  const data = await ensureProductData();
  return data.users.find((user) => user.email === email && user.status === "active") || null;
}

export async function getPortalContent(): Promise<PortalContent> {
  return withSharedBannerImages(withCurrentBannerDefaults((await ensureProductData()).portalContent || defaultPortalContent));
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
  const data = await ensureProductData();
  return data.users.some((user) => user.email === email && ["pending", "active"].includes(user.status));
}

export async function getEmailAuthState(emailValue: string) {
  const email = normaliseEmail(emailValue);
  if (!isBusinessEmail(email)) return { exists: false, pending: false, retryAfter: 0 };
  const data = await ensureProductData();
  const user = data.users.find((item) => item.email === email && ["pending", "active"].includes(item.status));
  return { exists: Boolean(user), pending: user?.status === "pending" || (Boolean(user) && !user?.emailVerifiedAt), retryAfter: user?.status === "pending" ? verificationRetryAfter(data, user.id) : 0 };
}

export async function registerUserAttempt(input: { email: string; password: string; locale?: Locale; nickname?: string; role?: ProductUser["role"] }) {
  const email = normaliseEmail(input.email);
  if (!isBusinessEmail(email)) throw new Error("Enter a valid email address. Use letters, numbers, dots, underscores, hyphens and one @ only.");
  if (input.password.length < 8) throw new Error("Password must contain at least 8 characters.");
  if (input.nickname === undefined) throw new Error("Name is required.");
  const nickname = validateNickname(input.nickname);
  const role = input.role === "operator" || input.role === "teacher" ? input.role : "student";
  return editData(async (data) => {
    const existing = data.users.find((user) => user.email === email);
    if (existing) return { user: { ...existing, email: existing.email || email }, created: false };
    const user: ProductUser = {
      id: id("user"),
      email,
      passwordHash: await passwordHash(input.password),
      nickname,
      locale: input.locale === "zh-CN" ? "zh-CN" : "en-GB",
      role,
      status: "pending",
      emailVerifiedAt: null,
      createdAt: now(),
    };
    data.users.push(user);
    return { user: { ...user, email }, created: true };
  });
}

export async function registerUser(input: { email: string; password: string; locale?: Locale; nickname?: string; role?: ProductUser["role"] }) {
  return (await registerUserAttempt({ ...input, nickname: input.nickname ?? "Learner" })).user;
}

export async function getOrCreateSocialUser(input: SocialUserInput) {
  const email = input.provider === "wechat" ? null : input.email?.trim().toLowerCase() || null;
  if (input.provider === "google" && (!email || !/^\S+@\S+\.\S+$/.test(email))) throw new Error("The provider did not return a usable email address.");
  return editData(async (data) => {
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
      if (user.status === "disabled" || user.deactivatedAt) throw new ProductAuthError("account_disabled", "This account has been disabled.");
      if (user.status !== "active") throw new ProductAuthError("account_unavailable", "This account is not available.");
      if (input.provider === "wechat" && user.email?.startsWith("wechat-") && user.email.endsWith("@local.invalid")) {
        user.email = null;
        user.emailVerifiedAt = null;
      }
      // PRD 5.2: a primary email corrected by staff is never replaced by a later Google profile email.
      if (email && user.email !== email && !user.emailChange && !data.users.some((item) => item.id !== user.id && item.email === email)) user.email = email;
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
  });
}

// Binds a social provider identity to an existing email-and-password account.
// Only allowed when the signed-in user's email matches the verified provider
// email, so a provider login can never take over another account.
export async function linkSocialProvider(input: { userId: string; provider: "google" | "wechat"; providerSubject: string; email: string }) {
  const email = input.email.trim().toLowerCase();
  return editData(async (data) => {
    const user = data.users.find((item) => item.id === input.userId);
    if (!user || user.status !== "active" || !user.emailVerifiedAt) throw new ProductAuthError("account_unavailable", "This account is not available.");
    if (user.email !== email) throw new ProductAuthError("account_conflict", "The provider email does not match the signed-in account.");
    const existing = data.accounts.find((item) => item.provider === input.provider && item.providerSubject === input.providerSubject);
    if (existing) {
      if (existing.userId === input.userId) return user;
      throw new ProductAuthError("account_conflict", `This ${input.provider === "google" ? "Google" : "WeChat"} identity is already linked to another Learning Guide account.`);
    }
    data.accounts.push({ id: id("account"), userId: user.id, provider: input.provider, providerSubject: input.providerSubject, createdAt: now() });
    return user;
  });
}

export async function socialProvidersForUser(userId: string): Promise<Array<"google" | "wechat">> {
  const data = await ensureProductData();
  return data.accounts.filter((item) => item.userId === userId).map((item) => item.provider);
}

function tokenExpiry(hours: number) {
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

async function issueToken(collection: "verificationTokens" | "passwordResetTokens", userId: string, enforceCooldown = false) {
  const rawToken = randomBytes(32).toString("base64url");
  await editData((data) => {
    const issuedAt = now();
    const latest = data[collection].find((item) => item.userId === userId);
    if (enforceCooldown && latest && Date.now() - new Date(latest.createdAt).getTime() < 60_000) {
      throw new Error("Please wait before requesting another verification email.");
    }
    for (const item of data[collection]) {
      if (item.userId === userId && !item.usedAt) item.usedAt = issuedAt;
    }
    data[collection].unshift({ id: id(collection === "verificationTokens" ? "verify" : "reset"), userId, tokenHash: hashToken(rawToken), expiresAt: tokenExpiry(collection === "verificationTokens" ? 24 : 1), usedAt: null, createdAt: issuedAt });
  });
  return rawToken;
}

function verificationRetryAfter(data: ProductData, userId: string) {
  const latest = data.verificationTokens.find((item) => item.userId === userId);
  if (!latest) return 0;
  return Math.max(0, Math.ceil((Date.parse(latest.createdAt) + 60_000 - Date.now()) / 1000));
}

function verificationDailyCount(data: ProductData, userId: string) {
  const since = Date.now() - 24 * 60 * 60 * 1000;
  return data.verificationTokens.filter((item) => item.userId === userId && new Date(item.createdAt).getTime() >= since).length;
}

/** A single-use password reset (or first-password) token for one learner, minted for a Backoffice request (PRD 5.3). */
export async function issuePasswordResetToken(userId: string) {
  return issueToken("passwordResetTokens", userId, true);
}

// Reserve an attempt before SMTP so concurrent requests share the cooldown. A
// reservation has no redeemable hash until the mail provider accepts the send.
async function createVerificationAttempt(userId: string, enforceCooldown: boolean, recipient?: string) {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const reservationId = id("verify");
  const previousIds = await editData(data => {
    if (recipient !== undefined) {
      const owner = data.users.find(user => user.id === userId);
      if (!owner || owner.email !== recipient || owner.emailVerifiedAt || owner.deactivatedAt) {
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
    await editData(data => {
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
  const data = await ensureProductData();
  const user = data.users.find(item => item.email === email && item.status === "pending");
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

export async function verifyEmailToken(rawToken: string) {
  return editData((data) => {
    const token = data.verificationTokens.find((item) => item.tokenHash === hashToken(rawToken) && !item.usedAt && new Date(item.expiresAt) > new Date());
    if (!token) throw new Error("This verification link is invalid or has expired.");
    const user = data.users.find((item) => item.id === token.userId);
    if (!user) throw new Error("User not found.");
    token.usedAt = now();
    user.emailVerifiedAt = now();
    user.emailExemption = null;
    user.status = "active";
    for (const item of data.verificationTokens) {
      if (item.userId === user.id && !item.usedAt) item.usedAt = token.usedAt;
    }
    if (!data.notifications.some((item) => item.userId === user.id && item.title === "Welcome to Learning Guide")) {
      data.notifications.unshift({ id: id("notification"), userId: user.id, title: "Welcome to Learning Guide", body: "Your account is ready. Start with the public lesson or activate the trial.", readAt: null, createdAt: now() });
    }
    return user;
  });
}

export async function requestPasswordReset(emailValue: string, enforceCooldown = false) {
  const email = emailValue.trim().toLowerCase();
  const data = await ensureProductData();
  // A Google-created account has no password initially. Its verified provider
  // email is sufficient to request a reset and establish email/password login.
  // A pending account is included too: the reset link only goes to the mailbox
  // itself, so completing it proves ownership and activates the account. Without
  // this, a learner who never opened the activation mail gets a 200 and no email.
  const user = data.users.find((item) => item.email === email && (item.status === "active" || item.status === "pending") && !item.deactivatedAt);
  if (!user?.email) return { accepted: true, token: null };
  try {
    return { accepted: true, token: await issueToken("passwordResetTokens", user.id, enforceCooldown) };
  } catch (error) {
    if (enforceCooldown && error instanceof Error && error.message === "Please wait before requesting another verification email.") return { accepted: true, token: null };
    throw error;
  }
}

export async function resetPassword(rawToken: string, newPassword: string) {
  if (newPassword.length < 8) throw new Error("Password must contain at least 8 characters.");
  return editData(async (data) => {
    const token = data.passwordResetTokens.find((item) => item.tokenHash === hashToken(rawToken) && !item.usedAt && new Date(item.expiresAt) > new Date());
    if (!token) throw new Error("This password reset link is invalid or has expired.");
    const user = data.users.find((item) => item.id === token.userId);
    if (!user) throw new Error("User not found.");
    token.usedAt = now();
    user.passwordHash = await passwordHash(newPassword);
    // Opening the reset link proves control of the mailbox, so a pending
    // account becomes active instead of staying unusable after the reset.
    if (!user.emailVerifiedAt) user.emailVerifiedAt = now();
    if (user.status === "pending") user.status = "active";
    data.sessions = data.sessions.filter((session) => session.userId !== user.id);
    return user;
  });
}

export async function updateUserProfile(input: { userId: string; nickname: string; locale: Locale; country?: string | null; ageRange?: string | null; education?: string | null; areasOfInterest?: string[]; currentPassword?: string; newPassword?: string }) {
  return editData(async (data) => {
    const user = data.users.find((item) => item.id === input.userId);
    if (!user) throw new Error("User not found.");
    user.nickname = validateNickname(input.nickname.trim());
    user.locale = input.locale;
    user.country = input.country?.trim() || null;
    user.ageRange = input.ageRange?.trim() || null;
    user.education = input.education?.trim() || null;
    user.areasOfInterest = [...new Set((input.areasOfInterest || []).map((item) => item.trim()).filter(Boolean))].slice(0, 5);
    if (input.newPassword !== undefined && input.newPassword !== "") {
      if (input.newPassword.length < 8) throw new ProfileError("NEW_PASSWORD_TOO_SHORT", "New password must contain at least 8 characters.");
      if (!input.currentPassword || !(await passwordMatches(input.currentPassword, user.passwordHash))) throw new ProfileError("CURRENT_PASSWORD_INCORRECT", "Current password is incorrect.");
      user.passwordHash = await passwordHash(input.newPassword);
      data.sessions = data.sessions.filter((session) => session.userId !== user.id);
    }
    return user;
  });
}

export async function saveUserAvatar(userId: string, buffer: Buffer, contentType: "image/jpeg" | "image/png" | "image/webp") {
  const extension = contentType === "image/jpeg" ? "jpg" : contentType === "image/png" ? "png" : "webp";
  const avatarPath = `avatars/${userId}.${extension}`;
  const user = await getUserById(userId);
  if (!user) throw new Error("User not found.");
  if (user.avatarPath && user.avatarPath !== avatarPath) await removeDir(path.join(productDir(), user.avatarPath));
  await writeBinary(path.join(productDir(), avatarPath), buffer);
  return editData((data) => {
    const current = data.users.find((item) => item.id === userId);
    if (!current) throw new Error("User not found.");
    current.avatarPath = avatarPath;
    current.avatarContentType = contentType;
    return current;
  });
}

export async function removeUserAvatar(userId: string) {
  const user = await getUserById(userId);
  if (!user) throw new Error("User not found.");
  if (user.avatarPath) await removeDir(path.join(productDir(), user.avatarPath));
  return editData((data) => {
    const current = data.users.find((item) => item.id === userId);
    if (!current) throw new Error("User not found.");
    current.avatarPath = null;
    current.avatarContentType = null;
    return current;
  });
}

export async function getUserAvatar(userId: string) {
  const user = await getUserById(userId);
  if (!user?.avatarPath || !user.avatarContentType) return null;
  try { return { buffer: await readBinary(path.join(productDir(), user.avatarPath)), contentType: user.avatarContentType }; } catch { return null; }
}

export async function authenticateUser(emailValue: string, password: string) {
  if (!isBusinessEmail(emailValue)) throw new Error("Enter a valid email address.");
  const data = await ensureProductData();
  const user = data.users.find((item) => item.email === normaliseEmail(emailValue));
  if (!user || !(await passwordMatches(password, user.passwordHash))) throw new Error("Email or password is incorrect.");
  if (user.deactivatedAt) throw new Error("This account is not available.");
  if (user.status === "pending" || !user.emailVerifiedAt) throw new Error("Verify your email address before signing in.");
  if (user.status !== "active") throw new Error("This account is not available.");
  return user;
}

export async function createSession(userId: string, options?: {
  replaceExisting?: boolean | "preserve-other-device-type";
  maxAgeSeconds?: number;
  device?: LoginDevice;
  browserDevice?: LoginDeviceLabels;
}) {
  const token = randomBytes(32).toString("base64url");
  const createdAt = now();
  const expiresAt = options?.maxAgeSeconds !== undefined
    ? new Date(Date.parse(createdAt) + Math.max(1, options.maxAgeSeconds) * 1000).toISOString()
    : addMonths(createdAt, 1);
  const primary = mergeLoginDeviceLabels(options?.device, undefined);
  const display = mergeLoginDeviceLabels(primary, options?.browserDevice);
  const session: ProductSession = {
    id: id("session"), tokenHash: hashToken(token), userId, expiresAt, createdAt, device: options?.device,
    // Browser-reported labels only fill the display. Replacement still uses the request-derived device.
    ...(!sameLoginDeviceLabels(primary, display) ? { browserDevice: display } : {}),
  };
  await editData((data) => {
    const at = Date.now();
    data.sessions = data.sessions.filter((item) => {
      if (!activeSessionAt(item, at)) return false;
      if (!options?.replaceExisting || item.userId !== userId) return true;
      if (options.replaceExisting === true) return false;
      const incomingType = options.device?.type;
      const existingType = item.device?.type;
      return Boolean(incomingType && existingType && incomingType !== existingType);
    });
    data.sessions.push(session);
  });
  return { token, expiresAt: session.expiresAt };
}

function activeSessionAt(session: ProductSession, at: number) {
  return Date.parse(session.expiresAt) > at;
}

function sessionForToken(data: ProductData, token: string, at: number) {
  const tokenHash = hashToken(token);
  return data.sessions.find(item => item.tokenHash === tokenHash && activeSessionAt(item, at));
}

function sessionUser(data: ProductData, session: ProductSession | undefined, allowEmailBinding = false) {
  if (!session) return null;
  return data.users.find((user) => user.id === session.userId && user.status === "active" && !user.deactivatedAt && ((Boolean(user.email) && Boolean(user.emailVerifiedAt)) || (allowEmailBinding && data.accounts.some((account) => account.userId === user.id && account.provider === "wechat")))) || null;
}

export async function getUserBySessionToken(token: string | undefined, allowEmailBinding = false, readData = ensureProductData) {
  if (!token) return null;
  const data = await readData();
  return sessionUser(data, sessionForToken(data, token, Date.now()), allowEmailBinding);
}

function loginDeviceProof(token: string) {
  // This receipt is scoped to display completion and never used to authenticate.
  return createHash("sha256").update("portal-login-device\0").update(token).digest("base64url");
}

export async function getPortalSessionByToken(token: string | undefined) {
  if (!token) return null;
  const data = await ensureProductData();
  const session = sessionForToken(data, token, Date.now());
  const user = sessionUser(data, session);
  if (!user || !session) return null;
  const labels = mergeLoginDeviceLabels(session.device, session.browserDevice);
  const deviceCompletion = hasMissingLoginDeviceLabels(labels) ? { proof: loginDeviceProof(token), labels } : undefined;
  return { user, deviceCompletion };
}

export async function completePortalSessionDevice(token: string | undefined, proof: string, browserDevice: LoginDeviceLabels) {
  if (!token || proof !== loginDeviceProof(token)) return false;
  const invalidSession = Symbol();
  const unchanged = Symbol();
  try {
    await editData(data => {
      const session = sessionForToken(data, token, Date.now());
      if (!session || !sessionUser(data, session)) throw invalidSession;
      const current = mergeLoginDeviceLabels(session.device, session.browserDevice);
      const labels = mergeLoginDeviceLabels(current, browserDevice);
      // Abort the transaction on retries and conflicts to avoid rewriting rows.
      if (sameLoginDeviceLabels(current, labels)) throw unchanged;
      session.browserDevice = labels;
    });
    return true;
  } catch (error) {
    if (error === invalidSession) return false;
    if (error === unchanged) return true;
    throw error;
  }
}

export async function getSettingsAccountBySessionToken(token: string | undefined, currentBrowser?: LoginDeviceLabels) {
  if (!token) return null;
  const data = await ensureProductData();
  const at = Date.now();
  const current = sessionForToken(data, token, at);
  const user = sessionUser(data, current);
  if (!user) return null;
  const sessions = data.sessions
    .filter(session => session.userId === user.id && activeSessionAt(session, at))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const devices = sessions.map((session): LoginDevice => {
    const { device, browserDevice } = session;
    const saved = mergeLoginDeviceLabels(device, browserDevice);
    const labels = session === current ? mergeLoginDeviceLabels(saved, currentBrowser) : saved;
    return { ...labels, countryCode: device?.countryCode ?? null };
  });
  return { user, devices, currentDeviceIndex: sessions.findIndex(session => session === current) };
}

export async function issueEmailBinding(userId: string, emailValue: string) {
  const email = emailValue.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new Error("invalid_email");
  return editData(data => {
    const user = data.users.find(user => user.id === userId && user.status === "active");
    if (!user || !data.accounts.some(account => account.userId === userId && account.provider === "wechat")) throw new Error("unauthorised");
    if (user.email && user.emailVerifiedAt) throw new Error("already_bound");
    const accounts = data.accounts.filter(account => account.userId === userId);
    if (accounts.length !== 1 || accounts[0].provider !== "wechat" || user.passwordHash || user.role !== "student") throw new Error("account_unavailable");
    const targets = data.users.filter(other => other.id !== userId && other.email?.toLowerCase() === email);
    if (targets.length > 1) throw new Error("account_conflict");
    const target = targets[0];
    if (target && (target.status !== "active" || !target.emailVerifiedAt || target.role !== "student")) throw new Error("account_unavailable");
    const latest = data.emailBindingTokens.find(token => token.userId === userId);
    if (latest && Date.now() - new Date(latest.createdAt).getTime() < 60_000) throw new Error("cooldown");
    const rawToken = randomBytes(32).toString("base64url");
    // Remove superseded links so they cannot be mistaken for successful replays.
    data.emailBindingTokens = data.emailBindingTokens.filter(token => token.userId !== userId);
    data.emailBindingTokens.unshift({ id: id("binding"), userId, email, accountId: accounts[0].id, targetUserId: target?.id || null, tokenHash: hashToken(rawToken), expiresAt: tokenExpiry(24), createdAt: now(), usedAt: null });
    return { token: rawToken, email };
  });
}

export async function getPendingEmailBinding(userId: string) {
  const data = await ensureProductData();
  const token = data.emailBindingTokens.find(item => item.userId === userId && !item.usedAt);
  if (!token) return null;
  const elapsedSeconds = Math.floor((Date.now() - new Date(token.createdAt).getTime()) / 1000);
  return { email: token.email, retryAfter: Math.max(0, 60 - elapsedSeconds) };
}

export async function confirmEmailBinding(rawToken: string, options: { confirmed?: boolean; sessionToken?: string } = {}): Promise<EmailBindingResult> {
  if (options.confirmed !== true) throw new Error("confirmation_required");
  return editData(async data => {
    const token = data.emailBindingTokens.find(token => token.tokenHash === hashToken(rawToken));
    if (!token) throw new Error("invalid_link");
    const session = options.sessionToken ? data.sessions.find(item => item.tokenHash === hashToken(options.sessionToken!) && new Date(item.expiresAt) > new Date()) : undefined;
    if (token.usedAt && token.completedUserId) {
      const completed = data.users.find(user => user.id === token.completedUserId && user.status === "active" && user.email === token.email && user.emailVerifiedAt);
      if (!completed) throw new Error("invalid_link");
      return { userId: completed.id, alreadyBound: true, merged: completed.id !== token.userId, sameUser: session?.userId === completed.id };
    }
    if (token.usedAt || new Date(token.expiresAt) <= new Date()) throw new Error("invalid_link");
    const user = data.users.find(user => user.id === token.userId && user.status === "active");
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
      if (target.status !== "active" || !target.emailVerifiedAt || target.role !== "student") throw new Error("account_unavailable");
      if (data.accounts.some(other => other.userId === target.id && other.provider === "wechat")) throw new Error("account_conflict");
      const history = [data.quotes, data.orders, data.subscriptions, data.entitlements, data.studyRecords, data.studyEvents, data.conversations];
      if (history.some(rows => rows.some(row => row.userId === user.id))
        || Object.keys(user.courseLearningModes || {}).length
        || Object.keys(user.courseLearningModePreferences || {}).length
        || data.courses.some(course => course.authorIds?.includes(user.id))
        || data.authoringActivities?.some(row => row.actorId === user.id || row.targetUserId === user.id)
        || data.notifications.some(row => row.userId === user.id && row.title !== "Welcome to Learning Guide")
        || await hasIndependentEmailBindingHistory(user.id, data.courses.map(course => course.id))) throw new Error("source_has_history");
      account.userId = target.id;
      user.status = "disabled";
      user.mergedIntoUserId = target.id;
      user.mergedAt = now();
      data.sessions = data.sessions.filter(item => item.userId !== user.id);
      data.verificationTokens = data.verificationTokens.filter(item => item.userId !== user.id);
      data.passwordResetTokens = data.passwordResetTokens.filter(item => item.userId !== user.id);
      data.emailBindingTokens = data.emailBindingTokens.filter(item => item.userId !== user.id || item.id === token.id);
      data.notifications = data.notifications.filter(item => item.userId !== user.id);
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
  });
}

export async function deleteSession(token: string | undefined) {
  if (!token) return;
  await editData((data) => { data.sessions = data.sessions.filter((item) => item.tokenHash !== hashToken(token)); });
}

/**
 * With the Admin projection switched on, catalogue and detail reads may come from
 * the read-only mirror (§4.5 of the Sandbox plan). Every other environment keeps
 * reading only local rows, so `PORTAL_COURSE_SOURCE` unset is byte-for-byte today's
 * behaviour. Mirrored rows are never exposed when the source is `store`.
 */
export function learnerCourses(courses: ProductCourse[], adminMode = adminCatalogueEnabled(), includeHidden = false) {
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
    ? Boolean(course.adminCourseId) && (includeHidden || !course.adminHidden)
    : !shadowed.has(course.slug) && !shadowed.has(course.id)));
}

function publishedCourseById(data: ProductData, courseId: string, includeHidden = false) {
  // Only route lookups accept a slug. Access, progress and bookmarks require a
  // canonical ID, even when that slug points at a valid but different course.
  return learnerCourses(data.courses, adminCatalogueEnabled(), includeHidden).find(course => course.id === courseId && course.status === "published");
}

// An open tab can outlive a publication or trial. Check only its Admin UUID
// outside the write lock, then recheck the mirror in the caller's snapshot.
async function verifyStudyCourse(courseId: string, userId: string) {
  if (!adminCatalogueEnabled()) return "local" as const;
  const before = await ensureProductData();
  const course = publishedCourseById(before, courseId, true);
  if (!course) return null;
  if (course.origin !== "admin") return "local" as const;
  if (!course.adminCourseId || course.adminHidden && !canAccessHiddenCourse(before, userId, course)) return null;
  try {
    const detail = await getAdminCourse(course.adminCourseId, Boolean(course.adminHidden));
    if (!Array.isArray(detail.sections)) return null;
    return { course: toProductCourseDetail(detail, now(), course), revision: before.adminCatalogueSnapshot?.revision };
  } catch {
    return null;
  }
}

// Only reads within one server render share verification. Writes always recheck.
const verifyStudyCourseForRender = cache(verifyStudyCourse);

function studyCourseById(data: ProductData, courseId: string, verified: Awaited<ReturnType<typeof verifyStudyCourse>>) {
  const current = publishedCourseById(data, courseId, true);
  if (!current || !verified) return undefined;
  if (verified === "local") return current.origin === "admin" ? undefined : current;
  const live = verified.course;
  if (current.origin !== "admin" || current.adminCourseId !== live.adminCourseId || current.id !== live.id
    || Boolean(current.adminHidden) !== Boolean(live.adminHidden)
    || data.adminCatalogueSnapshot?.revision !== verified.revision || current.slug !== live.slug
    || current.category !== live.category || Boolean(current.categoryUnmapped) !== Boolean(live.categoryUnmapped)) return undefined;
  return live;
}

export function findVisibleCourse(courses: ProductCourse[], slugOrId: string, adminMode: boolean, includeHidden = false) {
  const visible = learnerCourses(courses, adminMode, includeHidden);
  const exact = visible.find(course => course.id === slugOrId);
  if (exact) return exact;
  const aliases = visible.filter(course => course.slug === slugOrId);
  const published = aliases.filter(course => course.status === "published");
  if (published.length > 1) return null;
  return published[0] ?? aliases[0] ?? null;
}

async function ensureCourseSourceSynced() {
  if (!adminCatalogueEnabled()) return true;
  const { syncCourseSource } = await import("./courseSource");
  return syncCourseSource();
}

async function ensureCourseSourceFresh(slugOrId: string) {
  if (!adminCatalogueEnabled()) return true;
  const { refreshCourseSource } = await import("./courseSource");
  return refreshCourseSource(slugOrId);
}

export async function listPublishedCourses() {
  const adminMode = adminCatalogueEnabled();
  if (adminMode) await ensureCourseSourceSynced();
  const data = await ensureProductData();
  return learnerCourses(data.courses, adminMode).filter(course => course.status === "published");
}

export async function listPreviewCourseRecommendations(course: Pick<ProductCourse, "id" | "categoryId" | "category">) {
  const sameCategory: ProductCourse[] = [];
  const otherCategories: ProductCourse[] = [];
  for (const candidate of await listPublishedCourses()) {
    if (candidate.id === course.id) continue;
    const matchesCategory = course.categoryId && candidate.categoryId
      ? candidate.categoryId === course.categoryId
      : Boolean(course.category) && candidate.category === course.category;
    (matchesCategory ? sameCategory : otherCategories).push(candidate);
  }
  return [...sameCategory, ...otherCategories].slice(0, 2);
}

export async function getProductCourse(slug: string, purpose: "catalogue" | "public-lesson" = "catalogue") {
  const adminMode = adminCatalogueEnabled();
  if (adminMode && purpose === "public-lesson") {
    const { readPublicLessonCourse } = await import("./adminCourseMirror");
    return readPublicLessonCourse(slug);
  }
  if (adminMode) await ensureCourseSourceFresh(slug);
  const data = await ensureProductData();
  const course = findVisibleCourse(data.courses, slug, adminMode);
  if (adminMode && course?.origin === "admin" && course.status !== "published") return null;
  return course;
}

/** A known Hidden publication must behave as a missing public course. */
export async function isHiddenAdminCourse(slug: string) {
  if (!adminCatalogueEnabled()) return false;
  const { courses } = await ensureProductData();
  const course = findVisibleCourse(courses, slug, true, true);
  return course?.origin === "admin" && course.status === "published" && course.adminHidden === true;
}

/** Signed-in study may continue on a course that the public catalogue omits. */
export async function getEnrolledCourse(slug: string, userId: string) {
  if (!adminCatalogueEnabled()) return getProductCourse(slug);
  const { refreshCourseIfStale } = await import("./adminCourseMirror");
  const verified = await refreshCourseIfStale(slug, false, userId);
  const data = await ensureProductData();
  const course = findVisibleCourse(data.courses, slug, true, true);
  if (!course || course.origin === "admin" && (!verified || course.status !== "published"
    || course.adminHidden && !canAccessHiddenCourse(data, userId, course))) return null;
  return course;
}

function studyBookmarkRevision(course: ProductCourse, record: ProductStudyRecord | undefined) {
  return Object.values(studyBookmarkSlots(course, record)).flatMap(bookmarks => Object.values(bookmarks))
    .reduce((sum, modes) => sum + Object.values(modes).reduce((total, bookmark) => total + bookmark.revision, 0), 0);
}

/** D1 Course page view: identity, syllabus access, CTA bands, unique-LP progress. */
export async function getCoursePage(slug: string, userId?: string | null, locale?: string): Promise<CoursePage> {
  // Network work happens before any product write lock (Sandbox plan §4.5).
  const adminMode = adminCatalogueEnabled();
  const verified = await ensureCourseSourceFresh(slug);
  if (!userId) {
    const data = await ensureProductData();
    const course = findVisibleCourse(data.courses, slug, adminMode);
    if (!verified && course?.origin === "admin") return emptyFailedCoursePage();
    return buildCoursePage({
      course,
      locale,
      hasLiveEntitlement: false,
      accessEnded: false,
      accessState: "none",
      openedLessonIds: [],
      completedLessonIds: [],
    });
  }

  return editData((data) => {
    const currentTime = new Date();
    data.entitlements.forEach((entitlement) => {
      if (entitlement.state === "active" && new Date(entitlement.validTo) <= currentTime) entitlement.state = "expired";
    });
    data.subscriptions.forEach((subscription) => {
      if (["active", "cancel_at_period_end", "grace"].includes(subscription.state) && new Date(subscription.validTo) <= currentTime) {
        subscription.state = "expired";
      }
    });

    const course = findVisibleCourse(data.courses, slug, adminMode);
    if (!course || (!verified && course.origin === "admin")) return emptyFailedCoursePage();

    const entitlement = activeLearningEntitlement(data, userId, course.id);
    const subscriptions = data.subscriptions.filter((item) => item.userId === userId);
    const accessState = accessStateFromSubscriptions(subscriptions);
    const history = studyHistoryFor(data, userId, course);
    const courseEvents = history.events;
    const openedLessonIds = uniqueOpenedLearningPointIds(courseEvents);
    const completedLessonIds = [...new Set(courseEvents.filter((event) => event.event === "complete").map((event) => event.lessonId))];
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
    const record = history.record;
    const preferredMode = preferredCourseMode(data.users.find(user => user.id === userId), course.id, entitlement ? "entitled" : "preview", record);
    const modesByLesson = new Map(course.sections.flatMap(section => section.lessons.map(lesson => [lesson.id, localizedLessonModes(lesson, locale, course.defaultContentLanguage)] as const)));
    const snapshot = lessonBookmarkSnapshot(course, record, locale, true);
    const continuable = new Set(Object.entries(snapshot.bookmarks).filter(([lessonId, modes]) =>
      !completedLessonIds.includes(lessonId) && Object.values(modes).some(bookmark =>
        (!preferredMode || bookmark.mode === availableLessonMode(modesByLesson.get(lessonId), preferredMode))
        && bookmark.contentVersion === snapshot.versions[lessonId]?.[bookmark.mode])).map(([lessonId]) => lessonId));
    const actionLessonId = !entitlement ? page.actionLessonId : page.pageState === "available" ? record?.currentLessonId || course.sections.flatMap(section => section.lessons)[0]?.id || null : null;
    const bookmarkRevision = studyBookmarkRevision(course, record);
    return { ...page, bookmarkRevision, preferredMode, syllabus: page.syllabus.map(lesson => lesson.access !== "entitled" ? lesson : completedLessonIds.includes(lesson.lessonId)
      ? { ...lesson, completed: true } : continuable.has(lesson.lessonId) ? { ...lesson, continuable: true } : lesson), progress: 0, actionLessonId };
  });
}

export function publicFirstLesson(course: ProductCourse) {
  if (course.adminHidden) return null;
  const firstLesson = course.sections.flatMap((section) => section.lessons)[0];
  return firstLesson?.isPublic ? firstLesson : null;
}

export async function listPlans(courseId?: string) {
  const data = await ensureProductData();
  const plans = withPlanAiPoints(data.plans).filter((plan) => {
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

function hasHiddenEnrollment(data: ProductData, userId: string, course: ProductCourse) {
  const directGrant = data.entitlements.some(grant => grant.userId === userId &&
    (grant.scope === "course" || grant.scope === undefined && grant.courseId !== "*") &&
    entitlementCoversCourse(grant, course) && grant.state === "active" && Date.parse(grant.validTo) > Date.now());
  if (directGrant) return true;
  const history = studyHistoryFor(data, userId, course);
  return history.events.length > 0 || history.record?.accessContext === "entitled";
}

export function canAccessHiddenCourse(data: ProductData, userId: string, course: ProductCourse) {
  return Boolean(activeGrantForCourse(data, userId, course)) && hasHiddenEnrollment(data, userId, course);
}

function activeLearningEntitlement(data: ProductData, userId: string, courseId: string) {
  const course = publishedCourseById(data, courseId, true);
  return course && (!course.adminHidden || hasHiddenEnrollment(data, userId, course))
    ? activeGrantForCourse(data, userId, course) : null;
}

function activeGrantForCourse(data: ProductData, userId: string, course: AccessCourse, covers = learningGrantCoversCourse) {
  const currentTime = new Date();
  for (const entitlement of data.entitlements) {
    if (entitlement.userId !== userId || entitlement.state !== "active" || !covers(entitlement, course)) continue;
    if (new Date(entitlement.validTo) > currentTime) return entitlement;
    entitlement.state = "expired";
  }
  return null;
}

/** The media proxy must still get the actual bytes from Admin, which checks live status on every range. */
export function hasMirroredMediaGrant(data: ProductData, userId: string, course: AccessCourse & Pick<ProductCourse, "origin" | "adminCourseId" | "adminHidden">) {
  const local = publishedCourseById(data, course.id, true);
  return course.origin === "admin" && local?.origin === "admin" && Boolean(course.adminCourseId)
    && local.adminCourseId === course.adminCourseId
    && (!local.adminHidden && !course.adminHidden || hasHiddenEnrollment(data, userId, local))
    && Boolean(activeGrantForCourse(data, userId, course));
}

/** One verified snapshot for group discovery or the learner's permitted course picker. */
export async function listStudyGroupCourses(entitledUserId?: string) {
  const { data, courses } = await getLearnerCatalogue();
  return courses
    .filter(course => course.status === "published"
      && (entitledUserId === undefined || activeLearningEntitlement(data, entitledUserId, course.id)))
    .map(({ id, title, slug, shortDescription, origin, subtitle, description }) => {
      if (entitledUserId === undefined) return { id, title, slug };
      // Locally authored courses store their introductory copy in subtitle or description.
      const summary = shortDescription?.trim() || (origin === "admin" ? "" : subtitle?.trim() || description?.trim());
      return { id, title, slug, shortDescription: summary || "" };
    });
}

export async function checkEntitlement(userId: string, courseId: string) {
  const verified = await ensureCourseSourceSynced();
  const data = await ensureProductData();
  const entitlement = verified || publishedCourseById(data, courseId, true)?.origin !== "admin"
    ? activeLearningEntitlement(data, userId, courseId) : null;
  if (!entitlement) return { allowed: false, source: null, validTo: null, device: null };
  return { allowed: true, source: entitlement.source, validTo: entitlement.validTo, device: entitlement.device || null };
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
  const current = await ensureProductData();
  const candidate = current.plans.find(item => item.id === planId);
  if (candidate) assertPlanPurchaseAllowed(current, userId, candidate);
  const price = paymentMode() === "stripe" ? await resolveSubscriptionPrice(planId) : undefined;
  return editData((data) => {
    const plan = data.plans.find((item) => item.id === planId);
    if (!plan) throw new Error("Plan not found.");
    if (price) { plan.amountMinor = price.amountMinor; plan.currency = price.currency; }
    const createdAt = now();
    const expiresAt = new Date(Date.now() + QUOTE_MINUTES * 60_000).toISOString();
    if (kind === "trial" && (!plan.trialEligible || plan.device !== "pc")) throw new Error("This plan does not include a trial.");
    assertPlanPurchaseAllowed(data, userId, plan);
    const offer = withPlanAiPoints(data.plans).find(item => item.id === planId)!;
    const quote: ProductQuote = { price, planSnapshot: { ...offer }, id: id("quote"), userId, planId, amountMinor: kind === "trial" ? 0 : plan.amountMinor, currency: plan.currency, kind, expiresAt, createdAt };
    data.quotes.unshift(quote);
    return { quote, plan: offer, resumePending: kind === "purchase" && Boolean(price) && canResumeQuotedCheckout(data, quote, offer) };
  });
}

function upgradeCalculation(data: ProductData, userId: string, subscriptionId: string, allowCanceledRenewal = false) {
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
  const price = await resolveSubscriptionPrice(preliminary.target.id);
  const upgradeCredit = await resolveUpgradeCredit({ sourceOrderId: preliminary.paidOrder.id, subscriptionId: source.stripeSubscriptionId,
    customerId: source.stripeCustomerId, sourcePriceId, paidAmountMinor: preliminary.paidOrder.amountMinor, price });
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

export async function getQuoteForUser(userId: string, quoteId: string) {
  const data = await ensureProductData();
  const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
  if (!quote) return null;
  const stripeOrder = data.orders.find(order => order.userId === userId && order.quoteId === quote.id && order.paymentMode === "stripe");
  const resumable = stripeOrder && ["pending", "paid"].includes(stripeOrder.status)
    && (quote.upgradeProration || quote.upgradeCredit || quote.kind === "purchase" && stripeOrder.stripeCheckoutSessionId);
  if (new Date(quote.expiresAt) <= new Date() && !resumable) return null;
  const plan = quote.planSnapshot || withPlanAiPoints(data.plans).find((item) => item.id === quote.planId);
  const source = quote.kind === "upgrade" ? data.subscriptions.find(item => item.id === quote.sourceSubscriptionId && item.userId === userId) : undefined;
  const sourcePlan = source ? withPlanAiPoints(data.plans).find(item => item.id === source.planId) : undefined;
  const upgradeOrder = quote.upgradeProration || quote.upgradeCredit ? stripeOrder : undefined;
  return plan ? { quote, plan, sourceSubscription: source, sourcePlan, upgradeOrder, purchaseOrder: quote.kind === "purchase" ? stripeOrder : undefined } : null;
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
  const subscription = subscriptionForPlan(userId, targetPlan, "purchase", validFrom, validTo, { stripeSubscriptionId: order.stripeSubscriptionId || null, stripeCustomerId: source.stripeCustomerId || null });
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

function pendingTrialOrder(data: ProductData, userId: string, plan: ProductPlan, paymentMode: "demo" | "stripe", suppliedQuote?: ProductQuote) {
  if (!plan.trialEligible || plan.device !== "pc") throw new Error("This plan does not include a trial.");
  const course = learnerCourses(data.courses).find((item) => item.status === "published" && planCoversCourse(plan, item));
  if (!course) throw new Error("Course is not available.");
  const existing = data.orders.find((item) => item.userId === userId && item.planId === plan.id && item.paymentMode === paymentMode && item.kind === "trial_activation" && ["pending", "paid"].includes(item.status));
  if (existing) return { order: existing, plan };
  if (data.courses.some((item) => item.status === "published" && planCoversCourse(plan, item) && activeEntitlement(data, userId, item.id))) throw new PaymentError("already_subscribed");
  if (data.subscriptions.some((item) => item.userId === userId && item.planId === plan.id && item.source === "trial")) throw new Error("The three-day trial has already been used for this plan.");
  const createdAt = now();
  const quote = suppliedQuote || { id: id("trial_quote"), userId, planId: plan.id, amountMinor: 0, currency: plan.currency, kind: "trial" as const, expiresAt: new Date(Date.now() + QUOTE_MINUTES * 60_000).toISOString(), createdAt };
  if (quote.kind !== "trial") throw new Error("This quote is not a trial quote.");
  if (!suppliedQuote) data.quotes.unshift(quote);
  const order: ProductOrder = { id: id("order"), userId, planId: plan.id, quoteId: quote.id, amountMinor: 0, currency: plan.currency, status: "pending", paymentMode, kind: "trial_activation", price: quote.price, planSnapshot: quote.planSnapshot, stripeCheckoutSessionId: null, stripeSubscriptionId: null, stripePaymentIntentId: null, createdAt };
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

export async function createPendingStripeOrder(userId: string, quoteId: string) {
  return editData((data) => {
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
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
    data.orders.unshift(order);
    return { order, plan };
  });
}

export async function createPendingStripeUpgradeOrderFromQuote(userId: string, quoteId: string) {
  return editData((data) => {
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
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
    const quote = data.quotes.find((item) => item.id === quoteId && item.userId === userId);
    if (!quote || quote.kind !== "trial" || new Date(quote.expiresAt) <= new Date()) throw new Error("This trial quote has expired. Please calculate the price again.");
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

export async function convertStripeTrial(input: { subscriptionId: string; invoiceId: string; amountMinor: number; paymentIntentId?: string | null; paidAt?: string }) {
  return editData((data) => {
    const trial = data.subscriptions.find((item) => item.stripeSubscriptionId === input.subscriptionId && item.source === "trial" && item.state !== "expired");
    if (!trial) return null;
    const plan = data.plans.find((item) => item.id === trial.planId);
    if (!plan) throw new Error("Plan not found.");
    trial.state = "expired";
    const trialEntitlement = data.entitlements.find((item) => entitlementMatchesSubscription(item, trial) && item.state === "active");
    if (trialEntitlement) trialEntitlement.state = "expired";
    const validFrom = now();
    const subscription = subscriptionForPlan(trial.userId, plan, "purchase", validFrom, addMonths(validFrom, plan.termMonths), { stripeSubscriptionId: input.subscriptionId, stripeCustomerId: trial.stripeCustomerId || null, graceEndsAt: null });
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

function stripeInvoiceOrder(data: ProductData, subscription: ProductSubscription, invoiceId: string) {
  const order = data.orders.find(item => item.stripeInvoiceId === invoiceId);
  if (order && (order.paymentMode !== "stripe" || order.userId !== subscription.userId
    || (order.stripeSubscriptionId && order.stripeSubscriptionId !== subscription.stripeSubscriptionId))) {
    throw new Error("Invoice order identity mismatch.");
  }
  return order;
}

type StripeRenewalFailure = { invoiceId: string; amountDueMinor?: number; currency?: string; paymentIntentId?: string | null };

function recordFailedStripeRenewal(data: ProductData, subscription: ProductSubscription, failure: StripeRenewalFailure) {
  const existing = stripeInvoiceOrder(data, subscription, failure.invoiceId);
  if (existing || subscription.source !== "purchase" || subscription.supersededBy || failure.currency !== "usd"
    || typeof failure.amountDueMinor !== "number" || !Number.isSafeInteger(failure.amountDueMinor) || failure.amountDueMinor <= 0) return;
  const plan = data.plans.find(item => item.id === subscription.planId);
  if (!plan) throw new Error("Plan not found.");
  data.orders.unshift({ id: id("order"), userId: subscription.userId, planId: plan.id, planSnapshot: plan,
    quoteId: `invoice_${failure.invoiceId}`, amountMinor: failure.amountDueMinor, currency: "usd", status: "failed",
    paymentMode: "stripe", kind: "purchase", stripeSubscriptionId: subscription.stripeSubscriptionId,
    stripeInvoiceId: failure.invoiceId, stripePaymentIntentId: failure.paymentIntentId || null,
    lastStripeStatus: "failed", lastSyncedAt: now(), createdAt: now() });
}

export async function applyStripePaidInvoice(input: { subscriptionId: string; invoiceId: string; amountMinor: number; paymentIntentId?: string | null; currentPeriodStart?: string | null; currentPeriodEnd?: string | null; paidAt?: string; billingReason?: string | null }) {
  return editData((data) => {
    const subscription = data.subscriptions.find((item) => item.stripeSubscriptionId === input.subscriptionId && item.source === "purchase");
    if (!subscription) return null;
    const invoiceOrder = stripeInvoiceOrder(data, subscription, input.invoiceId);
    if (invoiceOrder && invoiceOrder.status !== "failed") return invoiceOrder;
    const plan = data.plans.find((item) => item.id === subscription.planId);
    if (!plan) throw new Error("Plan not found.");
    const start = input.currentPeriodStart || now();
    const end = input.currentPeriodEnd || addMonths(start, plan.termMonths);
    const refunded = stripePeriodWasRefunded(data, input.subscriptionId, start, end);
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
    const order: ProductOrder = invoiceOrder ?? { id: id("order"), userId: subscription.userId, planId: plan.id, quoteId: `invoice_${input.invoiceId}`, amountMinor: input.amountMinor, currency: plan.currency, status: "paid", paymentMode: "stripe", kind: "purchase", stripeCheckoutSessionId: null, stripeSubscriptionId: input.subscriptionId, stripeInvoiceId: input.invoiceId, createdAt: now() };
    Object.assign(order, { status: "paid", amountMinor: input.amountMinor, servicePeriodStart: start, servicePeriodEnd: end,
      stripePaymentIntentId: input.paymentIntentId || null, lastStripeStatus: "paid", lastSyncedAt: now(), paidAt: input.paidAt });
    if (entitlement && !subscription.supersededBy && !refunded && periodIsCurrent) entitlement.sourceOrderId = order.id;
    if (!invoiceOrder) data.orders.unshift(order);
    if (input.billingReason !== "subscription_create") {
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

export async function prepareStripeCheckout(userId: string, orderId: string, origin: string, locale: Locale) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.userId === userId);
    if (!order || !["pending", "paid"].includes(order.status)) throw new PaymentError("quote_expired");
    if (!order.price) throw new PaymentError("quote_expired");
    if (order.status === "pending" && (order.kind || "purchase") === "purchase") {
      const plan = order.planSnapshot || data.plans.find(item => item.id === order.planId);
      if (!plan) throw new PaymentError("invalid_request");
      assertPlanPurchaseAllowed(data, userId, plan);
    }
    if (order.status === "pending" && order.kind === "upgrade") upgradeCalculation(data, userId, order.sourceSubscriptionId || "", Boolean(order.upgradeProration));
    order.checkoutOrigin ||= origin;
    order.checkoutLocale ||= locale;
    return order;
  });
}

export async function attachStripeCheckoutSession(userId: string, orderId: string, sessionId: string) {
  return editData((data) => {
    const order = data.orders.find((item) => item.id === orderId && item.userId === userId);
    if (!order) throw new Error("Order not found.");
    if (order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== sessionId) throw new Error("Checkout session conflict.");
    order.stripeCheckoutSessionId = sessionId;
    return order;
  });
}

function grantPurchaseAccess(data: ProductData, userId: string, plan: ProductPlan, amountMinor: number, quoteId: string, stripeCheckoutSessionId?: string, stripeSubscriptionId?: string, stripeCustomerId?: string, stripePaymentIntentId?: string, paidAt?: string) {
  let order = data.orders.find((item) => item.userId === userId && (item.id === quoteId || (Boolean(stripeCheckoutSessionId) && item.stripeCheckoutSessionId === stripeCheckoutSessionId)));
  if (!order) order = data.orders.find((item) => item.userId === userId && item.quoteId === quoteId);
  if (!order) throw new Error("Order not found.");
  if (order.status === "paid" || order.status === "refunded") return order;
  order.status = "paid";
  order.paidAt = paidAt;
  order.amountMinor = amountMinor;
  order.paymentMode = "stripe";
  order.stripeCheckoutSessionId = stripeCheckoutSessionId || order.stripeCheckoutSessionId || null;
  order.stripeSubscriptionId = stripeSubscriptionId || order.stripeSubscriptionId || null;
  order.stripePaymentIntentId = stripePaymentIntentId || order.stripePaymentIntentId || null;
  const validFrom = now();
  const subscription = subscriptionForPlan(userId, plan, "purchase", validFrom, addMonths(validFrom, plan.termMonths), { stripeSubscriptionId: stripeSubscriptionId || null, stripeCustomerId: stripeCustomerId || null });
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
    if (subscription.state === "expired" || Date.parse(subscription.validTo) <= Date.now()) throw new SubscriptionManagementError("expired");
    if (input.action === "resume" && !["active", "cancel_at_period_end", ...(subscription.source === "trial" ? ["trial_canceled"] : [])].includes(subscription.state)) throw new SubscriptionManagementError("resume_unavailable");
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

export async function getLearningOverview(userId: string, requestedLanguage?: "en-GB" | "zh-CN") {
  // Subscription and payment callers read their local records without depending on Admin.
  return (await readLearningSnapshot(userId, requestedLanguage, true)).overview;
}

/** Resolve visibility before taking the product lock, then build cards and access from one revision. */
export async function getLearningDashboard(userId: string, requestedLanguage?: "en-GB" | "zh-CN") {
  return readLearningSnapshot(userId, requestedLanguage, await ensureCourseSourceSynced());
}

function currentLearnerCourses(data: ProductData, verified: boolean, includeHidden = false) {
  return learnerCourses(data.courses, adminCatalogueEnabled(), includeHidden).filter(course => verified || course.origin !== "admin");
}

export async function getLearnerCatalogue() {
  const verified = await ensureCourseSourceSynced();
  const data = await ensureProductData();
  return { data, courses: currentLearnerCourses(data, verified) };
}

async function readLearningSnapshot(userId: string, requestedLanguage: "en-GB" | "zh-CN" | undefined, verified: boolean) {
  return editData((data) => {
    const currentTime = new Date();
    data.entitlements.forEach((entitlement) => {
      if (entitlement.state === "active" && new Date(entitlement.validTo) <= currentTime) entitlement.state = "expired";
    });
    data.subscriptions.forEach((subscription) => {
      if (["active", "cancel_at_period_end", "grace"].includes(subscription.state) && new Date(subscription.validTo) <= currentTime) subscription.state = "expired";
    });
    const courseIds = new Set([
      ...data.studyRecords.filter(record => record.userId === userId).map(record => record.courseId),
      ...data.studyEvents.filter(event => event.userId === userId && event.accessContext !== "preview").map(event => event.courseId),
    ]);
    const subscriptions = data.subscriptions.filter((item) => item.userId === userId).map((subscription) => ({ ...subscription, plan: data.plans.find((plan) => plan.id === subscription.planId) || null }));
    const accessState = accessStateFromSubscriptions(subscriptions);
    const available = currentLearnerCourses(data, verified, true)
      .filter(course => !course.adminHidden || canAccessHiddenCourse(data, userId, course));
    // Server-only. Keep card positions on the same verified revision as their access and syllabus.
    const cardRecords = new Map<string, ProductStudyRecord>();
    const courses = [...courseIds].flatMap((courseId) => {
      const course = available.find((item) => item.id === courseId);
      if (!course) return [];
      // Recover authorised Study events even if the aggregate record is missing.
      const { record, events: courseEvents } = studyHistoryFor(data, userId, course);
      if (!record) return [];
      const entitlement = activeLearningEntitlement(data, userId, courseId);
      if (entitlement) cardRecords.set(courseId, record);
      const lessons = course.sections.flatMap((section) => section.lessons);
      const openedLessonIds = uniqueOpenedLearningPointIds(courseEvents);
      const preferredMode = preferredCourseMode(data.users.find(user => user.id === userId), courseId, "entitled", record);
      const lastMode = preferredMode || record.currentMode || "text";
      const contentLanguage = requestedLanguage || data.users.find(user => user.id === userId)?.locale || course.defaultContentLanguage;
      const modes = availableCourseLearningModes(course, contentLanguage);
      const mode = modes.includes(lastMode) ? lastMode : modes[0] || "text";
      const cursor = localizedStudyPosition(course, record, courseEvents, mode, contentLanguage);
      const pointProgress = cursor ? knowledgeProgress(course, mode, cursor, contentLanguage) : null;
      const points = courseKnowledgePoints(course, mode, contentLanguage);
      const position = pointProgress?.lessonId ? pointProgress : points.find(point => point.lessonId === record.currentLessonId) || points[0];
      const currentLessonId = position?.lessonId || record.currentLessonId || null;
      const computed = { progress: 0, progressFailed: false, completed: false };
      const completedLessonIds = courseEvents.filter((event) => event.event === "complete").map((event) => event.lessonId);
      const previewLesson = publicFirstLesson(course);
      const previewLessons = previewLesson ? [previewLesson] : [];
      const previewLessonIds = previewLessons.map((lesson) => lesson.id);
      const completedPreviewIds = previewLessonIds.filter((id) => completedLessonIds.includes(id));
      const accessEnded = data.entitlements.some((item) => item.userId === userId && (item.state === "expired" || item.state === "revoked") && learningGrantCoversCourse(item, course));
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
        bookmarkRevision: studyBookmarkRevision(course, record),
        currentLessonId,
        currentContentId: position?.contentId || null,
        mode,
        preferredMode,
        currentLessonTitle: lessons.find((lesson) => lesson.id === currentLessonId)?.title || null,
        lessonCount: lessons.length,
        courseDescription: course.description || "",
        courseCategory: course.category || "European Humanities",
        totalMinutes: lessons.reduce((total, lesson) => total + lesson.durationMinutes, 0),
        courseStatus: course.status || "draft",
        totalSeconds: record.totalSeconds || 0,
        openedLearningPointCount: pointProgress?.current ?? openedLessonIds.length,
        totalLearningPoints: pointProgress?.total ?? lessons.length,
        progress: computed.progress,
        progressFailed: computed.progressFailed,
        completedAt: computed.completed ? record.completedAt || now() : null,
        completedLessonIds: [...new Set(completedLessonIds)],
        legacyCompletedLessonIds: [...new Set(completedLessonIds)],
        // Compatibility point projections inherit the Lesson's shared completion.
        completedContentIds: [...new Set((["text", "video"] as const).flatMap(mode =>
          courseKnowledgePoints(course, mode, contentLanguage).filter(point => completedLessonIds.includes(point.lessonId) && point.contentId).map(point => point.contentId!)))],
        nextPreviewLessonId: previewLessons.find((lesson) => !openedLessonIds.includes(lesson.id))?.id || null,
        previewAvailable: previewLessons.length > 0,
        courseTitle: course.title || courseId,
        entitlement,
        cardState,
        cta,
      };
    });
    const empty = overviewEmptyState(courses.length, accessState);
    const orders = data.orders.filter((item) => item.userId === userId).map((order) => ({ ...order, plan: order.planSnapshot || data.plans.find((plan) => plan.id === order.planId) || null }));
    // D2 LEARN-04: the "Current access" list follows the same existence + published
    // requirement as activeEntitlement; an entitlement only covers an unpublished
    // course must not be presented as live access.
    const entitlements = data.entitlements.filter((item) => item.userId === userId && item.state === "active" && new Date(item.validTo) > currentTime && available.some((course) => course.status === "published" && learningGrantCoversCourse(item, course)));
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
    return { overview, cardRecords, courses: available.filter(course => course.status === "published") };
  });
}

export async function getOrderForUser(userId: string, orderId: string) {
  const data = await ensureProductData();
  const order = data.orders.find((item) => item.id === orderId && item.userId === userId);
  if (!order) return null;
  return { ...order, plan: order.planSnapshot || data.plans.find((plan) => plan.id === order.planId) || null };
}

export async function listOrdersForUser(userId: string) {
  const data = await ensureProductData();
  return data.orders.filter(order => order.userId === userId).map(order => ({ ...order,
    plan: order.planSnapshot || data.plans.find(plan => plan.id === order.planId) || null,
  })).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function recordOrderPaymentReview(userId: string, orderId: string, review: PaymentReview, action: OrderAction, actorId = userId, actorRole: "learner" | "operator" = "learner", closureRequested = false) {
  return editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.userId === userId);
    if (!order) return null;
    // A concurrent Webhook's terminal result always wins over an in-flight query.
    if (order.status === "pending") order.paymentReview = review;
    if (order.status === "canceled" && action === "cancel" && closureRequested && !order.cancellation) order.cancellation = { actorId, actorRole, createdAt: review.checkedAt };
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
  });
}

function addOrderActivity(data: ProductData, input: Omit<ProductOrderActivity, "id" | "createdAt">) {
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
    subscription: data.subscriptions.find((subscription) => subscription.userId === order.userId && subscription.planId === order.planId && subscription.source === "purchase") || null,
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
    if (grant.state !== "active" || !(Date.parse(grant.validTo) > Date.now())) continue;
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

export async function confirmBackofficeOrderRefund(orderId: string, operatorId: string) {
  const result = await editData(data => {
    const order = data.orders.find(item => item.id === orderId && item.paymentMode === "stripe" && item.amountMinor > 0 && item.kind !== "trial_activation");
    if (!order) throw new BackofficeOrderProblem("order_not_found");
    if (order.status === "refunded" && order.refundConfirmedAt) return { duplicate: true };
    if (order.status !== "paid") throw new BackofficeOrderProblem("order_not_paid");
    const grants = refundGrants(data, order);
    if (!grants) {
      addOrderActivity(data, { orderId, operatorId, actorRole: "operator", action: "confirm_refund", result: "failed",
        reason: "access_unresolved", providerReference: null, previousStatus: "paid", newStatus: "paid", accessResult: "failed" });
      return null;
    }
    const subscriptionIds = new Set(grants.filter(grant => grant.state === "active").map(grant => grant.subscriptionId));
    for (const grant of grants) grant.state = "revoked";
    for (const subscription of data.subscriptions) {
      if (subscriptionIds.has(subscription.id) && !data.entitlements.some(grant => grant.state === "active" && entitlementMatchesSubscription(grant, subscription))) {
        subscription.state = "expired";
      }
    }
    order.status = "refunded";
    order.refundConfirmedAt = addOrderActivity(data, { orderId, operatorId, actorRole: "operator", action: "confirm_refund", result: "succeeded",
      reason: null, providerReference: null, previousStatus: "paid", newStatus: "refunded", accessResult: "revoked" }).createdAt;
    return { duplicate: false };
  });
  if (!result) throw new BackofficeOrderProblem("access_unresolved");
  return result;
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
  const verified = await verifyStudyCourse(input.courseId, input.userId);
  return editData((data) => {
    if (!input.clientEventId.trim()) throw new Error("A client event id is required.");
    if (input.contentLanguage !== undefined && !["en-GB", "zh-CN"].includes(input.contentLanguage)) throw new Error("Invalid content language.");
    if (!["open", "video_progress", "text_progress", "complete"].includes(input.event)) throw new Error("Invalid study event.");
    const course = studyCourseById(data, input.courseId, verified);
    if (!course) throw new Error("Course is not available.");
    if (access === "paid" && !activeLearningEntitlement(data, input.userId, input.courseId)) throw new Error("Course access is required.");
    if (access === "preview" && (course.adminHidden || input.event === "complete")) throw new Error("Preview lessons cannot be completed.");
    const lesson = course.sections.flatMap((section) => section.lessons).find((item) => item.id === input.lessonId);
    if (!lesson) throw new Error("Lesson not found.");
    if (input.learningMode !== undefined && !isCourseLearningMode(input.learningMode)) throw new Error("Invalid learning mode.");
    if (input.completeLesson !== undefined && typeof input.completeLesson !== "boolean") throw new Error("Invalid lesson completion.");
    if (input.completeLesson) {
      if (input.event !== "complete" || !input.learningMode) throw new Error("A learning mode and complete event are required for lesson completion.");
      const finalPoint = courseKnowledgePoints(course, input.learningMode, input.contentLanguage).filter(point => point.lessonId === lesson.id).at(-1);
      if (!finalPoint) throw new Error("Knowledge point not found.");
      input = { ...input, contentId: finalPoint.contentId };
    }
    if (input.contentId !== undefined && input.contentId !== null && typeof input.contentId !== "string") throw new Error("Invalid content id.");
    if (input.contentId !== undefined && !input.learningMode) throw new Error("A learning mode is required for a knowledge point.");
    if (input.learningMode && !courseKnowledgePoints(course, input.learningMode, input.contentLanguage).some(point => point.lessonId === lesson.id && point.contentId === (input.contentId || null))) throw new Error("Knowledge point not found.");
    if (access === "preview" && publicFirstLesson(course)?.id !== lesson.id) throw new Error("This lesson is outside the preview range.");
    const localizedLesson = lessonForLanguage(lesson, input.contentLanguage || course.defaultContentLanguage || "", course.defaultContentLanguage);
    if (access === "preview" && input.learningMode === "text" && input.contentId && textLessonPreviewPolicy(localizedLesson.contents || [], localizedLesson.preview).points[input.contentId] === "locked") throw new Error("This point is outside the preview range.");
    const selected = localizedLesson.contents?.find(point => point.id === input.contentId && point.type === "video");
    if (access === "preview" && selected) {
      const cutoff = lessonPreviewLimit(localizedLesson.preview);
      if (!previewVideoAllowed(selected, cutoff)) throw new Error("This point is outside the preview range.");
    }
    const finalSegment = videoSegmentRoots(localizedLesson.contents ?? []).at(-1)?.videoSegment;
    if (!input.completeLesson && input.event === "complete" && input.learningMode !== "text" && finalSegment && selected?.videoSegment?.id !== finalSegment.id) {
      throw new Error("Only the final video segment can complete this lesson.");
    }
    if (access === "preview") return null;
    const history = studyHistoryFor(data, input.userId, course);
    const existingClientEvent = data.studyEvents.some((event) => event.userId === input.userId && event.clientEventId === input.clientEventId);
    if (existingClientEvent) {
      return history.record || null;
    }
    const totalCourseSeconds = courseStudyDurationSeconds(course);
    const alreadyCompleted = input.event === "complete" && history.events.some(event => event.lessonId === input.lessonId && event.event === "complete");
    const lastForLesson = [...history.events].reverse().find(event => event.lessonId === input.lessonId && event.event !== "open");
    const elapsedSeconds = lastForLesson ? Math.max(0, (Date.now() - Date.parse(lastForLesson.createdAt)) / 1000) : Number.POSITIVE_INFINITY;
    const requested = Math.max(0, Math.round(input.seconds || 0));
    const lessonSeconds = input.learningMode === "video" && localizedLesson.videoDurationSeconds != null
      ? localizedLesson.videoDurationSeconds : localizedLesson.durationMinutes * 60;
    const seconds = alreadyCompleted ? 0 : input.event === "complete"
      ? Math.min(lessonSeconds, requested)
      : Math.min(300, requested, Math.floor(elapsedSeconds));
    const event: ProductStudyEvent = { id: id("study_event"), ...input, accessContext: "entitled", seconds, createdAt: now() };
    data.studyEvents.push(event);
    const rawIndex = data.studyRecords.findIndex(item => item.userId === input.userId && item.courseId === input.courseId);
    let record = history.record;
    if (!record) {
      record = { id: rawIndex >= 0 ? data.studyRecords[rawIndex].id : id("study"), userId: input.userId, courseId: input.courseId, startedAt: now(), updatedAt: now(), currentLessonId: input.lessonId, totalSeconds: 0, progress: 0, completedAt: null };
    }
    record.accessContext = "entitled";
    if (rawIndex >= 0) data.studyRecords[rawIndex] = record; else data.studyRecords.unshift(record);
    record.currentLessonId = input.lessonId;
    if (input.learningMode) {
      record.currentMode = input.learningMode;
      record.knowledgePositions = { ...record.knowledgePositions, [input.learningMode]: { lessonId: lesson.id, contentId: input.contentId || null } };
    }
    record.totalSeconds += seconds;
    record.totalSeconds = Math.min(totalCourseSeconds, record.totalSeconds);
    // Course percentages are retired; retain only resume position and Lesson events.
    record.progress = 0;
    record.completedAt = null;
    delete record.highestProgress;
    record.updatedAt = now();
    return record;
  });
}

export async function getConversation(userId: string, conversationId: string | undefined, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic") {
  const data = await ensureProductData();
  const existing = conversationId
    ? data.conversations.find((item) => item.id === conversationId && item.userId === userId && item.courseId === courseId && item.lessonId === (lessonId || null))
    // 2026-10-27：对话不再按 mode 隔离，Lecture / Socratic 切换复用同一会话
    : data.conversations.find((item) => item.userId === userId && item.courseId === courseId && item.lessonId === (lessonId || null));
  if (existing) return existing;
  return emptyTutorConversation(userId, courseId, lessonId, mode);
}

function emptyTutorConversation(userId: string, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic"): ProductConversation {
  return { id: id("conversation"), userId, courseId, lessonId: lessonId || null, mode, messages: [], updatedAt: now() };
}
export async function saveConversation(conversation: ProductConversation) {
  return editData((data) => {
    const existingIndex = data.conversations.findIndex((item) => item.id === conversation.id && item.userId === conversation.userId);
    const next = { ...conversation, messages: conversation.messages.slice(-40), updatedAt: now() };
    if (existingIndex >= 0) data.conversations[existingIndex] = next;
    else data.conversations.unshift(next);
    return next;
  });
}

/** Prevent an older stream from restoring history removed by Undo or New chat. */
export async function saveTutorReplyIfUnchanged(conversation: ProductConversation, expectedHistory: ProductConversationMessage[], expectExisting: boolean) {
  return editData((data) => {
    const index = data.conversations.findIndex((item) => item.id === conversation.id && item.userId === conversation.userId);
    const current = index >= 0 ? data.conversations[index] : null;
    if (expectExisting && !current) return false;
    if (current && JSON.stringify(current.messages) !== JSON.stringify(expectedHistory)) return false;
    if (!current && data.conversations.some((item) => item.userId === conversation.userId && item.courseId === conversation.courseId && item.lessonId === conversation.lessonId)) return false;
    const messages = conversation.messages.slice(-40);
    const states = keepCoursewareStates(messages, current?.coursewareStates);
    const next = { ...conversation, messages, coursewareStates: states, updatedAt: now() };
    if (index >= 0) data.conversations[index] = next;
    else data.conversations.unshift(next);
    return true;
  });
}

function keepCoursewareStates(messages: ProductConversationMessage[], states?: Record<string, CoursewareState>) {
  if (!states) return undefined;
  const ids = new Set(messages.flatMap((message) => message.courseware ? [message.courseware.instanceId] : []));
  return Object.fromEntries(Object.entries(states).filter(([key]) => ids.has(key)));
}

export async function saveCoursewareState(userId: string, courseId: string, lessonId: string, conversationId: string, instanceId: string, state: CoursewareState) {
  return editData((data) => {
    const conversation = data.conversations.find((item) => item.userId === userId && item.courseId === courseId && item.lessonId === lessonId && item.id === conversationId);
    if (!conversation?.messages.some((message) => message.courseware?.instanceId === instanceId)) return false;
    conversation.coursewareStates = { ...conversation.coursewareStates, [instanceId]: state };
    return true;
  });
}

export async function trimLastTutorTurn(userId: string, conversationId: string, courseId: string, lessonId: string, lastUserAt: string) {
  return editData((data) => {
    const item = data.conversations.find((entry) => entry.id === conversationId && entry.userId === userId && entry.courseId === courseId && entry.lessonId === lessonId);
    if (!item) return null;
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
  return editData((data) => removeTutorConversations(data, userId, courseId, lessonId));
}

function removeTutorConversations(data: ProductData, userId: string, courseId: string, lessonId: string | undefined) {
  const before = data.conversations.length;
  data.conversations = data.conversations.filter((item) => !(item.userId === userId && item.courseId === courseId && item.lessonId === (lessonId || null)));
  return before - data.conversations.length;
}

export async function resetTutorConversation(userId: string, courseId: string, lessonId: string | undefined, mode: "lecture" | "socratic") {
  return editData((data) => {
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
// The reminder title is localised at write time (hunt L1), so the marker
// check accepts the known per-locale titles; the en-GB one is the exact
// string earlier environments already carry.
const STUDY_GROUP_REMINDER_TITLES = new Set(["Live Session reminder", "直播课提醒"]);
// A moved Start Time's notice (announceReschedule). Only rows linked to their
// Session are shown; older unlinked rows had nowhere to point.
const STUDY_GROUP_RESCHEDULE_TITLES = new Set(["Live Session rescheduled", "直播课时间已更改"]);

// Notification P0 rows carry their template id; rows written before the
// catalogue route keep the exact per-locale titles. Both count as the strip's
// reminder / rescheduled notices, and neither withdraws a booked or cancelled
// notice.
function isStudyGroupReminderRow(item: { title: string; templateId?: string }) {
  return item.templateId === "LIVE_SESSION_REMINDER" || STUDY_GROUP_REMINDER_TITLES.has(item.title);
}

function isStudyGroupRescheduleRow(item: { title: string; templateId?: string }) {
  return item.templateId === "LIVE_SESSION_RESCHEDULED" || STUDY_GROUP_RESCHEDULE_TITLES.has(item.title);
}

export type StudyGroupReminderKind = "reminder" | "rescheduled";

export async function listStudyGroupReminders(
  userId: string,
  isPendingReminder: (item: { body: string; createdAt: string; sessionId?: string; kind: StudyGroupReminderKind }) => boolean | Promise<boolean>,
  locale?: Locale
) {
  const data = await readProductAggregate();
  const reminders: Array<{ body: string; createdAt: string; sessionId?: string; kind?: "rescheduled" }> = [];
  const seenSessionIds = new Set<string>();
  const pendingReminderFor = async (sessionId: string) => {
    for (const row of data.notifications) {
      if (row.userId !== userId || row.sessionId !== sessionId || !isStudyGroupReminderRow(row)) continue;
      if (await isPendingReminder({ body: row.body, createdAt: row.createdAt, sessionId, kind: "reminder" })) return true;
    }
    return false;
  };
  for (const item of data.notifications) {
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
    if (!await isPendingReminder({ body: item.body, createdAt: item.createdAt, sessionId: item.sessionId, kind })) continue;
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
export async function withdrawStudyGroupReminders(input: { sessionIds: ReadonlyArray<string>; userId?: string; sentBefore?: string }) {
  const sessionIds = new Set(input.sessionIds.filter(Boolean));
  if (!sessionIds.size) return 0;
  const sentBefore = input.sentBefore ? Date.parse(input.sentBefore) : null;
  return editData((data) => {
    const remaining = data.notifications.filter((item) => {
      if (!item.sessionId || !sessionIds.has(item.sessionId)) return true;
      // Only the reminder and moved-time notices are withdrawn here; a booked
      // or cancelled notice for the same Session is a different message.
      if (!isStudyGroupReminderRow(item) && !isStudyGroupRescheduleRow(item)) return true;
      if (input.userId && item.userId !== input.userId) return true;
      if (sentBefore !== null && !(Date.parse(item.createdAt) < sentBefore)) return true;
      return false;
    });
    const withdrawn = data.notifications.length - remaining.length;
    data.notifications = remaining;
    return withdrawn;
  });
}

export async function recordUserNotification(userId: string, title: string, body: string, sessionId?: string, copies?: ProductNotification["copies"]) {
  return editData((data) => recordLegacyNotificationInData(data, { userId, title, body, sessionId, copies }));
}

/** The language the user last chose (the header switch, Settings). Mail and the AI Tutor use it. */
export async function setUserLocale(userId: string, locale: Locale) {
  return editData((data) => {
    const user = data.users.find((item) => item.id === userId);
    if (!user) throw new Error("User not found.");
    user.locale = locale;
    return user.locale;
  });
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
  return editData(async data => {
    const course = managedCourse(data, operatorId, courseId);
    const index = data.courses.indexOf(course);
    const updated = applyCourseDraft(course, input);
    validateCatalogueSelection(data, updated, course);
    const { assertCourseMediaReferences } = await import("./courseMedia");
    try {
      await assertCourseMediaReferences(updated);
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
  return editData(async (data) => {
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
      try { await assertCourseMediaReferences(course); } catch { throw new AuthoringError("invalid"); }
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
  if (event.type === "invoice.payment_failed" && event.status === "open" && event.billingReason === "subscription_cycle") {
    recordFailedStripeRenewal(data, subscription, { invoiceId: event.invoiceId, amountDueMinor: event.amountDueMinor,
      currency: event.currency, paymentIntentId: event.paymentIntentId });
  }
  if (event.status === "paid" && (!invoiceOrder || invoiceOrder.status === "failed")) {
    // The free initial trial invoice is not the first paid renewal.
    if (!(subscription.source === "trial" && event.billingReason === "subscription_create" && event.amountMinor === 0)) {
      if (!event.periodStart || !event.periodEnd) throw new Error("Invoice period is missing.");
      const plan = data.plans.find(item => item.id === subscription.planId);
      if (!plan) throw new Error("Plan not found.");
      const wasTrial = subscription.source === "trial";
      if (wasTrial) {
        data.entitlements.filter(item => entitlementMatchesSubscription(item, subscription)).forEach(item => { item.state = "expired"; });
        subscription.source = "purchase";
      }
      const initial = event.billingReason === "subscription_create" ? data.orders.find(item => item.stripeSubscriptionId === event.subscriptionId && item.kind === "purchase" && !item.stripeInvoiceId) : undefined;
      const paid: ProductOrder = invoiceOrder || initial || { id: id("order"), userId: subscription.userId, planId: subscription.planId, quoteId: "invoice_" + event.invoiceId, amountMinor: event.amountMinor!, currency: "usd", status: "paid", paymentMode: "stripe", kind: "purchase", stripeSubscriptionId: event.subscriptionId, createdAt: now() };
      if (paid.status === "failed") {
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
      // Legacy refunds revoke the subscription. Manual confirmation revokes only the paid period.
      const refundedPeriod = stripePeriodWasRefunded(data, event.subscriptionId, event.periodStart, event.periodEnd);
      if (!refundedPeriod && paid.status !== "refunded" && !subscription.supersededBy && new Date(event.periodEnd) >= new Date(subscription.validTo) && !["canceled", "unpaid", "incomplete_expired", "paused"].includes(event.subscriptionStatus || "")) {
        subscription.validFrom = event.periodStart;
        subscription.validTo = event.periodEnd;
        subscription.state = subscription.cancelAtPeriodEnd ? "cancel_at_period_end" : "active";
        subscription.graceEndsAt = null;
        let entitlement = data.entitlements.find(item => entitlementMatchesSubscription(item, subscription));
        if (!entitlement) { entitlement = entitlementForPlan(subscription.userId, plan, "purchase", event.periodEnd, subscription.id); data.entitlements.push(entitlement); }
        entitlement.state = "active";
        entitlement.validTo = event.periodEnd;
        entitlement.sourceOrderId = paid.id;
      }
      if (sendNotifications && wasTrial) {
        notifySafely(data, {
          userId: subscription.userId,
          templateId: "SUB_SUCCESS",
          eventKey: `${paid.id}:SUB_SUCCESS`,
          params: { plan_name: planDisplayName(plan), scope_name: planScopeName(plan, data), valid_to: event.periodEnd!, ai_points: plan.aiPoints },
        });
      } else if (sendNotifications && event.billingReason !== "subscription_create") {
        notifySafely(data, {
          userId: subscription.userId,
          templateId: "SUB_RENEWAL_SUCCESS",
          eventKey: `${subscription.id}:${event.periodStart || event.periodEnd}:SUB_RENEWAL_SUCCESS`,
          params: { plan_name: planDisplayName(plan), new_valid_to: event.periodEnd!, renewal_amount: event.amountMinor!, ai_points: plan.aiPoints },
        });
      }
    }
  } else if (!subscription.supersededBy && event.status === "open" && invoiceOrder?.status !== "paid" && invoiceOrder?.status !== "refunded"
    && subscription.state !== "grace" && event.periodEnd && new Date(event.periodEnd) > new Date(subscription.validTo)) {
    // Stable grace boundary; retries must never extend access again.
    const end = new Date(new Date(event.periodStart || subscription.validTo).getTime() + TRIAL_DAYS * 86400000).toISOString();
    subscription.state = "grace";
    subscription.graceEndsAt = end;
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

// All state changes and the event marker are saved together. An exception saves neither.
export async function applyVerifiedStripeEvent(event: VerifiedStripeEvent) {
  return editData(data => {
    if (data.stripeEvents.some(item => item.id === event.id)) return { duplicate: true };
    const order = event.orderId ? data.orders.find(item => item.id === event.orderId && item.paymentMode === "stripe") : undefined;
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
          { stripeSubscriptionId: event.subscriptionId, stripeCustomerId: event.customerId });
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
          order.status = "paid";
          subscription = subscriptionForPlan(order.userId, plan, event.trial ? "trial" : "purchase", event.periodStart, event.periodEnd, { stripeSubscriptionId: event.subscriptionId, stripeCustomerId: event.customerId });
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
    if ((event.action === "subscription" || event.subscriptionStatus) && subscription && !subscription.supersededBy) {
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


/** Read only: entering a Lesson cannot manufacture a watched/read position. */
export async function getLessonBookmarks(userId: string, courseId: string, language?: "en-GB" | "zh-CN") {
  const verified = await verifyStudyCourseForRender(courseId, userId);
  const data = await ensureProductData();
  const course = studyCourseById(data, courseId, verified);
  if (!course || !activeLearningEntitlement(data, userId, courseId)) throw new LessonBookmarkError("forbidden", 403);
  const record = data.studyRecords.find(item => item.userId === userId && item.courseId === courseId);
  return lessonBookmarkSnapshot(course, record, language);
}

/** Transactional optimistic concurrency: late tabs cannot overwrite newer positions. */
export async function saveLessonBookmark(userId: string, body: unknown) {
  const parsed = lessonBookmarkInput.safeParse(body);
  if (!parsed.success) throw new LessonBookmarkError("invalid_request", 400);
  const input = parsed.data;
  const verified = await verifyStudyCourse(input.courseId, userId);
  return editData(data => {
    const course = studyCourseById(data, input.courseId, verified);
    if (!course || !activeLearningEntitlement(data, userId, input.courseId)) throw new LessonBookmarkError("forbidden", 403);
    const lpNumber = resolveBookmarkLp(course, input);
    const rawIndex = data.studyRecords.findIndex(item => item.userId === userId && item.courseId === input.courseId);
    const raw = rawIndex >= 0 ? data.studyRecords[rawIndex] : undefined;
    let record = studyHistoryFor(data, userId, course).record;
    const lesson = course.sections.flatMap(section => section.lessons).find(lesson => lesson.id === input.lessonId);
    const language = lessonEditionLanguage(lesson, course.defaultContentLanguage, input.language);
    const slots = studyBookmarkSlots(course, raw);
    const languageBookmarks = slots[language];
    const lessonBookmarks = languageBookmarks?.[input.lessonId];
    const previous = lessonBookmarks?.[input.mode];
    if (previous?.clientEventId === input.clientEventId) {
      if (previous.contentId !== input.contentId || previous.contentVersion !== input.contentVersion || previous.positionMs !== input.positionMs || previous.paragraphId !== input.paragraphId) throw new LessonBookmarkError("event_conflict", 409);
      return previous;
    }
    const lessonRevision = Object.values(lessonBookmarks || {}).reduce((total, item) => total + item.revision, 0);
    if (lessonRevision !== input.expectedLessonRevision || (previous?.revision || 0) !== input.expectedRevision) throw new LessonBookmarkError("stale_bookmark", 409);
    const timestamp = new Date(Math.max(Date.now(), ...Object.values(slots).flatMap(bookmarks => Object.values(bookmarks[input.lessonId] || {})).map(item => Date.parse(item.updatedAt) + 1))).toISOString();
    if (!record) {
      record = { id: raw?.id || id("study"), lessonBookmarks: raw?.lessonBookmarks, userId, courseId: input.courseId, startedAt: timestamp, updatedAt: timestamp, currentLessonId: input.lessonId,
        totalSeconds: 0, progress: 0, completedAt: null, accessContext: "entitled" };

    }
    if (rawIndex >= 0) data.studyRecords[rawIndex] = record; else data.studyRecords.unshift(record);
    const { courseId: _course, lessonId: _lesson, expectedRevision: _revision, expectedLessonRevision: _lessonRevision, ...position } = input;
    const bookmark = { ...position, revision: (previous?.revision || 0) + 1, updatedAt: timestamp, lpNumber };
    record.lessonBookmarksByLanguage = {
      ...slots,
      [language]: { ...languageBookmarks, [input.lessonId]: { ...lessonBookmarks, [input.mode]: bookmark } },
    };
    record.currentLessonId = input.lessonId;
    record.currentMode = input.mode;
    record.knowledgePositions = { ...record.knowledgePositions, [input.mode]: { lessonId: input.lessonId, contentId: input.contentId } };
    record.updatedAt = timestamp;
    return bookmark;
  });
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
