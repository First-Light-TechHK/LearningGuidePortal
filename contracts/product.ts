import type { LoginDevice, LoginDeviceLabels } from "@/contracts/login-devices";
import type { LessonBookmarks, LessonBookmarksByLanguage } from "@/contracts/lesson-bookmark";
import type { CheckoutPaymentAttempt, StripePriceSnapshot, StripeSubscriptionPreview } from "@/contracts/payment";
import type { PaymentReview } from "@/contracts/order-management";
import type { SubscriptionRenewalChange } from "@/contracts/subscription-management";
import type { StripeUpgradeProration, StripeUpgradeCredit } from "@/contracts/stripe-upgrade";
import type { EmailBindingIdentity } from "@/contracts/emailBinding";
import type { PortalContent } from "@/lib/portalContent";
import type { CourseMetadata, CatalogueEntry } from "@/contracts/course-authoring";
import type { LessonContent } from "@/contracts/lesson-content";
import type { LessonResources } from "@/contracts/lesson-resources";
import type { HighestCourseProgress, KnowledgePositions } from "@/contracts/knowledge-progress";
import type { CoursewareCard, CoursewareReference, CoursewareState, CoursewareSuggestion } from "@/contracts/courseware";
import type { CourseLearningMode, CourseLearningModePreferences, CourseLearningModeRevisions } from "@/contracts/course-learning-mode";
import type { NotificationBroadcast, NotificationLogEntry, NotificationTemplate } from "@/services/notifications/types";

import type { EducationalBackground } from "@/contracts/profile";

export type Locale = "en-GB" | "zh-CN";
export type ProductUser = {
  courseLearningModePreferences?: Record<string, CourseLearningModePreferences>;
  /** Preferences scoped by course × effective learning language. */
  courseLearningModePreferencesByLanguage?: Record<string, Partial<Record<Locale, CourseLearningModePreferences>>>;
  /** Older records without a revision start at zero for each course and access context. */
  courseLearningModeRevisions?: Record<string, CourseLearningModeRevisions>;
  courseLearningModeRevisionsByLanguage?: Record<string, Partial<Record<Locale, CourseLearningModeRevisions>>>;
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
  educationalBackground?: EducationalBackground | null;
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
  /** Admin-defined Lesson Number; when absent, display falls back to index + 1. */
  lessonNumber?: number;
  title: string;
  titlesByLanguage?: Record<string, string>;
  summariesByLanguage?: Record<string, string>;
  body: string;
  /** Public plain-text syllabus introduction; never derived from protected content. */
  summary?: string;
  durationMinutes: number;
  videoDurationSeconds?: number | null;
  isPublic: boolean;
  assessmentByLanguage?: Record<string, NonNullable<LessonResources["assessments"]>>;
  mediaByLanguage?: Record<string, {
    summary?: string;
    exploration?: LessonResources["exploration"];
    contents: LessonContent[];
    /** Interrupted/malformed upstream content for this language; fallback must not promote it. */
    contentsInvalid?: boolean;
    durationSeconds: number | null;
    videoCutoffSeconds?: number | null;
    textCutoffLearningPointId?: string | null;
    textCutoffCode?: string | null;
    preview?: LessonResources["preview"];
  }>;
};

export type ProductSection = { id: string; title: string; lessons: ProductLesson[]; archivedAt?: string };
export type ProductCourseDetailCopy = {
  licensor?: string;
  professorName?: string;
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
  /** Changes when this course's current publication or access identity changes. */
  adminAccessRevision?: string;
  /** The last scan could not verify this row. Keep it to reserve its identity. */
  adminCatalogueUnavailable?: boolean;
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
  stripeSubscriptionPreview?: StripeSubscriptionPreview;
  replacesQuoteId?: string;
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
export type StripeSandboxEnvironment = "LOCAL" | "DEV" | "SIT" | "UAT" | "SANDBOX";

export type ProductOrder = {
  historicalResolution?: { action: "accept_historical" | "verify_refund"; operatorId: string; resolvedAt: string; revision: string; chargeId: string };
  checkoutStage?: "reserved" | "prepared" | "started" | "attached" | "rejected" | "uncertain";
  refundOperation?: {
    id: string;
    chargeId: string;
    subscriptionId: string;
    grantIds: string[];
    startedAt: string;
    leaseUntil: string;
    completedAt?: string;
    stopRenewal: boolean;
  };
  paidAt?: string;
  refundConfirmedAt?: string;
  refundedAmountMinor?: number;
  stripeRefundChargeId?: string;
  upgradeCredit?: StripeUpgradeCredit;
  upgradeCancellation?: { state: "pending" | "completed"; attempts: number; nextAttemptAt: string; lastFailureAt?: string };
  listAmountMinor?: number;
  taxAmountMinor?: number;
  reconciliation?: import("./reconciliation").PaymentSync;
  paymentReview?: PaymentReview;
  checkoutPaymentAttempt?: CheckoutPaymentAttempt;
  cancellation?: { actorId: string; actorRole: "learner" | "operator"; createdAt: string };
  upgradeProration?: StripeUpgradeProration;
  upgradePrice?: StripePriceSnapshot;
  price?: StripePriceSnapshot;
  planSnapshot?: ProductPlan;
  checkoutOrigin?: string;
  checkoutCreation?: { idempotencyKey: string; requestDigest: string; startedAt: string; state: "started" | "attached" };
  checkoutCreatedAt?: string;
  checkoutExpiresAt?: string;
  closureIntent?: { actorId: string; actorRole: "learner" | "operator"; requestedAt: string;
    reason: "customer_canceled" | "replaced_by_new_order" | "price_changed" | "upgrade_no_longer_eligible";
    replacementQuoteId?: string };
  closedAt?: string;
  closureReason?: string;
  replacementOrderId?: string;
  stripeEnvironment?: StripeSandboxEnvironment;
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
export type ProductOrderActivity = { id: string; orderId: string; operatorId: string; actorRole?: "learner" | "operator"; deduplicationKey?: string; action: "refund" | "confirm_refund" | "accept_historical" | "verify_refund" | "resynchronise" | "check_payment" | "resume_payment" | "cancel_payment"; result: "succeeded" | "failed" | "processing"; reason: string | null; providerReference: string | null; createdAt: string; previousStatus?: ProductOrder["status"]; newStatus?: ProductOrder["status"]; accessResult?: "revoked" | "failed" };
export type ProductSubscription = {
  terminatedByRefundOrderId?: string;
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
  stripeGraceInvoiceId?: string;
  stripeEnvironment?: StripeSandboxEnvironment;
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
  selectedModeByLanguage?: Partial<Record<Locale, CourseLearningMode>>;
  highestProgress?: HighestCourseProgress;
  knowledgePositions?: KnowledgePositions;
  knowledgePositionsByLanguage?: Partial<Record<Locale, KnowledgePositions>>;
  lastViewedByLanguage?: Partial<Record<Locale, { lessonId: string; contentId?: string | null; at: string }>>;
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
  /** Effective learning language resolved when the event was written. */
  effectiveContentLanguage?: Locale;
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
/** Server-only projection. Never include in public messages or model history. */
export type TutorFeedbackTrace = {
  version: 1;
  run: { requestId: string; mode: "LECTURE" | "SOCRATIC"; releaseId?: string; [key: string]: unknown };
  progress: { stage: string; elapsedMs: number; attempt?: number }[];
  partial?: boolean;
};
export type TutorRunMetadata = { releaseId?: string; requestId?: string; model?: string; promptHash?: string; lectureTrace?: string; socraticTrace?: string; trace?: TutorFeedbackTrace };
export type ProductConversationMessage = { id?: string; turnNumber?: number; operation?: { id: string; hash: string; initialConversationHash?: string }; mode?: "lecture" | "socratic"; runtime?: TutorRunMetadata; role: "user" | "assistant"; content: string; createdAt: string; courseware?: CoursewareCard; coursewareSuggestion?: CoursewareSuggestion; coursewareQuestion?: { reference: CoursewareReference; state: CoursewareState; instanceId?: string } };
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
  moveId?: string;
  /** Legacy reminders predate explicit plan generations. */
  planGeneration?: number;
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
  adminCatalogueSnapshot?: {
    revision: string; digest: string; completeness?: "complete" | "partial";
    /** Only snapshot pages through this Admin UUID were verified before a transport interruption. */
    interruptedAfterId?: string;
  };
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
  studyGroupMoves?: Record<string, { id: string; movedAt: string; startsAt: string; withdrawnFor?: string[] }>;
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
