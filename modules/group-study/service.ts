import { localizedCourseTitle } from "@/lib/courseTitles";
import { locales, type Locale } from "@/lib/i18n/config";
import { createHash, randomUUID } from "node:crypto";
import {
  SESSION_DURATION_SECONDS,
  STORED_SESSION_DURATION_SECONDS,
  STARTING_SOON_MS,
  StudyGroupError,
  TOKEN_TTL_SECONDS,
  compareTutorFairOrder,
  effectiveSessionState,
  tutorRequestState,
  missedUnstarted,
  type AttendanceIntentRow,
  type EffectiveSessionState,
  type GroupRole,
  type LiveSessionRow,
  type PendingReschedule,
  type StudyGroupRow,
  type StudyGroupStore,
  type TutorReplyTo
} from "./domain";
import { roomIdentity } from "./roomIdentity";
import { signParticipantToken } from "./liveKitToken";
import { LiveKitGatewayError, type LiveKitGatewayFailureCode, type LiveKitRoomGateway, type LiveKitWebhookEvent } from "./liveKitGateway";
import { classifyLiveKitIncident, type LiveKitIncidentCode } from "./liveKitIncident";
import type { LiveKitProjectRegistry } from "./liveKitProjectRegistry";
import { StudyGroupStoreUnsupportedError, type GroupCard, type SessionActionProjection, type StudyGroupOperationalMetrics, type StudyGroupRepository } from "./repository";
import { abandonedLiveSessions, closeLapsedSeats, completeSession, endLiveSessionIfEmpty, leaseEndsAt, SEAT_LEASE_MS, seatCount, seatHeld, seatLapsed, seatRenewable, sweepSeats } from "./presence";
import { encryptTokenLogLine } from "./tokenLog";
import { sessionEntryNext, type SessionEntryNext } from "./entry";
import { createTicketQueue } from "./ticketQueue";

// The room Tutor is KnowledgeSystem's (2026-10-23): Portal keeps only the
// question queue and the room message. No prompt, model, key or provider call
// lives here; the room's answer is whatever KS streams back.
type TutorExchange = { question: string; answer: string; answeredAt: string };
// D4 (docs/phase1/ai-tutor-answer-layer.md): why the room's AI Tutor is
// unavailable, in the three words the room has copy for (tutorOff_*). The
// reason comes from KnowledgeSystem's own status (tutorAvailabilityFromKs);
// Portal no longer folds it into "offline".
export type RoomTutorOffReason = "no_key" | "provider_down" | "offline";
export type RoomTutorAvailability = { available: true } | { available: false; reason: RoomTutorOffReason };
type TutorAvailability = RoomTutorAvailability;

/**
 * D4: KS status → room status. KS not set up here → no_key; KS answering with an
 * error, too slowly or not at all → provider_down (try again shortly); the
 * course missing from KS or its Tutor not Online → offline.
 */
export function tutorAvailabilityFromKs(ks: { online: boolean; reason?: "not-configured" | "http-error" | "timeout" | "network" | "not-in-ks" | "not-online" }): RoomTutorAvailability {
  if (ks.online) return { available: true };
  if (ks.reason === "not-configured") return { available: false, reason: "no_key" };
  if (ks.reason === "http-error" || ks.reason === "timeout" || ks.reason === "network") return { available: false, reason: "provider_down" };
  return { available: false, reason: "offline" };
}
type TutorAnswerFailure = "busy" | "provider" | "offline";

export type CourseSummary = { id: string; title: string; slug: string; shortDescription?: string; titlesByLanguage?: Record<string, string> };
export type UserProfile = { id: string; displayName: string; email: string | null; locale: "en-GB" | "zh-CN" };

/** A Live Session notice routed through the Notification P0 catalogue. */
export type StudyGroupCatalogueNotice = {
  templateId: "LIVE_SESSION_BOOKED" | "LIVE_SESSION_REMINDER" | "LIVE_SESSION_CANCELLED" | "LIVE_SESSION_RESCHEDULED";
  /** Rendered template variables (session title, group, HKT date/time, link). */
  params: Record<string, unknown>;
  eventKey: string;
  /** Defaults to the template's own channels. */
  channels?: Array<"in_app" | "email">;
  deferReminderEmail?: boolean;
  moveId?: string;
  // Internal precondition, evaluated while serializing the notification write.
  plan?: { generation: number; current: () => Promise<boolean> };
  now?: string;
};

export type StudyGroupNotifyInput = {
  userId: string;
  title: string;
  body: string;
  sessionId?: string;
  copies?: LocalizedNotice;
  /**
   * Present when the notice is one of the five catalogue templates. The
   * runtime renders the operator's copy and applies the switch; title/body are
   * kept for the module-level contract and the reminders-strip marker.
   */
  catalogue?: StudyGroupCatalogueNotice;
};

export type StudyGroupDeps = {
  repository: StudyGroupRepository;
  now: () => Date;
  hasCourseAccess: (userId: string, courseId: string) => Promise<boolean>;
  courseAccess?: (userId: string, courseId: string) => Promise<{ course: CourseSummary | null; allowed: boolean }>;
  courseSummary: (courseId: string) => Promise<CourseSummary | null>;
  listCourseSummaries?: () => Promise<CourseSummary[]>;
  courseLessons?: (courseId: string, locale?: Locale) => Promise<Array<{ id: string; title: string }>>;
  accessibleCourses: (userId: string, locale?: Locale) => Promise<Array<CourseSummary & { shortDescription?: string }>>;
  userProfile: (userId: string) => Promise<UserProfile | null>;
  readDisplayNames?: (userIds: readonly string[]) => Promise<ReadonlyMap<string, string> | undefined>;
  wakeReschedules?: () => void;
  notify: (input: StudyGroupNotifyInput) => Promise<void>;
  /**
   * Whether the account can still be reached (Student Management, owner 2026-11-03): a deactivated account keeps its
   * memberships and plans, but reminders, reschedule and cancellation notices are not sent to it and its queued AI Tutor
   * questions are withdrawn when it is evicted. Absent means every account is reachable.
   */
  accountActive?: (userId: string) => Promise<boolean>;
  listReminders: (userId: string, locale?: "en-GB" | "zh-CN") => Promise<Array<{ body: string; createdAt: string; sessionId?: string; kind?: "rescheduled" }>>;
  // Withdraws the pending reminder rows a cancelling action invalidates
  // (BUG-0109 storage honesty; the read-side validity filter is the backstop).
  // Scoped to the given Live Sessions, optionally to one user, and to rows
  // recorded before `sentBefore` (a reschedule withdraws only the old time's
  // reminder). Optional so existing wiring keeps its shape; the runtime
  // always provides it.
  withdrawReminders?: (input: { sessionIds: string[]; userId?: string; planGenerations?: Record<string, number>; sentBefore?: string; move?: { id: string; startsAt: string } }) => Promise<void>;
  // `link` is the Live Session's own page (a deep link), when one can be
  // built; the T-10 reminder carries it so the recipient enters in one click.
  sendMail: (input: { to: string; subject: string; text: string; locale: "en-GB" | "zh-CN"; link?: string | null }) => Promise<void>;
  // The absolute URL of a Live Session's page in the recipient's language,
  // or null when no public origin is configured (the mail then goes without).
  sessionLink?: (sessionId: string, locale: "en-GB" | "zh-CN") => string | null;
  liveKit: { apiKey: string; apiSecret: string; url: string };
  liveKitProjects?: LiveKitProjectRegistry;
  liveKitGateway?: LiveKitRoomGateway;
  // `failure` (gateway incidents only) is the typed gateway class behind the
  // incident: provider_credentials_invalid covers both a secret the server
  // could not use (credential_unavailable) and a key LiveKit refused
  // (unauthorized), which need different fixes.
  liveKitIncidentReporter?: (input: { sessionId: string; projectId: string | null; code: LiveKitIncidentCode; source: "client" | "gateway"; failure?: LiveKitGatewayFailureCode }) => void;
  // Resolved lazily at issuance only: data operations must work on an
  // environment where the key is not configured yet (managed environments get
  // it injected from Secrets Manager; DEV resolves it on first real issuance).
  tokenLogKey: () => Buffer | null;
  // KS Lecture proxy (2026-10-23): the room Tutor asks KnowledgeSystem's
  // learner chat-stream, so the model/prompt/key stay the course AI Tutor's.
  // Absent (unit fixtures) means the room answers unavailable.
  tutorKs?: (input: { sessionId: string; courseId: string; message: string; locale: "en-GB" | "zh-CN"; history: Array<{ role: "user" | "assistant"; content: string }>; deadline: number; onProgress?: (text: string) => Promise<void> }) => Promise<string>;
  // KS course-level status (Online switch and why not, D4); checked before the
  // host enables the Tutor, again when the Host starts the Live Session, and
  // shown in the room while it is off.
  tutorStatus?: (courseId: string) => Promise<RoomTutorAvailability>;
  publishRoomChat?: (input: { room: string; text: string; projectId: string | null; messageId: string; mode: string; replyTo?: TutorReplyTo; reason?: string; sequence?: number }) => Promise<void>;
  // One redacted operational line (a fixed type and counts, never an id or
  // a name); the runtime writes it to the log stream.
  operationalLog?: (event: Record<string, unknown>) => void;
  // How long one drain keeps claiming new questions, how long a second drain
  // waits for a running one, and how long one claimed question may take to
  // answer (test seams; defaults TUTOR_DRAIN_BUDGET_MS, TUTOR_DRAIN_WAIT_MS
  // and TUTOR_ANSWER_BUDGET_MS).
  tutorDrainBudgetMs?: number;
  tutorDrainWaitMs?: number;
  tutorAnswerBudgetMs?: number;
  // Injectable scheduler for the failing context's own re-drain (test seam):
  // the default is an unref'd setTimeout so a pending retry never keeps the
  // process alive.
  scheduleRetry?: (run: () => void, delayMs: number) => void | ReturnType<typeof setTimeout>;
  /** Tests only: how long a precheck keeps its place in the entry queue. */
  entryOrderWaitMs?: number;
};

export type GroupView = StudyGroupRow & {
  role: GroupRole | null;
  memberCount: number;
  courseTitle: string;
  courseSlug: string;
  // False when the related Course is no longer published (QA M7): the title
  // and slug are then empty, and Discover leaves the group out.
  courseAvailable: boolean;
  live: boolean;
  /** KS 课程级 AI Tutor Online 状态（群详情页用于主持人开关） */
  tutorOnline?: boolean;
};

export type StudyGroupWebhookOutcome = Readonly<{ status: "processed" | "ignored" | "duplicate" }>;

// The room AI Tutor question shares the learning-page message cap (4000):
// without it, every extra character of a room question became model input
// (hunt M5). Enforced at enqueue, before anything is stored.
const TUTOR_REQUEST_MAX_LENGTH = 4000;

// AI Tutor fairness (QA 2026-10-19 N5): the room's questions are answered one
// at a time, so one member must not be able to queue dozens of model calls
// ahead of everyone else. Each member may have this many questions waiting
// for an answer, and may ask this many per minute.
export const TUTOR_PENDING_PER_USER = 2;
export const TUTOR_REQUESTS_PER_MINUTE = 5;
// The answer carries a short excerpt of the question it replies to.
const TUTOR_REPLY_QUOTE_MAX = 80;
// One drain claims new questions for at most this long, below the 60 s claim
// lease, then hands the rest to a fresh drain (QA M21): a long queue never
// keeps one drain, and its publishes, running past every lease. A drain that
// finds another one running waits at most TUTOR_DRAIN_WAIT_MS for it; the
// running drain claims whatever was queued meanwhile.
const TUTOR_DRAIN_BUDGET_MS = 45_000;
const TUTOR_DRAIN_WAIT_MS = 60_000;
// Settled outbox rows, tutor requests and webhook receipts older than this are pruned, at most this many per table per tick.
const HISTORY_RETENTION_DAYS = 30;
const HISTORY_PRUNE_LIMIT = 1000;
// One claimed question is answered within this long of its claim, every key
// it tries included, so its settle lands well inside the 60 s claim lease
// and no other instance re-claims it for a second paid call (QA r3 server 5).
const TUTOR_CLAIM_LEASE_SECONDS = 60;
const TUTOR_ANSWER_BUDGET_MS = 45_000;
// How long the room's "is the Tutor available" answer is reused.
const TUTOR_AVAILABILITY_CACHE_MS = 10_000;
// The Tutor's memory of a room holds at most this many exchanges.
const TUTOR_HISTORY_MAX = 12;
// A question is kept this long in the Tutor's memory of the room.
const TUTOR_HISTORY_QUESTION_MAX = 500;

// How many questions the room's AI Tutor answers before this one: the one it
// is answering now, then the waiting ones ahead in the fair order (0 = next).
function tutorQueuePosition(store: StudyGroupStore, row: { id: string; sessionId: string }) {
  const rows = store.tutorRequests.filter((item) => item.sessionId === row.sessionId);
  const waiting = rows.filter((item) => tutorRequestState(item) === "queued" || tutorRequestState(item) === "in_flight");
  // Turns count the asker's answered questions too, so order over all rows.
  const order = compareTutorFairOrder(rows);
  waiting.sort((left, right) => Number(tutorRequestState(right) === "in_flight") - Number(tutorRequestState(left) === "in_flight") || order(left, right));
  const index = waiting.findIndex((item) => item.id === row.id);
  return index < 0 ? 0 : index;
}

// The room's AI Tutor exchanges so far, oldest first, from the server's own
// records: each answered question joined to the room message its answer went
// out as. Unavailable answers are not part of the conversation.
function tutorHistory(store: StudyGroupStore, sessionId: string, excludeId: string): TutorExchange[] {
  const messages = new Map(store.outbox.filter((row) => row.sessionId === sessionId).map((row) => [row.dedupeKey, row.payload]));
  return store.tutorRequests
    .filter((row) => row.sessionId === sessionId && row.id !== excludeId && row.answeredAt && (row.status ?? "answered") === "answered")
    .sort((left, right) => (left.answeredAt ?? "").localeCompare(right.answeredAt ?? ""))
    .flatMap((row) => {
      const payload = messages.get(row.id);
      if (!payload || !payload.text || payload.mode === "unavailable") return [];
      return [{
        question: row.text.slice(0, TUTOR_HISTORY_QUESTION_MAX),
        answer: payload.text,
        answeredAt: row.answeredAt!
      }];
    })
    .slice(-TUTOR_HISTORY_MAX);
}

// The provider reads the sweep and the seat check may make (QA final review
// X-3, X-4): bounded in number and in time, so a slow provider can never hold
// a sweep or an entry for long. A read that fails or times out counts as no
// answer, and the lease rules decide alone, as before.
const PROVIDER_ROOM_CHECKS_PER_SWEEP = 10;
const PROVIDER_ROOM_CHECK_TIMEOUT_MS = 2_000;
// Entries that need the provider's word on one room share a single read for
// this long (QA r3 X-4 follow-up), so a burst of re-entries costs one call.
const PROVIDER_ROOM_READ_REUSE_MS = 3_000;

// How long a precheck keeps its place in the entry queue. The prechecks are reads,
// normally milliseconds; this only stops a hung one from holding others up.
const ENTRY_ORDER_WAIT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// KS answers every failure with a typed HTTP status; the room is told a coarse
// class only, never provider internals. 429 is the live-room quota, 403/409
// mean the course Tutor is closed or has no published version.
function ksFailure(error: unknown): TutorAnswerFailure {
  const status = (error as { status?: unknown } | null)?.status;
  if (status === 429) return "busy";
  if (status === 403 || status === 409) return "offline";
  return "provider";
}

// A provider failure the next try may not hit (QA M12): rate limiting or a
// network failure answers "temporarily unavailable, try again" rather than
// the configuration-class `unavailable`.
function liveKitFailure(error: LiveKitGatewayError, message: string) {
  return error.code === "rate_limited" || error.code === "unreachable"
    ? new StudyGroupError("livekit_temporarily_unavailable", "LiveKit is temporarily unavailable. Try again.")
    : new StudyGroupError("unavailable", message);
}

function tutorRequestPending(row: { status?: string; answeredAt?: string | null; inFlight: boolean }) {
  const status = row.status ?? (row.answeredAt ? "answered" : row.inFlight ? "in_flight" : "queued");
  return status === "queued" || status === "in_flight";
}

// Typed failure of the slice-2 webhook path (design §3 HTTP mapping): the
// route maps invalid_signature to 400 and webhook_unavailable to 503, and
// never leaks provider detail.
export class StudyGroupWebhookError extends Error {
  readonly code: "invalid_signature" | "webhook_unavailable";

  constructor(code: "invalid_signature" | "webhook_unavailable") {
    super("The webhook could not be accepted.");
    this.name = "StudyGroupWebhookError";
    this.code = code;
  }
}

// Request bodies are untrusted JSON: a field that is not text (a number, an
// object) is a validation failure, never a TypeError surfacing as a 500.
type ReminderJob = { generation?: number; plannedAt?: string; userId: string; sessionId: string; sessionTitle: string; groupTitle: string; startsAt: string };

// The row title is localised at write time and doubles as the reminders
// view's marker (hunt L1): the en-GB title must stay exactly this string.
function reminderCopy(job: ReminderJob, locale: string | undefined, now: Date) {
  const copies = reminderCopies(job, now);
  return locale === "zh-CN" ? copies["zh-CN"] : copies["en-GB"];
}

// A row the Study Group page shows later carries both languages: the reader's
// page may be in another language than the one the recipient had at write time.
export type LocalizedNotice = Record<"en-GB" | "zh-CN", { title: string; body: string }>;

function reminderCopies(job: ReminderJob, now: Date): LocalizedNotice {
  const minutes = Math.max(1, Math.ceil((Date.parse(job.startsAt) - now.getTime()) / 60_000));
  return {
    "zh-CN": { title: "直播课提醒", body: `学习小组“${job.groupTitle}”的 ${job.sessionTitle} 将在 ${minutes} 分钟后开始。` },
    "en-GB": { title: "Live Session reminder", body: `${job.sessionTitle} in the Study Group "${job.groupTitle}" starts in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.` }
  };
}

function rescheduleCopies(sessionTitle: string): LocalizedNotice {
  return {
    "zh-CN": { title: "直播课时间已更改", body: `${sessionTitle} 的开始时间已更改，请到学习小组查看新的时间。` },
    "en-GB": { title: "Live Session rescheduled", body: `The Start Time of ${sessionTitle} has changed. Open the Study Group to see the new time.` }
  };
}

/** The module-level copy for a booking notice; the catalogue renders the send. */
function bookedCopy(sessionTitle: string, groupTitle: string, locale: string | undefined) {
  return locale === "zh-CN"
    ? { title: "已预约直播课", body: `你已预约${groupTitle}的${sessionTitle}。` }
    : { title: "Live Session booked", body: `You've booked ${sessionTitle} in ${groupTitle}.` };
}

function clean(value: unknown) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new StudyGroupError("validation", "Invalid request.");
  return value.trim();
}

function boundedText(value: unknown, label: string, max: number) {
  const text = clean(value);
  if (text.length > max) throw new StudyGroupError("validation", `${label} is too long.`);
  return text;
}

function requireText(value: unknown, label: string, max: number) {
  const text = boundedText(value, label, max);
  if (!text) throw new StudyGroupError("validation", `${label} is required.`);
  return text;
}

function requiredValue(value: unknown, label: string) {
  const text = clean(value);
  if (!text) throw new StudyGroupError("validation", `${label} is required.`);
  return text;
}

// A Start Time is an instant: the client always sends ISO with an offset, and
// a bare local time would be read in the server's time zone. At most a year
// ahead, so a typo such as 9999 never becomes a session.
const START_TIME_MAX_AHEAD_MS = 366 * 24 * 60 * 60 * 1000;
const START_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function parseStartInstant(value: unknown) {
  const text = clean(value);
  const startsAt = new Date(text);
  if (!START_TIME_PATTERN.test(text) || Number.isNaN(startsAt.getTime())) throw new StudyGroupError("validation", "Start Time is required.");
  return startsAt;
}

function assertSchedulableStart(startsAt: Date, now: Date) {
  if (startsAt.getTime() <= now.getTime()) throw new StudyGroupError("start_in_past", "Start Time must be in the future.");
  if (startsAt.getTime() > now.getTime() + START_TIME_MAX_AHEAD_MS) throw new StudyGroupError("validation", "Start Time must be within a year.");
}

function parseStartTime(value: unknown, now: Date, stored?: string) {
  const startsAt = parseStartInstant(value);
  // Edit Session may resend the Start Time it showed: an unchanged time stays
  // valid after it has passed, so a late Host can still turn the AI Tutor off.
  if (stored === undefined || startsAt.getTime() !== new Date(stored).getTime()) assertSchedulableStart(startsAt, now);
  return startsAt;
}

const MAX_SCHEDULE_ALIASES = 16;
const SCHEDULE_EVENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function scheduledSessionId(actorUserId: string, groupId: string, clientEventId: unknown) {
  if (clientEventId === undefined) return undefined;
  if (typeof clientEventId !== "string" || clientEventId.length !== 36 || !SCHEDULE_EVENT_ID.test(clientEventId)) {
    throw new StudyGroupError("validation", "Client event ID must be a UUID.");
  }
  const hash = createHash("sha256")
    .update(JSON.stringify(["study-group-schedule-v1", actorUserId, groupId, clientEventId.toLowerCase()]))
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x80; // UUID version 8
  hash[8] = (hash[8] & 0x3f) | 0x80; // RFC variant
  const hex = hash.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// A lesson id is an id, not free text.
const RELATED_LESSON_ID_MAX = 200;
// Owner request 2026-10-30: Session Focus allows 300 characters (it was 50),
// mirrored by SESSION_FOCUS_MAX in the client.
const SESSION_FOCUS_MAX = 300;

function activeMembership(store: StudyGroupStore, groupId: string, userId: string | null) {
  return store.memberships.find((item) => item.groupId === groupId && item.userId === userId && !item.leftAt) || null;
}

function participant(store: StudyGroupStore, groupId: string, userId: string) {
  return roomIdentity(userId, activeMembership(store, groupId, userId)?.roomGeneration);
}

// Create actions are idempotent over a short window (QA 2026-10-19 N8 and
// BUG-0110): the same request submitted twice — a double click, a retry after
// a slow response, two tabs — returns the row the first one created instead
// of making a second one.
const DUPLICATE_SUBMIT_WINDOW_MS = 10_000;

function sameSubmitWindow(createdAt: string, now: string) {
  return Date.parse(now) - Date.parse(createdAt) < DUPLICATE_SUBMIT_WINDOW_MS;
}

function plannedCount(store: StudyGroupStore, sessionId: string) {
  return store.intents.filter((item) => item.sessionId === sessionId && !item.cancelledAt).length;
}

// The provider's view of one live room: who is connected, and when it was
// asked, so a seat taken after the read is never judged by it.
type RoomCheck = { session: LiveSessionRow; admissions: ReadonlyMap<string, string> };
type RoomRead = { identities: ReadonlySet<string>; readAt: string; admissions?: RoomCheck["admissions"] };

export function createStudyGroupService(deps: StudyGroupDeps) {
  // One entry queue per Live Session (review 2026-11-03 H3): admissions to a
  // room run one at a time in receipt order, and rooms never wait for each
  // other. Nothing slow runs inside a queue: the session lookup and the
  // course-access check are its preparation.
  const entryQueue = createTicketQueue({ maxPrepareMs: deps.entryOrderWaitMs ?? ENTRY_ORDER_WAIT_MS });
  type StartedSession = { store: StudyGroupStore; session: LiveSessionRow };
  type SessionProjection = Awaited<ReturnType<typeof sessionView>>;
  const startingSessions = new Map<string, {
    snapshot: Promise<StartedSession>;
    views: Map<boolean, Promise<SessionProjection>>;
  }>();
  // Per room: the shared provider read for entries (single flight, reused
  // briefly) and when the sweep last asked about it (oldest asked first).
  const roomReads = new Map<string, { at: number; read: Promise<RoomRead | null> }>();
  const roomCheckedAt = new Map<string, number>();
  const tutorDraining = new Set<string>();
  // Whether the room should offer the Tutor, cached briefly: every room page
  // polls the session, and a KS status read per poll would be wasteful.
  // One read at a time (concurrent room polls share it), and a generation
  // so an answer settling meanwhile invalidates a read already under way.
  const tutorAvailabilityCache = new Map<string, { at: number; value: TutorAvailability }>();
  const tutorAvailabilityReads = new Map<string, Promise<TutorAvailability>>();
  let tutorAvailabilityGeneration = 0;
  function invalidateTutorAvailability() {
    tutorAvailabilityCache.clear();
    tutorAvailabilityReads.clear();
    tutorAvailabilityGeneration += 1;
  }
  async function tutorAvailability(courseId?: string, options: { fresh?: boolean } = {}): Promise<TutorAvailability> {
    const key = courseId ?? "";
    // Only the course's KS status decides. A fixture without that status
    // (no course-level check wired) treats a configured KS proxy as available
    // and lets the answer path report any failure.
    if (!courseId) return { available: false, reason: "offline" };
    if (!deps.tutorStatus) return deps.tutorKs ? { available: true } : { available: false, reason: "offline" };
    const current = Date.now();
    const useCache = !options.fresh;
    if (useCache) {
      const cached = tutorAvailabilityCache.get(key);
      if (cached && current - cached.at < TUTOR_AVAILABILITY_CACHE_MS) return cached.value;
      const pending = tutorAvailabilityReads.get(key);
      if (pending) return pending;
    }
    const generation = tutorAvailabilityGeneration;
    const read = (async () => {
      let value: TutorAvailability;
      try {
        value = await withTimeout(deps.tutorStatus!(courseId), 2_500);
      } catch {
        // No answer in time (or the read failed): KS is in trouble, not the
        // course switched off, so the room says to try again shortly (D4).
        value = { available: false, reason: "provider_down" };
      }
      if (useCache && generation === tutorAvailabilityGeneration) {
        tutorAvailabilityCache.set(key, { at: current, value });
      }
      return value;
    })();
    if (useCache) {
      tutorAvailabilityReads.set(key, read);
      read.then(
        () => { if (tutorAvailabilityReads.get(key) === read) tutorAvailabilityReads.delete(key); },
        () => { if (tutorAvailabilityReads.get(key) === read) tutorAvailabilityReads.delete(key); }
      );
    }
    return read;
  }
  // One pending re-drain per session: a failed publish schedules its own
  // retry in this process with the same backoff the outbox row already
  // carries. The poll sweep exists only for work stranded by a process that
  // died — a live process never waits on it.
  const pendingTutorRetries = new Map<string, void | ReturnType<typeof setTimeout>>();
  function scheduleTutorRetry(sessionId: string, delayMs: number) {
    if (pendingTutorRetries.has(sessionId)) return;
    const schedule = deps.scheduleRetry ?? ((run: () => void, ms: number) => {
      const timer = setTimeout(run, ms);
      timer.unref();
      return timer;
    });
    pendingTutorRetries.set(sessionId, schedule(() => {
      pendingTutorRetries.delete(sessionId);
      void drainTutorSession(sessionId).catch(() => undefined);
    }, delayMs));
  }
  // Signature-rejection counter: counts are per-instance (each App Runner
  // instance counts only the rejections it saw; multi-instance aggregation is
  // acceptable for the alarm). Only invalid/missing signatures increment it —
  // never provider or store failures — and the runtime metrics timer drains it.
  let webhookRejectionCount = 0;

  // Shared drain body: deliverTutorAnswer is the inbound-ask path and
  // recoverTutorWork the stranded-work path; both run this same durable
  // claim/settle/outbox flow.
  async function drainTutorSession(sessionId: string) {
    // In-process anti-reentrancy only: the file store is single-process, and
    // the observable timing (a second drain waits, then finds nothing to
    // claim) stays as before. Correctness across instances is the durable
    // claim/settle/outbox flow below (design §3.2, hazard 2).
    const waitStarted = Date.now();
    for (;;) {
      if (!tutorDraining.has(sessionId)) {
        tutorDraining.add(sessionId);
        break;
      }
      if (Date.now() - waitStarted >= (deps.tutorDrainWaitMs ?? TUTOR_DRAIN_WAIT_MS)) return null;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    // The budget runs on the service clock (deps.now), like every other
    // business time here, so it can be tested without wall-clock races.
    const drainStarted = deps.now().getTime();
    const leaseOwner = randomUUID();
    let last: { text: string; mode: string } | null = null;
    // Publishes every due outbox row of this session. It runs after each
    // settle, so an answer reaches the room as soon as it exists instead of
    // waiting for the rest of the queue, and once more at the end for rows a
    // failed or dead process left behind.
    const flushOutbox = async () => {
      const publish = deps.publishRoomChat;
      if (!publish) return;
      for (;;) {
        const message = await deps.repository.claimNextOutboxMessage({ sessionId, leaseOwner, leaseSeconds: 60 });
        if (!message) break;
        try {
          // Legacy outbox rows predate the mode field; the client contract
          // reads a missing mode as "course".
          const mode = message.payload.mode || "course";
          await publish({
            room: message.payload.room,
            text: message.payload.text,
            projectId: message.payload.projectId || null,
            messageId: message.payload.messageId,
            mode,
            ...(message.payload.replyTo ? { replyTo: message.payload.replyTo } : {}),
            ...(message.payload.reason ? { reason: message.payload.reason } : {})
          });
          await deps.repository.markOutboxDelivered({ id: message.id, leaseOwner });
          last = { text: message.payload.text, mode };
        } catch (error) {
          // A failed publish never blocks the queue: the request is already
          // settled, and the failing context schedules its own re-drain with
          // the same backoff the durable row carries (the failed row is not
          // due, so the loop simply skips it). The poll sweep is only for
          // work stranded by a process that died.
          const retryDelaySeconds = Math.min(30, 5 * Math.max(1, message.attempts));
          await deps.repository.markOutboxFailed({
            id: message.id,
            leaseOwner,
            failureClass: error instanceof LiveKitGatewayError ? error.code : "publish_failed",
            maxAttempts: 5,
            retryDelaySeconds
          });
          if (message.attempts < 5) scheduleTutorRetry(sessionId, retryDelaySeconds * 1000);
        }
      }
    };
    try {
      for (;;) {
        if (deps.now().getTime() - drainStarted >= (deps.tutorDrainBudgetMs ?? TUTOR_DRAIN_BUDGET_MS)) {
          // Out of budget: a fresh drain takes the rest of the queue.
          scheduleTutorRetry(sessionId, 1_000);
          break;
        }
        // Claim before any provider work: at most one in-flight item per
        // session, lease-bounded, receipt-ordered across all instances.
        const item = await deps.repository.claimNextTutorRequest({
          sessionId,
          leaseOwner,
          leaseSeconds: TUTOR_CLAIM_LEASE_SECONDS,
          maxAttempts: 5
        });
        if (!item) break;
        const answerBy = Date.now() + (deps.tutorAnswerBudgetMs ?? TUTOR_ANSWER_BUDGET_MS);
        const snapshot = await deps.repository.read({ session: sessionId });
        const session = snapshot.sessions.find((entry) => entry.id === sessionId && entry.status !== "removed");
        if (!session) {
          // The room was removed after the question was queued; the item can
          // never be answered, and settling it keeps the store free of strands.
          await deps.repository.settleTutorRequest({ id: item.id, leaseOwner, outcome: { status: "dead_letter", terminalReason: "session_removed" } });
          continue;
        }
        if (session.status !== "live") {
          // The session ended while the question waited: nobody is left in
          // the room to read an answer, so no model call is spent on it.
          await deps.repository.settleTutorRequest({ id: item.id, leaseOwner, outcome: { status: "dead_letter", terminalReason: "session_ended" } });
          continue;
        }
        if (!activeMembership(snapshot, session.groupId, item.userId)) {
          // The asker left the group while the question waited: the room is no
          // longer theirs, so no model call is spent and nothing is posted.
          await deps.repository.settleTutorRequest({ id: item.id, leaseOwner, outcome: { status: "dead_letter", terminalReason: "member_left" } });
          continue;
        }
        // A failing profile read must not strand the item in flight until its
        // lease runs out, holding the asker's pending slot and the questions
        // behind it (QA r3-ops): the answer goes out without a name.
        const asker = await deps.userProfile(item.userId).catch(() => null);
        const question = item.text.length > TUTOR_REPLY_QUOTE_MAX ? `${item.text.slice(0, TUTOR_REPLY_QUOTE_MAX - 1)}…` : item.text;
        const replyTo: TutorReplyTo = { name: asker?.displayName || "", question };
        // The answer comes from KnowledgeSystem's course AI Tutor (2026-10-23):
        // Portal holds no prompt, model, key or course corpus. Only the @AI
        // Tutor question and earlier @AI Tutor exchanges reach KS; ordinary
        // room chat is never included. The call runs outside every transaction
        // and lock; the claim lease guards the window.
        const group = snapshot.groups.find((entry) => entry.id === session.groupId);
        const history = tutorHistory(snapshot, session.id, item.id);
        const ksTutor = deps.tutorKs;
        const startedAt = deps.now().getTime();
        let text = "";
        let failure: TutorAnswerFailure | null = null;
        let progressSequence = 0;
        if (!ksTutor || !group) {
          failure = "offline";
        } else {
          try {
            text = (await ksTutor({
              sessionId: session.id,
              courseId: group.courseId,
              message: item.text,
              locale: asker?.locale ?? "en-GB",
              history: history.flatMap((exchange) => [
                { role: "user" as const, content: exchange.question },
                { role: "assistant" as const, content: exchange.answer }
              ]).slice(-10),
              deadline: answerBy,
              onProgress: deps.publishRoomChat ? async (partial) => {
                try {
                  await deps.publishRoomChat!({ room: session.id, projectId: session.liveKitProjectId, messageId: item.id, text: partial, mode: "progress", sequence: ++progressSequence, replyTo });
                } catch {
                  // The durable final answer still publishes through the outbox.
                }
              } : undefined
            })).trim();
            if (!text) failure = "provider";
          } catch (error) {
            failure = ksFailure(error);
          }
        }
        const latencyMs = deps.now().getTime() - startedAt;
        invalidateTutorAvailability();
        // One redacted line per question: the outcome class and the answer's
        // length, never an id, a name, the question or any answer text.
        deps.operationalLog?.({
          type: "study_group.tutor_answer",
          outcome: failure ? "failed" : "answered",
          ...(failure ? { reason: failure } : { characters: text.length }),
          latencyMs
        });
        const reply: { text: string; mode: "course" | "unavailable" } = failure ? { text: "", mode: "unavailable" } : { text, mode: "course" };
        // Settle with the outbox row in one transaction; the publish below is
        // at-least-once and retried on a later drain if it fails. Every item
        // settles as answered and produces exactly one room message — an
        // unavailable one (empty text, mode "unavailable", and the failure
        // class as `reason`) when KS could not answer, so the client can show
        // its own "temporarily unavailable" copy instead of nothing.
        await deps.repository.settleTutorRequest({
          id: item.id,
          leaseOwner,
          outcome: { status: "answered", terminalReason: failure ? "model_failed" : "answered" },
          outbox: {
            room: session.id,
            projectId: session.liveKitProjectId ?? "",
            text: reply.text,
            messageId: item.id,
            mode: reply.mode,
            replyTo,
            ...(failure ? { reason: failure } : {})
          }
        });
        if (!deps.publishRoomChat) last = { text: reply.text, mode: reply.mode };
        await flushOutbox();
      }
      await flushOutbox();
      return last;
    } finally {
      tutorDraining.delete(sessionId);
    }
  }

  function emitLiveKitIncident(input: { sessionId: string; projectId: string | null; code: LiveKitIncidentCode; source: "client" | "gateway"; failure?: LiveKitGatewayFailureCode }) {
    try {
      deps.liveKitIncidentReporter?.(input);
    } catch {
      // Observability must never turn a recoverable meeting failure into a user failure.
    }
  }

  function groupIsLive(store: StudyGroupStore, groupId: string) {
    return store.sessions.some((session) => session.groupId === groupId && effectiveSessionState(session, deps.now()) === "live");
  }

  // Use a single course projection for both the summary and the viewer's grant.
  async function courseAccess(userId: string, courseId: string) {
    if (deps.courseAccess) return deps.courseAccess(userId, courseId);
    const course = await deps.courseSummary(courseId);
    return { course, allowed: await deps.hasCourseAccess(userId, courseId) };
  }

  // A list shares one lazy snapshot, indexed by canonical course ID. Single
  // lookups remain available for adapters that do not expose a bulk read.
  function courseSummaries() {
    const load = deps.listCourseSummaries;
    if (load) {
      let courses: Promise<Map<string, CourseSummary>> | undefined;
      return async (courseId: string) => {
        courses ??= load().then(rows => {
          const byId = new Map<string, CourseSummary>();
          for (const row of rows) byId.set(row.id, row);
          return byId;
        });
        return (await courses).get(courseId) ?? null;
      };
    }
    const cache = new Map<string, ReturnType<StudyGroupDeps["courseSummary"]>>();
    return (courseId: string) => {
      let summary = cache.get(courseId);
      if (!summary) {
        summary = deps.courseSummary(courseId);
        cache.set(courseId, summary);
      }
      return summary;
    };
  }

  async function toView(group: StudyGroupRow, store: StudyGroupStore, memberCount: number, role: GroupRole | null, courseSummary = deps.courseSummary, locale?: Locale): Promise<GroupView> {
    const course = await courseSummary(group.courseId);
    return groupView({ group, role, memberCount, live: groupIsLive(store, group.id) }, course, locale);
  }

  function groupView({ group, role, memberCount, live }: GroupCard, course: CourseSummary | null, locale?: Locale): GroupView {
    return {
      ...group,
      role,
      memberCount,
      courseTitle: course && locale ? localizedCourseTitle(course, locale) : course?.title || "",
      courseSlug: course?.slug || "",
      courseAvailable: Boolean(course),
      live
    };
  }

  // The seats a member who is not the Host can still take (QA final review
  // F-2): before the start one seat stays the Host's until the Host holds
  // one (the reservation in seat()), so "5/6" is already full for a member.
  // A session nobody can enter has none: not yet Starting Soon, ended, or a
  // waiting room past its planned end (QA r3 server 4, the B6 rule).
  function seatsOpen(store: StudyGroupStore, session: LiveSessionRow, state: EffectiveSessionState | "removed") {
    if (state === "completed" || state === "removed") return 0;
    const now = deps.now();
    if (!seatRenewable(session, now)) return 0;
    const seats = seatCount(store, session.id, now);
    const hostUserId = store.groups.find((item) => item.id === session.groupId)?.hostUserId;
    const reserved = state !== "live" && !store.presences.some((item) => item.sessionId === session.id && item.userId === hostUserId && seatHeld(item, now)) ? 1 : 0;
    return Math.max(0, session.maxParticipants - seats - reserved);
  }

  async function readDisplayName(userId: string): Promise<string> {
    const profile = await deps.userProfile(userId);
    return profile?.displayName || "";
  }

  function sessionAttendeeIds(store: StudyGroupStore, sessionId: string, state: EffectiveSessionState | "removed", now: Date) {
    // PRD 6.6: View attendees shows the PLANNED attendees for an unstarted
    // Session and actual attendees once the Session is live or completed.
    // Starting Soon is still unstarted; entered waiting users count towards
    // occupancy (BR-033) but do not replace the planned list yet. A completed
    // Session lists who was in the call: someone who only waited before the
    // start and left never attended it.
    const showActual = state === "live" || state === "completed";
    const people = showActual
      ? store.presences.filter((item) => item.sessionId === sessionId && item.enteredAt && (state === "completed" ? item.phase === "live" : seatHeld(item, now)))
      : store.intents.filter((item) => item.sessionId === sessionId && !item.cancelledAt);
    return people.map((person) => person.userId);
  }

  async function sessionView(
    store: StudyGroupStore,
    session: LiveSessionRow,
    actorUserId: string,
    options: { displayNames?: ReadonlyMap<string, string>; includeTutorStatus?: boolean; snapshotTime?: Date; attendeeIds?: string[] } = {}
  ) {
    const { displayNames, includeTutorStatus = true, snapshotTime = deps.now() } = options;
    const state = effectiveSessionState(session, snapshotTime);
    if (state === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
    const attendees = [];
    for (const userId of options.attendeeIds ?? sessionAttendeeIds(store, session.id, state, snapshotTime)) {
      const displayName = displayNames ? displayNames.get(userId) || "" : await readDisplayName(userId);
      attendees.push({ userId, displayName });
    }
    const tutorGroup = store.groups.find((item) => item.id === session.groupId);
    return {
      id: session.id,
      groupId: session.groupId,
      title: session.title,
      relatedLessonId: session.relatedLessonId,
      startsAt: session.startsAt,
      durationSeconds: session.durationSeconds,
      maxParticipants: session.maxParticipants,
      focus: session.focus,
      aiTutorEnabled: session.aiTutorEnabled,
      startedAt: session.startedAt,
      state: state as EffectiveSessionState,
      occupancy: seatCount(store, session.id, deps.now()),
      seatsOpen: seatsOpen(store, session, state),
      // The viewer already holds a seat (a reload, a second tab): entering
      // again renews it, so a full session is still open to them (QA r3
      // groups 2).
      viewerSeated: store.presences.some((item) => item.sessionId === session.id && item.userId === actorUserId && seatHeld(item, deps.now())),
      plannedCount: plannedCount(store, session.id),
      viewerPlanned: store.intents.some((item) => item.sessionId === session.id && item.userId === actorUserId && !item.cancelledAt),
      attendees,
      // Whether the room offers the AI Tutor right now, and if not why (tutor
      // infra 2026-10-20): decided here, so the room only renders it. Only a
      // live session with the Tutor enabled carries it.
      ...(state === "live" && session.aiTutorEnabled ? {
        ...(includeTutorStatus ? { tutor: await tutorAvailability(tutorGroup?.courseId ?? "") } : {}),
        // The viewer's own questions still waiting, each with how many the
        // Tutor answers first (0 = being answered or next).
        viewerTutorQuestions: store.tutorRequests
          .filter((item) => item.sessionId === session.id && item.userId === actorUserId && (tutorRequestState(item) === "queued" || tutorRequestState(item) === "in_flight"))
          .map((item) => ({ id: item.id, position: tutorQueuePosition(store, item), answering: tutorRequestState(item) === "in_flight" }))
      } : {})
    };
  }

  function requireOpenSession(store: StudyGroupStore, sessionId: string, actorUserId: string) {
    const session = store.sessions.find((item) => item.id === sessionId);
    if (!session || session.status === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
    const group = store.groups.find((item) => item.id === session.groupId && item.status === "active");
    if (!group) throw new StudyGroupError("not_found", "Study Group was not found.");
    const membership = activeMembership(store, group.id, actorUserId);
    if (!membership) throw new StudyGroupError("forbidden", "Join the Study Group first.");
    return { session, group, membership };
  }

  function requireTokenSeat(store: StudyGroupStore, input: { sessionId: string; actorUserId: string }, expectedEntry?: string) {
    const room = requireOpenSession(store, input.sessionId, input.actorUserId);
    const now = deps.now();
    const state = effectiveSessionState(room.session, now);
    if (state === "completed") throw new StudyGroupError("session_unavailable", "This Live Session has ended.");
    if (state !== "live") throw new StudyGroupError("session_not_open", "LiveKit tokens are available only after the Host starts the Live Session.");
    const enteredAt = store.presences.find((row) => row.sessionId === input.sessionId && row.userId === input.actorUserId && seatHeld(row, now))?.enteredAt;
    if (!enteredAt || (expectedEntry !== undefined && enteredAt !== expectedEntry)) {
      throw new StudyGroupError("forbidden", "Enter the Live Session before requesting a token.");
    }
    return { ...room, enteredAt };
  }

  function readSessionAction(view: SessionActionProjection) {
    return deps.repository.readView?.(view) ?? deps.repository.read({ session: view.session });
  }

  function updateSessionAction<T>(view: SessionActionProjection, mutate: (store: StudyGroupStore) => T) {
    return deps.repository.updateView?.(view, mutate) ?? deps.repository.update(mutate, { session: view.session });
  }

  // One admission decision, made under the write lock. `inRoom` is the
  // provider's view of the room when the caller has already been sent to ask
  // for it (enterSession); undefined means nobody asked yet, and then a
  // caller who needs it gets `{ roomCheck }` back instead of a refusal.
  // Before the entry queue: the session must exist and the caller must hold
  // course access. Both are slow reads (the store, the entitlement aggregate)
  // and neither belongs inside a queue other callers wait on.
  async function admissionPrecheck(input: { actorUserId: string; sessionId: string }) {
    const snapshot = await readSessionAction({ action: "state", session: input.sessionId });
    const pending = snapshot.sessions.find((item) => item.id === input.sessionId);
    if (!pending || pending.status === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
    const courseId = snapshot.groups.find((item) => item.id === pending.groupId)?.courseId || "";
    if (!await deps.hasCourseAccess(input.actorUserId, courseId)) throw new StudyGroupError("course_access_required", "Valid Course access is required.");
  }

  async function seat(input: { actorUserId: string; sessionId: string; requestedAt: string }, inRoom?: RoomRead | null): Promise<{ occupancy: number } | { roomCheck: RoomCheck }> {
    const projection = { action: "enter", session: input.sessionId, userId: input.actorUserId } as const;
    const outcome = await updateSessionAction<{ occupancy: number } | { notOpen: string } | { roomCheck: RoomCheck }>(projection, (store) => {
      const now = deps.now();
      const { session, group } = requireOpenSession(store, input.sessionId, input.actorUserId);
      const state = effectiveSessionState(session, now);
      if (state === "completed") throw new StudyGroupError("session_unavailable", "This Live Session has ended.");
      // Seats are leases (presence.ts): write down the lapsed ones first so
      // every count below, and the stored occupancy, is the real one.
      closeLapsedSeats(store, now, session.id);
      const existing = store.presences.find((item) => item.sessionId === session.id && item.userId === input.actorUserId);
      if (!seatRenewable(session, now)) {
        // A session that holds no seat now (moved back out of Starting Soon,
        // or a waiting room past its planned end) releases the caller's seat
        // (committed, then refused outside the write) instead of renewing it
        // (QA final review B6, X-2; r3 server 7c).
        if (existing && seatHeld(existing, now)) existing.leftAt = now.toISOString();
        return { notOpen: state === "scheduled" ? "The Live Session is not open yet." : "This Live Session was not started." };
      }
      let seats = seatCount(store, session.id, now);
      if (existing && seatHeld(existing, now)) {
        // Entering while already seated (a reload, a second tab): the same
        // seat, its lease renewed.
        existing.requestedAt = input.requestedAt;
        existing.lastSeenAt = now.toISOString();
        return { occupancy: seats };
      }
      if (missedUnstarted(session, now, seats)) throw new StudyGroupError("session_not_open", "This Live Session was not started.");
      if (seats >= session.maxParticipants) {
        // A full live room may be full of leases, not of people: a member
        // whose heartbeats failed lost the seat to someone who then could
        // never connect (the provider's room was full), and was refused on
        // coming back while still in the call (QA final review X-4). Only
        // such a member, whose own seat ran out, has the provider asked who
        // is really in the room, and never inside the entry queue (r3 X-4):
        // the caller asks and comes back with the answer.
        if (state === "live" && inRoom === undefined && existing && seatLapsed(existing, now) && providerCanList(session)) {
          // The provider check happens outside the queue. A timestamp alone
          // cannot distinguish a previous holder from a new same-tick entry.
          const admissions = new Map(store.presences
            .filter(item => item.sessionId === session.id && seatHeld(item, now))
            .map(item => [item.id, item.enteredAt ?? ""] as const));
          return { roomCheck: { session, admissions } };
        }
        // The caller is in the provider's room: the seat goes back to them
        // from the newest holder who is not in it and entered before the
        // read. Anyone else, or any room the provider could not answer for,
        // finds the session full.
        const displaced = state === "live" && inRoom?.identities.has(participant(store, group.id, input.actorUserId))
          ? store.presences
            .filter((item) => item.sessionId === session.id && item.userId !== input.actorUserId && seatHeld(item, now) && !inRoom.identities.has(participant(store, group.id, item.userId)) &&
              (item.enteredAt ?? "") <= inRoom.readAt && inRoom.admissions?.get(item.id) === (item.enteredAt ?? ""))
            .sort((left, right) => (right.enteredAt ?? "").localeCompare(left.enteredAt ?? ""))[0]
          : undefined;
        if (!displaced) throw new StudyGroupError("session_full", "Session Full.");
        displaced.leftAt = now.toISOString();
        seats -= 1;
      }
      // Before the start the Host's seat is reserved: members waiting may fill
      // every other seat, never the Host's, so the Host can always open their
      // own session (QA 2026-10-19 N7, owner decision).
      const hostSeated = store.presences.some((item) => item.sessionId === session.id && item.userId === group.hostUserId && seatHeld(item, now));
      if (state === "starting_soon" && input.actorUserId !== group.hostUserId && !hostSeated && seats >= session.maxParticipants - 1) {
        throw new StudyGroupError("session_full", "Session Full.");
      }
      const seenAt = now.toISOString();
      const previousEntryMs = Date.parse(existing?.enteredAt ?? "");
      // Reusing a row can happen at the previous entry's same clock tick.
      // Keep the admission stamp ordered without extending the lease clock.
      const enteredAt = previousEntryMs >= now.getTime() ? new Date(previousEntryMs + 1).toISOString() : seenAt;
      if (existing) {
        existing.leftAt = null;
        existing.requestedAt = input.requestedAt;
        existing.enteredAt = enteredAt;
        existing.lastSeenAt = seenAt;
        existing.phase = state === "live" ? "live" : "waiting";
        existing.liveKitParticipantSid = null;
      } else {
        store.presences.push({
          id: randomUUID(),
          sessionId: session.id,
          userId: input.actorUserId,
          requestedAt: input.requestedAt,
          enteredAt,
          lastSeenAt: enteredAt,
          leftAt: null,
          phase: state === "live" ? "live" : "waiting",
          liveKitParticipantSid: null
        });
      }
      return { occupancy: seats + 1 };
    });
    if ("notOpen" in outcome) throw new StudyGroupError("session_not_open", outcome.notOpen);
    return outcome;
  }

  // Entry: admissions run one at a time in receipt order (the entry queue),
  // and nothing slow runs inside it. The provider read X-4 needs happens
  // between two turns in the queue, for that caller only.
  async function enterSession(input: { actorUserId: string; sessionId: string; requestedAt: string }) {
    let outcome = await entryQueue.enter(input.sessionId, () => admissionPrecheck(input), () => seat(input));
    if ("roomCheck" in outcome) {
      const inRoom = await sharedRoomRead(outcome.roomCheck);
      outcome = await entryQueue.enter(input.sessionId, async () => undefined, () => seat(input, inRoom));
    }
    if ("roomCheck" in outcome) throw new StudyGroupError("session_full", "Session Full.");
    return outcome;
  }

  // Design §3.2 "Session project assignment": the durable first-wins
  // assignment is written BEFORE any provider call, so a crashed or racing
  // start can never pick a different project. `credential_unavailable` and
  // `unauthorized` are definitive (no room can exist on that project), so the
  // assignment may CAS-advance to the next candidate; `unreachable`,
  // `rate_limited` and `unverified` are ambiguous, pin the assignment, and
  // surface `unavailable` for a retry against the same project.
  async function provisionProject(current: LiveSessionRow, projects: LiveKitProjectRegistry, gateway: LiveKitRoomGateway) {
    await projects.refresh?.();
    const activeProjectCount = projects.diagnostics().filter((project) => project.state === "active").length;
    const excluded = new Set<string>();
    let pinned: string | null = current.liveKitProjectId;
    for (let attempt = 0; attempt < activeProjectCount; attempt += 1) {
      if (!pinned && excluded.size >= activeProjectCount) break;
      const candidateId = pinned ?? projects.selectForNewSession({ sessionId: current.id, excludeProjectIds: excluded }).id;
      const assigned = await deps.repository.update((store) => {
        const row = store.sessions.find((item) => item.id === current.id);
        if (!row || row.status === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
        row.liveKitProjectId ??= candidateId;
        return row.liveKitProjectId ?? candidateId;
      }, { session: current.id });
      try {
        await gateway.ensureRoom({ project: projects.getAssigned(assigned), room: current.id, maxParticipants: current.maxParticipants });
        return assigned;
      } catch (error) {
        if (!(error instanceof LiveKitGatewayError)) throw error;
        emitLiveKitIncident({
          sessionId: current.id,
          projectId: assigned,
          code: classifyLiveKitIncident({ source: "gateway", code: error.code, phase: pinned ? "existing_room" : "new_room" }).code,
          source: "gateway",
          failure: error.code
        });
        if (error.code !== "credential_unavailable" && error.code !== "unauthorized") {
          // A room may exist on this project. Keep the durable assignment so a
          // retry provisions against the same project.
          throw liveKitFailure(error, "LiveKit cannot create this room right now.");
        }
        await deps.repository.update((store) => {
          const row = store.sessions.find((item) => item.id === current.id);
          if (row && row.liveKitProjectId === assigned) row.liveKitProjectId = null;
        }, { session: current.id });
        excluded.add(assigned);
        pinned = null;
      }
    }
    throw new StudyGroupError("unavailable", "No LiveKit project can create this room right now.");
  }

  // A deactivated account is skipped by every notice (in-app and mail); a
  // lookup failure counts as reachable so an outage never silences reminders.
  async function reachable(userId: string) {
    if (!deps.accountActive) return true;
    try { return await deps.accountActive(userId); } catch { return true; }
  }

  // The template variables for a Live Session notice: the operator copy is
  // rendered by the notification catalogue at send time, with the recipient's
  // language and the Session's page deep link.
  function noticeParams(session: { id: string; title: string; startsAt: string }, groupTitle: string, locale?: "en-GB" | "zh-CN") {
    return {
      session_title: session.title,
      group_name: groupTitle,
      session_date: session.startsAt,
      session_time: session.startsAt,
      session_link: deps.sessionLink?.(session.id, locale || "en-GB") ?? null,
    };
  }

  function recordReminder(store: StudyGroupStore, sessionId: string, userId: string, sentAt: string) {
    const existing = store.reminders.find((item) => item.sessionId === sessionId && item.userId === userId);
    if (existing) existing.sentAt = sentAt;
    else store.reminders.push({ id: randomUUID(), sessionId, userId, sentAt });
  }

  function planGuard(job: Pick<ReminderJob, "userId" | "sessionId" | "startsAt" | "generation">) {
    const { generation, sessionId, userId, startsAt } = job;
    if (generation === undefined) return; // The host has no attendance intent.
    return {
      generation,
      // Local file repository only. PostgreSQL reuses the caller's transaction.
      current: async () => {
        const store = await sessionCardStore(sessionId);
        const session = store.sessions.find(s => s.id === sessionId);
        return Boolean(session && session.status === "scheduled" && session.startsAt === startsAt &&
          store.groups.some(g => g.id === session.groupId && g.status === "active") &&
          activeMembership(store, session.groupId, userId) && store.intents.some(i => i.sessionId === sessionId &&
            i.userId === userId && !i.cancelledAt && (i.planGeneration ?? 0) === generation));
      },
    };
  }

  function sendReminder(job: ReminderJob, locale: UserProfile["locale"] | undefined, now: Date, move?: PendingReschedule) {
    const copy = reminderCopy(job, locale, now);
    return deps.notify({
      userId: job.userId,
      title: copy.title,
      body: copy.body,
      sessionId: job.sessionId,
      copies: reminderCopies(job, now),
      catalogue: {
        templateId: "LIVE_SESSION_REMINDER",
        params: noticeParams({ id: job.sessionId, title: job.sessionTitle, startsAt: job.startsAt }, job.groupTitle, locale),
        eventKey: `live-session-reminder:${job.sessionId}:${job.userId}:${job.startsAt}${move ? `:move:${move.id}` : ""}`,
        channels: ["in_app", "email"],
        deferReminderEmail: Boolean(move),
        moveId: move?.id,
        plan: planGuard(job),
        now: move && move.movedAt > now.toISOString() ? move.movedAt : now.toISOString(),
      },
    });
  }

  function readActivity(now: Date) {
    return deps.repository.readView?.({ activity: now }) ?? deps.repository.read();
  }

  function updateActivity<T>(now: Date, mutate: (store: StudyGroupStore) => T) {
    return deps.repository.updateView?.({ activity: now }, mutate) ?? deps.repository.update(mutate);
  }

  // Generation is stable even when two bookings share a clock tick. Older
  // jobs may only carry a booking timestamp or the original move cutoff.
  function moveOwnsBooking(move: PendingReschedule, intent: AttendanceIntentRow) {
    if (move.planGenerations) return move.planGenerations[intent.userId] === (intent.planGeneration ?? 0);
    return move.plannedAtByUser ? move.plannedAtByUser[intent.userId] === intent.plannedAt : intent.plannedAt <= move.movedAt;
  }

  function moveRecipient(store: StudyGroupStore, session: LiveSessionRow, move: PendingReschedule, userId: string) {
    if (session.status !== "scheduled" || session.startsAt !== move.startsAt) return;
    const group = store.groups.find(row => row.id === session.groupId && row.status === "active");
    if (!group || !activeMembership(store, group.id, userId)) return;
    if (group.hostUserId === userId) return group;
    const intent = store.intents.find(row => row.sessionId === session.id && row.userId === userId && !row.cancelledAt);
    if (intent && moveOwnsBooking(move, intent)) return group;
  }

  async function dispatchDueReminders(snapshot?: StudyGroupStore) {
    const now = deps.now();
    const dueJobs = (store: StudyGroupStore, record: boolean) => {
      const jobs: ReminderJob[] = [];
      for (const session of store.sessions) {
        if (session.status !== "scheduled") continue;
        const startsAt = new Date(session.startsAt).getTime();
        if (now.getTime() < startsAt - STARTING_SOON_MS || now.getTime() >= startsAt) continue;
        const group = store.groups.find((item) => item.id === session.groupId && item.status === "active");
        if (!group) continue;
        const audience = new Map<string, AttendanceIntentRow | undefined>([[group.hostUserId, undefined]]);
        for (const intent of store.intents) {
          if (intent.sessionId === session.id && !intent.cancelledAt && intent.userId !== group.hostUserId) audience.set(intent.userId, intent);
        }
        for (const [userId, intent] of audience) {
          const generation = intent ? intent.planGeneration ?? 0 : undefined;
          if (!activeMembership(store, group.id, userId)) continue;
          // The move owns its T-10 reminders until their catalogue rows commit.
          // New bookings and other sessions remain eligible on ordinary ticks.
          const move = session.pendingReschedule;
          if (move?.remind.includes(userId) && (!intent || moveOwnsBooking(move, intent))) continue;
          // One reminder per Start Time, not per Session (QA 2026-10-19 N9):
          // a reminder sent before the current reminder window belongs to a
          // Start Time the Host has since moved, so the new time gets its
          // own. The row is reused (one row per user and session, UNIQUE in
          // PostgreSQL), its sentAt moved to this send.
          const existing = store.reminders.find((item) => item.sessionId === session.id && item.userId === userId);
          if (existing && Date.parse(existing.sentAt) >= startsAt - STARTING_SOON_MS) continue;
          if (record) recordReminder(store, session.id, userId, now.toISOString());
          jobs.push({ userId, generation, plannedAt: intent?.plannedAt, sessionId: session.id, sessionTitle: session.title, groupTitle: group.title, startsAt: session.startsAt });
        }
      }
      return jobs;
    };
    const view = { reminderTick: now };
    const readDueSessions = () => deps.repository.readView?.(view) ?? deps.repository.read();
    if (dueJobs(snapshot ?? await readDueSessions(), false).length === 0) return;
    const claim = (store: StudyGroupStore) => dueJobs(store, true);
    const due = await (deps.repository.updateView?.(view, claim) ?? deps.repository.update(claim));
    if (due.length === 0) return;
    const profiles = await Promise.all(due.map((job) => deps.userProfile(job.userId).catch(() => null)));
    for (const [index, job] of due.entries()) {
      if (!(await reachable(job.userId))) continue;
      // Account lookup or the previous recipient may have waited through a
      // cancellation and rebooking. Check the captured booking before handing
      // it to the catalogue, which checks the generation again at commit.
      try {
        const current = await readSessionAction({ action: "attendance", session: job.sessionId, userId: job.userId });
        const session = current.sessions.find(s => s.id === job.sessionId);
        if (!session || session.status !== "scheduled" || session.startsAt !== job.startsAt
          || deps.now().getTime() >= Date.parse(job.startsAt)) continue;
        const group = current.groups.find(g => g.id === session.groupId && g.status === "active");
        if (!group || !activeMembership(current, group.id, job.userId)) continue;
        if (job.generation === undefined ? group.hostUserId !== job.userId : !current.intents.some(intent =>
          intent.sessionId === job.sessionId && intent.userId === job.userId && !intent.cancelledAt &&
          intent.plannedAt === job.plannedAt && (intent.planGeneration ?? 0) === job.generation)) continue;
        await sendReminder(job, profiles[index]?.locale, now);
      } catch {
        // Best-effort per recipient; the reminder row is already written.
      }
    }
  }

  // Recheck the lease, start and attendance AFTER the potentially slow profile
  // read. Replayed catalogue writes use the same event key even after a crash
  // between creating the notification and settling this session's lease.
  async function deliverMove(sessionId: string, pending: PendingReschedule, userId: string, reminder: boolean) {
    if (deps.accountActive && !await withTimeout(deps.accountActive(userId), 5_000)) return;
    const profile = await withTimeout(deps.userProfile(userId), 5_000);
    const current = await withTimeout(readSessionAction({ action: "attendance", session: sessionId, userId }), 5_000);
    const session = current.sessions.find((row) => row.id === sessionId);
    const now = deps.now();
    if (!session || session.pendingReschedule?.leaseOwner !== pending.leaseOwner ||
        session.status !== "scheduled" || session.startsAt !== pending.startsAt ||
        now.getTime() >= Date.parse(session.startsAt) || now.getTime() >= Date.parse(pending.availableAt)) return;
    const group = moveRecipient(current, session, pending, userId);
    if (!group) return;
    const generation = userId === group.hostUserId ? undefined : pending.planGenerations?.[userId] ?? 0;
    if (reminder) {
      await withTimeout(sendReminder({
        sessionId, userId, generation, startsAt: session.startsAt, sessionTitle: session.title, groupTitle: group.title,
      }, profile?.locale, now, pending), 5_000);
      return now.toISOString();
    }
    const copies = rescheduleCopies(session.title);
    const copy = copies[profile?.locale ?? "en-GB"];
    await withTimeout(deps.notify({
      userId, ...copy, sessionId, copies,
      catalogue: {
        templateId: "LIVE_SESSION_RESCHEDULED",
        params: noticeParams(session, group.title, profile?.locale),
        eventKey: `live-session-rescheduled:${sessionId}:${userId}:${pending.id}`,
        moveId: pending.id,
        plan: planGuard({ sessionId, userId, generation, startsAt: session.startsAt }),
        channels: ["in_app"],
        now: pending.movedAt,
      },
    }), 5_000);
  }

  async function dispatchReschedule(sessionId: string) {
    const claim = await updateSessionAction({ action: "state", session: sessionId }, (store) => {
      const session = store.sessions.find((row) => row.id === sessionId);
      const pending = session?.pendingReschedule;
      const now = deps.now();
      if (!session || !pending || pending.availableAt > now.toISOString()) return;
      if (session.status !== "scheduled" || session.startsAt !== pending.startsAt ||
          Date.parse(session.startsAt) <= now.getTime() || !store.groups.some((group) => group.id === session.groupId && group.status === "active")) {
        delete session.pendingReschedule;
        return;
      }
      pending.leaseOwner = randomUUID();
      pending.availableAt = new Date(now.getTime() + 45_000).toISOString();
      pending.attempts++;
      return pending;
    });
    if (!claim) return;

    // No database lock during product lookups, withdrawal or delivery. Bound
    // work even for sessions with many planners. Successful recipients leave
    // the job, while an interrupted lease is reclaimed by another tick.
    // Alternate reminder and reschedule recipients. Rotate failed deliveries
    // behind untouched ones, even when every send in the first batch fails.
    const tasks: Array<{ userId: string; reminder: boolean }> = [];
    for (let i = 0; tasks.length < 8 && i < Math.max(claim.remind.length, claim.planned.length); i++) {
      if (claim.remind[i]) tasks.push({ userId: claim.remind[i], reminder: true });
      if (claim.planned[i] && tasks.length < 8) tasks.push({ userId: claim.planned[i], reminder: false });
    }
    const completed: Array<{ userId: string; reminder: boolean; sentAt?: string }> = [];
    let failed = false;
    try {
      if (deps.withdrawReminders) {
        await withTimeout(deps.withdrawReminders({
          sessionIds: [sessionId], sentBefore: claim.movedAt, move: { id: claim.id, startsAt: claim.startsAt },
        }), 5_000);
      }
      await Promise.all(tasks.map(async (task) => {
        try {
          const sentAt = await deliverMove(sessionId, claim, task.userId, task.reminder);
          completed.push({ ...task, sentAt });
        } catch {
          failed = true;
        }
      }));
    } catch {
      failed = true;
    }
    const settledUsers = completed.filter(item => item.sentAt).map(item => item.userId);
    await updateSessionAction({ action: "finishMove", session: sessionId, userIds: settledUsers }, (store) => {
      const session = store.sessions.find((row) => row.id === sessionId);
      const pending = session?.pendingReschedule;
      const now = deps.now();
      if (!session || !pending || pending.leaseOwner !== claim.leaseOwner || pending.availableAt <= now.toISOString()) return;
      for (const { userId, reminder } of tasks) {
        const recipients = reminder ? pending.remind : pending.planned;
        const result = completed.find((item) => item.userId === userId && item.reminder === reminder);
        recipients.shift();
        if (!result) recipients.push(userId);
        if (result?.sentAt && moveRecipient(store, session, pending, userId)) {
          recordReminder(store, sessionId, userId, result.sentAt);
        }
      }
      if (!failed && !pending.planned.length && !pending.remind.length) {
        delete session.pendingReschedule;
        return;
      }
      delete pending.leaseOwner;
      if (!failed) pending.attempts = 0;
      const retryMs = failed ? Math.min(120_000, 5_000 * 2 ** (pending.attempts - 1)) : 0;
      pending.availableAt = new Date(now.getTime() + retryMs).toISOString();
    });
    if (failed) deps.operationalLog?.({ type: "study_group.reschedule_retry", count: 1 });
  }

  async function dispatchReschedules(ids?: string[]) {
    const due = ids ?? await deps.repository.listPendingReschedules({ now: deps.now().toISOString(), limit: 8 });
    for (const id of due) await dispatchReschedule(id);
  }

  // The LiveKit identities in a live session's room, or null when the
  // provider cannot say: no provider-verified reader (the cloud gateway has
  // listParticipants only when verified), no assigned project, or a read that
  // failed or timed out.
  function providerCanList(session: LiveSessionRow) {
    return Boolean(deps.liveKitGateway?.listParticipants && deps.liveKitProjects && session.liveKitProjectId);
  }

  async function providerParticipants(session: LiveSessionRow): Promise<RoomRead | null> {
    const gateway = deps.liveKitGateway;
    if (!gateway?.listParticipants || !deps.liveKitProjects || !session.liveKitProjectId) return null;
    try {
      await deps.liveKitProjects.refresh?.();
      const readAt = deps.now().toISOString();
      const project = deps.liveKitProjects.getAssigned(session.liveKitProjectId);
      const participants = await withTimeout(gateway.listParticipants({ project, room: session.id }), PROVIDER_ROOM_CHECK_TIMEOUT_MS);
      return { identities: new Set(participants.map((item) => item.identity)), readAt };
    } catch {
      return null;
    }
  }

  // The entries' read of one room: concurrent callers share one provider
  // call, and its answer (or its failure) is reused for a few seconds.
  function sharedRoomRead({ session, admissions }: RoomCheck) {
    const nowMs = deps.now().getTime();
    for (const [roomId, entry] of roomReads) {
      if (nowMs - entry.at >= PROVIDER_ROOM_READ_REUSE_MS) roomReads.delete(roomId);
    }
    const reused = roomReads.get(session.id);
    if (reused) return reused.read;
    const read = providerParticipants(session).then(room => room && { ...room, admissions });
    roomReads.set(session.id, { at: nowMs, read });
    return read;
  }

  // Ending an empty live session is destructive and cannot be undone: the
  // room's clients see "completed" and disconnect. When every heartbeat fails
  // at once (a deploy, a stalled store, a WAF rule) the seats lapse while the
  // call goes on, so before ending one the provider is asked whether its room
  // is really empty (QA final review X-3). Only members of the room's Study
  // Group count; anyone else still connected (a member who left the group,
  // with a token that has not expired) is removed, not counted (r3 server 3).
  // At most a few rooms are asked per sweep, the longest-unasked first; a
  // room not asked this time is kept for a later sweep (r3 server 2). Only a
  // room the provider reported empty, or could not answer for, is ended.
  async function roomsStillOccupied(store: StudyGroupStore, now: Date) {
    const kept = new Set<string>();
    if (!deps.liveKitGateway?.listParticipants) return { kept, candidates: null };
    const candidates = abandonedLiveSessions(store, now);
    const live = new Set(candidates.map((session) => session.id));
    for (const roomId of roomCheckedAt.keys()) {
      if (!live.has(roomId)) roomCheckedAt.delete(roomId);
    }
    candidates.sort((left, right) => (roomCheckedAt.get(left.id) ?? -Infinity) - (roomCheckedAt.get(right.id) ?? -Infinity) || left.id.localeCompare(right.id));
    const asked = candidates.slice(0, PROVIDER_ROOM_CHECKS_PER_SWEEP);
    const deferred = candidates.slice(PROVIDER_ROOM_CHECKS_PER_SWEEP);
    let occupied = 0;
    await Promise.all(asked.map(async (session) => {
      roomCheckedAt.set(session.id, now.getTime());
      const read = await providerParticipants(session);
      if (!read) return;
      const groupId = session.groupId;
      // The provider read may span a rejoin. Before ejecting an unknown
      // participant, check the current membership, including its generation.
      const members = (snapshot: StudyGroupStore) => new Set(snapshot.memberships
        .filter(row => row.groupId === groupId && !row.leftAt)
        .map(row => roomIdentity(row.userId, row.roomGeneration)));
      let known = members(store);
      if ([...read.identities].some(identity => !known.has(identity))) {
        const fresh = await sessionCardStore(session.id).catch(() => null);
        if (!fresh) { kept.add(session.id); return; }
        known = members(fresh);
      }
      const strays = [...read.identities].filter(identity => !known.has(identity));
      if (read.identities.size > strays.length) {
        kept.add(session.id);
        occupied += 1;
      }
      await removeFromRoom(session, strays);
    }));
    for (const session of deferred) kept.add(session.id);
    if (occupied > 0) deps.operationalLog?.({ type: "study_group.empty_live_kept", reason: "provider_participants", count: occupied });
    if (deferred.length > 0) deps.operationalLog?.({ type: "study_group.empty_live_kept", reason: "check_deferred", count: deferred.length });
    return { kept, candidates: live };
  }

  // Disconnects these identities from a live room. Best effort, bounded per
  // identity: an identity the provider no longer has is simply not found.
  async function removeFromRoom(session: { id: string; liveKitProjectId: string | null }, identities: string[]) {
    const gateway = deps.liveKitGateway;
    const projects = deps.liveKitProjects;
    const projectId = session.liveKitProjectId;
    if (!gateway || !projects || !projectId || identities.length === 0) return;
    await projects.refresh?.();
    await Promise.all(identities.map(async (identity) => {
      try {
        await withTimeout(gateway.removeParticipant({ project: projects.getAssigned(projectId), room: session.id, identity }), PROVIDER_ROOM_CHECK_TIMEOUT_MS);
      } catch {
        // Not in that room, or the provider is unavailable: nothing to undo.
      }
    }));
  }

  // The server sweep (runtime timer and the throttled request path): writes
  // down lapsed seats and ends live sessions nobody has held a seat in for
  // the grace period. Reads first so an idle tick never takes the write lock.
  async function sweepPresence(snapshot?: StudyGroupStore) {
    const now = deps.now();
    const pending = (store: StudyGroupStore) => store.presences.some((item) => item.enteredAt && !item.leftAt && !seatHeld(item, now))
      || store.sessions.some((session) => session.status === "live" && seatCount(store, session.id, now) === 0);
    const store = snapshot ?? await readActivity(now);
    if (!pending(store)) return { seatsClosed: 0, sessionsEnded: 0 };
    const { kept, candidates } = await roomsStillOccupied(store, now);
    return updateActivity(deps.now(), (current) => {
      const at = deps.now();
      // A room that crossed the grace period during a provider check still
      // needs its own check. Expired seats can close now and the room can wait.
      if (candidates) {
        for (const session of abandonedLiveSessions(current, at)) {
          if (!candidates.has(session.id)) kept.add(session.id);
        }
      }
      return sweepSeats(current, at, kept);
    });
  }

  // The reminders view and legacy group detail call this. A sweep checks
  // live and due sessions, so throttle the work across requests (hunt L5): at most
  // one sweep per window, never two sweeps in flight, and a request inside
  // the window is skipped without touching the store at all. The unthrottled
  // dispatchDueReminders stays the runtime timer's, the worker's and the
  // tests' entry point, so reminder delivery never depends on this path.
  const REQUEST_DISPATCH_INTERVAL_MS = 30_000;
  let requestDispatchAt = Number.NEGATIVE_INFINITY;
  let requestDispatchRunning = false;
  async function dispatchDueRemindersOnRequest() {
    if (requestDispatchRunning) return;
    const timestamp = deps.now().getTime();
    if (timestamp - requestDispatchAt < REQUEST_DISPATCH_INTERVAL_MS) return;
    requestDispatchRunning = true;
    requestDispatchAt = timestamp;
    try {
      const snapshot = await readActivity(new Date(timestamp));
      await sweepPresence(snapshot).catch(() => undefined);
      // A time-bounded view misses sessions entering T-10 during the seat
      // check. Reopen that window at dispatch time. A full snapshot already
      // includes future sessions and can be reused on an idle poll.
      await dispatchDueReminders(deps.repository.readView ? undefined : snapshot);
    } finally {
      requestDispatchRunning = false;
    }
  }

  // The group's Live Sessions in a fixed order (QA 2026-10-19 N11): live
  // first, then the ones still to come soonest first, then the ended and the
  // never-started ones latest first.
  function sortSessions<T extends { id: string; state: EffectiveSessionState; startsAt: string; occupancy: number; durationSeconds: number }>(sessions: T[]) {
    const now = deps.now();
    const rank = (session: T) => {
      if (session.state === "live") return 0;
      if (session.state === "completed" || missedUnstarted({ status: "scheduled", startsAt: session.startsAt, durationSeconds: session.durationSeconds }, now, session.occupancy)) return 2;
      return 1;
    };
    return [...sessions].sort((a, b) => {
      const byRank = rank(a) - rank(b);
      if (byRank) return byRank;
      const byTime = rank(a) === 2 ? b.startsAt.localeCompare(a.startsAt) : a.startsAt.localeCompare(b.startsAt);
      return byTime || a.id.localeCompare(b.id);
    });
  }

  async function groupDisplayNames(userIds: string[]): Promise<ReadonlyMap<string, string>> {
    if (!userIds.length) return new Map();
    const batch = await deps.readDisplayNames?.(userIds);
    if (batch) return batch;

    const names = new Map<string, string>();
    for (const userId of userIds) names.set(userId, await readDisplayName(userId));
    return names;
  }

  async function readGroupDetail(input: { locale?: Locale; actorUserId: string | null; groupId: string }, includeTutorStatus: boolean) {
    const store = await (deps.repository.readView?.({ detail: input.groupId, viewer: input.actorUserId })
      ?? deps.repository.read({ group: input.groupId }));
    const group = store.groups.find((item) => item.id === input.groupId && item.status === "active");
    if (!group) throw new StudyGroupError("not_found", "Study Group was not found.");
    const active = store.memberships.filter((item) => item.groupId === group.id && !item.leftAt);
    const mine = active.find((item) => item.userId === input.actorUserId) || null;
    const snapshotTime = deps.now();
    const visibleSessions = mine ? store.sessions
      .filter((item) => item.groupId === group.id && item.status !== "removed")
      .map((session) => ({
        session,
        attendeeIds: sessionAttendeeIds(store, session.id, effectiveSessionState(session, snapshotTime), snapshotTime)
      })) : [];
    const userIds = new Set(active.map((membership) => membership.userId));
    for (const { attendeeIds } of visibleSessions) {
      for (const userId of attendeeIds) userIds.add(userId);
    }
    const joinAccess = !mine && input.actorUserId && deps.courseAccess
      ? deps.courseAccess(input.actorUserId, group.courseId) : undefined;
    const [view, displayNames] = await Promise.all([
      toView(group, store, active.length, mine?.role || null, joinAccess ? async () => (await joinAccess).course : deps.courseSummary, input.locale),
      groupDisplayNames([...userIds])
    ]);
    const members = active.map(({ userId, role }) => ({ userId, displayName: displayNames.get(userId) || "", role }));
    const sessions = mine ? sortSessions(await Promise.all(visibleSessions.map(({ session, attendeeIds }) =>
      sessionView(store, session, mine.userId, { displayNames, includeTutorStatus, snapshotTime, attendeeIds })
    ))) : null;
    // A group whose Course is gone cannot be joined (QA r3 groups 3), the
    // same rule that keeps it out of Discover.
    const canJoin = !mine && Boolean(input.actorUserId) && view.courseAvailable
      && (joinAccess ? (await joinAccess).allowed : await deps.hasCourseAccess(input.actorUserId || "", group.courseId));
    return { ...view, members, sessions, canJoin };
  }

  function sessionCardStore(session: string) {
    return deps.repository.readView?.({ sessionCard: session }) ?? deps.repository.read({ session });
  }

  async function readSessionForMember(input: { actorUserId: string; sessionId: string }) {
    const store = await sessionCardStore(input.sessionId);
    const session = store.sessions.find((item) => item.id === input.sessionId);
    if (!session || session.status === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
    const group = store.groups.find((item) => item.id === session.groupId);
    if (!group || !activeMembership(store, group.id, input.actorUserId)) throw new StudyGroupError(group ? "forbidden" : "not_found", group ? "Join the Study Group first." : "Study Group was not found.");
    if (group.status !== "active" && session.status !== "completed") throw new StudyGroupError("not_found", "Study Group was not found.");
    return { store, session, group };
  }

  async function startSessionSnapshot(input: { actorUserId: string; sessionId: string }): Promise<StartedSession> {
    const pending = await deps.repository.read({ session: input.sessionId });
    const pendingSession = pending.sessions.find((item) => item.id === input.sessionId);
    // KS-owned Tutor (2026-10-23): the Host set the switch earlier, but the
    // course may have gone offline since. Refuse to start with it on so the
    // room never opens promising a Tutor it cannot offer.
    if (pendingSession && pendingSession.status !== "live" && pendingSession.aiTutorEnabled && deps.tutorStatus) {
      const membership = activeMembership(pending, pendingSession.groupId, input.actorUserId);
      const group = pending.groups.find((item) => item.id === pendingSession.groupId);
      if (membership?.role === "host" && group && !(await tutorAvailability(group.courseId, { fresh: true })).available) {
        // Its own code, so the Host is told the way out: turn the switch off in Edit Session.
        throw new StudyGroupError("tutor_offline_at_start", "AI Tutor is offline for this course. Save the session with AI Tutor off in Edit Session, then start the Live Session.");
      }
    }
    let assignedProjectId: string | null = null;
    if (pendingSession && pendingSession.status !== "live" && deps.liveKitProjects && deps.liveKitGateway) {
      const { session: current, membership } = requireOpenSession(pending, input.sessionId, input.actorUserId);
      if (membership.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can start the Live Session.");
      const state = effectiveSessionState(current, deps.now());
      if (state === "completed") throw new StudyGroupError("session_unavailable", "This Live Session has ended.");
      if (state === "scheduled") throw new StudyGroupError("session_not_open", "Start is available from 10 minutes before the scheduled time.");
      if (missedUnstarted(current, deps.now(), seatCount(pending, current.id, deps.now()))) throw new StudyGroupError("session_not_open", "This Live Session was not started.");
      assignedProjectId = await provisionProject(current, deps.liveKitProjects, deps.liveKitGateway);
    }
    const now = deps.now().toISOString();
    const session = await deps.repository.update((store) => {
      const { session: current, membership } = requireOpenSession(store, input.sessionId, input.actorUserId);
      if (membership.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can start the Live Session.");
      const state = effectiveSessionState(current, deps.now());
      if (state === "completed") throw new StudyGroupError("session_unavailable", "This Live Session has ended.");
      if (state === "scheduled") throw new StudyGroupError("session_not_open", "Start is available from 10 minutes before the scheduled time.");
      closeLapsedSeats(store, deps.now(), current.id);
      if (missedUnstarted(current, deps.now(), seatCount(store, current.id, deps.now()))) throw new StudyGroupError("session_not_open", "This Live Session was not started.");
      // The Host opens the room only with a seat to enter it: starting a
      // session that waiting members have filled would put them in a room
      // the Host cannot join (QA 2026-10-19 N7). The reservation in seat()
      // keeps this from happening; this is the backstop.
      if (current.status !== "live") {
        const hostSeated = store.presences.some((item) => item.sessionId === current.id && item.userId === input.actorUserId && seatHeld(item, deps.now()));
        if (!hostSeated && seatCount(store, current.id, deps.now()) >= current.maxParticipants) throw new StudyGroupError("session_full", "Session Full.");
      }
      if (current.status !== "live") {
        if (assignedProjectId) current.liveKitProjectId = assignedProjectId;
        current.status = "live";
        delete current.pendingReschedule;
        current.startedAt = now;
        current.updatedAt = now;
        for (const presence of store.presences) {
          if (presence.sessionId === current.id && presence.enteredAt && !presence.leftAt) presence.phase = "live";
        }
        // The Host's reserved seat becomes a held one in this same write:
        // once the session is live the reservation is gone, so a member's
        // Join Now landing between this start and the Host's own entry
        // could otherwise take it (QA 2026-10-19 final review F-1).
        const hostSeat = store.presences.find((item) => item.sessionId === current.id && item.userId === input.actorUserId);
        if (hostSeat && seatHeld(hostSeat, deps.now())) {
          hostSeat.lastSeenAt = now;
        } else if (hostSeat) {
          Object.assign(hostSeat, { enteredAt: now, lastSeenAt: now, leftAt: null, phase: "live", liveKitParticipantSid: null });
        } else {
          store.presences.push({ id: randomUUID(), sessionId: current.id, userId: input.actorUserId, requestedAt: now, enteredAt: now, lastSeenAt: now, leftAt: null, phase: "live", liveKitParticipantSid: null });
        }
        if (!store.meetings.some((item) => item.sessionId === current.id)) {
          store.meetings.push({ id: randomUUID(), sessionId: current.id, startedAt: now, endedAt: null });
        }
      }
      return current;
    }, { session: input.sessionId });
    return { store: await deps.repository.read({ session: input.sessionId }), session };
  }

  function cardForGroup(store: StudyGroupStore, group: StudyGroupRow, role: GroupRole | null): GroupCard {
    return {
      group, role,
      memberCount: store.memberships.filter(row => row.groupId === group.id && !row.leftAt).length,
      live: groupIsLive(store, group.id)
    };
  }

  function storedCard(store: StudyGroupStore, groupId: string, userId: string): GroupCard | null {
    const group = store.groups.find(row => row.id === groupId && row.status === "active");
    return group ? cardForGroup(store, group, activeMembership(store, groupId, userId)?.role ?? null) : null;
  }

  async function discoverCards({ actorUserId, courseId }: { actorUserId: string | null; courseId?: string }) {
    if (deps.repository.readDiscover) return deps.repository.readDiscover(actorUserId, courseId);
    const store = await deps.repository.read();
    const joined = new Set(store.memberships.filter(item => item.userId === actorUserId && !item.leftAt).map(item => item.groupId));
    return store.groups
      .filter(group => group.status === "active" && !joined.has(group.id) && (!courseId || group.courseId === courseId))
      .map(group => cardForGroup(store, group, null));
  }

  async function saveHostCard(mutate: (store: StudyGroupStore) => StudyGroupRow, scope?: { group: string }) {
    // Legacy adapters merge scoped changes before reloading the saved group.
    const group = await deps.repository.update(mutate, scope);
    return cardForGroup(await deps.repository.read({ group: group.id }), group, "host");
  }

  async function groupCard({ groupId, actorUserId }: { groupId: string; actorUserId: string }) {
    const card = deps.repository.readGroupCard
      ? await deps.repository.readGroupCard(groupId, actorUserId)
      : storedCard(await deps.repository.read({ group: groupId }), groupId, actorUserId);
    if (!card) throw new StudyGroupError("not_found", "Study Group was not found.");
    return card;
  }

  async function requireGroupMember(input: { actorUserId: string; groupId: string }) {
    const card = await groupCard(input);
    if (!card.role) throw new StudyGroupError("forbidden", "Join the Study Group first.");
    return card;
  }

  return {
    async createGroup(input: { locale?: Locale; actorUserId: string; title: string; courseId: string; about?: string }) {
      const title = requireText(input.title, "Study Group Title", 50);
      const about = boundedText(input.about, "About this Study Group", 200);
      const courseId = clean(input.courseId || "");
      if (!courseId) throw new StudyGroupError("validation", "Related Course is required.");
      const { course, allowed } = await courseAccess(input.actorUserId, courseId);
      if (!allowed) {
        throw new StudyGroupError("course_access_required", "Valid Course access is required.");
      }
      if (!course) throw new StudyGroupError("validation", "Related Course is required.");
      const now = deps.now().toISOString();
      const row: StudyGroupRow = {
        id: randomUUID(), title, courseId, about, hostUserId: input.actorUserId,
        status: "active", createdAt: now, updatedAt: now
      };
      const duplicate = () => new StudyGroupError("group_already_exists", "You already have a Study Group for this course.");
      if (deps.repository.createHostGroup) {
        if (!await deps.repository.createHostGroup(row)) throw duplicate();
        return groupView({ group: row, role: "host", memberCount: 1, live: false }, course, input.locale);
      }
      const card = await saveHostCard((store) => {
        if (store.groups.some(item => item.status === "active" && item.hostUserId === input.actorUserId && item.courseId === courseId)) {
          throw duplicate();
        }
        store.groups.push(row);
        store.memberships.push({
          id: randomUUID(),
          groupId: row.id,
          userId: input.actorUserId,
          role: "host",
          joinedAt: now,
          leftAt: null
        });
        return row;
      });
      return groupView(card, course, input.locale);
    },

    async listMine(actorUserId: string, locale?: Locale) {
      const views: GroupView[] = [];
      const joinedAt = new Map<string, string>();
      const courseSummary = courseSummaries();
      if (deps.repository.readMine) {
        for (const row of await deps.repository.readMine(actorUserId)) {
          joinedAt.set(row.group.id, row.joinedAt);
          views.push(groupView(row, await courseSummary(row.group.courseId), locale));
        }
      } else {
        // Legacy stores can contain duplicate IDs and memberships. Keep their
        // first active group, per-membership cards and original counts.
        const store = await deps.repository.read();
        for (const membership of store.memberships.filter((item) => item.userId === actorUserId && !item.leftAt)) {
          const group = store.groups.find((item) => item.id === membership.groupId && item.status === "active");
          if (!group) continue;
          const memberCount = store.memberships.filter((item) => item.groupId === group.id && !item.leftAt).length;
          joinedAt.set(group.id, membership.joinedAt);
          views.push(await toView(group, store, memberCount, membership.role, courseSummary, locale));
        }
      }
      // BUG-0120: newest first, falling back to newer membership on equal creation stamps.
      views.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (joinedAt.get(b.id) || "").localeCompare(joinedAt.get(a.id) || ""));
      return views;
    },

    /**
     * Helpdesk v7 learner state (modules/helpdesk/learnerState.ts): the learner's active memberships, those groups and
     * those groups' sessions, only the fields the state uses. Read only.
     */
    async learnerSchedule(actorUserId: string) {
      if (deps.repository.readLearnerSchedule) return deps.repository.readLearnerSchedule(actorUserId);
      const store = await deps.repository.read();
      const memberships = store.memberships.filter((item) => item.userId === actorUserId && !item.leftAt);
      const ids = new Set(memberships.map((item) => item.groupId));
      return {
        memberships: memberships.map(({ userId, groupId, role, leftAt }) => ({ userId, groupId, role, leftAt })),
        groups: store.groups.filter((item) => ids.has(item.id)).map(({ id, status }) => ({ id, status })),
        sessions: store.sessions.filter((item) => ids.has(item.groupId)).map(({ groupId, startsAt, status }) => ({ groupId, startsAt, status }))
      };
    },

    async getGroup(input: { locale?: Locale; actorUserId: string | null; groupId: string }) {
      const detail = await readGroupDetail(input, true);
      // Preserve the combined view for clients that have not switched to the
      // independently loaded course lessons and Tutor status.
      const lessons = detail.role ? await deps.courseLessons?.(detail.courseId, input.locale) ?? [] : [];
      // KS-owned Tutor (2026-10-23): the Host's schedule dialog disables the
      // AI Tutor switch when the related course's Tutor is offline.
      const tutorOnline = deps.tutorStatus && detail.role === "host" ? (await tutorAvailability(detail.courseId, { fresh: true })).available : undefined;
      return { ...detail, lessons, ...(tutorOnline === undefined ? {} : { tutorOnline }) };
    },

    getGroupContent(input: { locale?: Locale; actorUserId: string | null; groupId: string }) {
      return readGroupDetail(input, false);
    },

    async getGroupLessons(input: { locale?: Locale; actorUserId: string; groupId: string }) {
      const { group } = await requireGroupMember(input);
      return { lessons: await deps.courseLessons?.(group.courseId, input.locale) ?? [] };
    },

    async getGroupTutorStatus(input: { actorUserId: string; groupId: string }): Promise<
      { tutorOnline: true } | { tutorOnline: false; reason: RoomTutorOffReason }
    > {
      const { group, role } = await requireGroupMember(input);
      if (role !== "host") throw new StudyGroupError("forbidden", "Only the Host can read Tutor status.");
      if (!deps.tutorStatus) return { tutorOnline: false, reason: "no_key" };
      const status = await tutorAvailability(group.courseId, { fresh: true });
      return status.available ? { tutorOnline: true } : { tutorOnline: false, reason: status.reason };
    },

    async joinGroup(input: { locale?: Locale; actorUserId: string; groupId: string }) {
      const { groupId, actorUserId } = input;
      const card = await groupCard(input);
      const { group } = card;
      // A retry acknowledges an existing membership. It grants no course or session access.
      if (card.role) return groupView(card, await deps.courseSummary(group.courseId), input.locale);
      const access = await courseAccess(actorUserId, group.courseId);
      if (!access.course) throw new StudyGroupError("course_unavailable", "This Course is no longer available.");
      if (!access.allowed) throw new StudyGroupError("course_access_required", "Valid Course access is required.");
      const joinedAt = deps.now().toISOString();
      const joined = deps.repository.joinMember
        ? await deps.repository.joinMember(groupId, actorUserId, group.courseId, joinedAt)
        : await deps.repository.update(current => {
          const card = storedCard(current, groupId, actorUserId);
          if (!card || card.group.courseId !== group.courseId) return null;
          if (card.role) return card;
          const prior = current.memberships.find(row => row.groupId === groupId && row.userId === actorUserId);
          if (prior) {
            prior.leftAt = null;
            prior.joinedAt = joinedAt;
            prior.role = "member";
          } else {
            current.memberships.push({ id: randomUUID(), groupId, userId: actorUserId, role: "member", joinedAt, leftAt: null });
          }
          return { ...card, role: "member" as const, memberCount: card.memberCount + 1 };
        }, { group: groupId });
      if (!joined?.role) throw new StudyGroupError("not_found", "Study Group was not found.");
      return groupView(joined, access.course, input.locale);
    },

    async leaveGroup(input: { actorUserId: string; groupId: string }) {
      // Decide from the same locked snapshot that will be committed. A stale
      // read cannot authorize a host's departure or repeat external cleanup.
      const leave = (current: StudyGroupStore) => {
        const { groupId, actorUserId } = input;
        if (!current.groups.some(g => g.id === groupId && g.status === "active")) {
          throw new StudyGroupError("not_found", "Study Group was not found.");
        }
        const row = activeMembership(current, groupId, actorUserId);
        if (!row) {
          // A lost reply can safely be retried. Never grant a stranger access.
          if (current.memberships.some(m => m.groupId === groupId && m.userId === actorUserId && m.leftAt)) return null;
          throw new StudyGroupError("forbidden", "Join the Study Group first.");
        }
        if (row.role === "host") throw new StudyGroupError("forbidden", "The Host cancels the Study Group instead of leaving it.");
        const now = deps.now().toISOString();
        row.leftAt = now;
        const retiredIdentity = roomIdentity(actorUserId, row.roomGeneration);
        row.roomGeneration = (row.roomGeneration ?? 0) + 1;
        const liveRooms = current.sessions
          .filter((item) => item.groupId === groupId && item.status === "live" && item.liveKitProjectId)
          .map((item) => ({ id: item.id, projectId: item.liveKitProjectId! }));
        const sessionIds = new Set(current.sessions.filter((item) => item.groupId === groupId && item.status === "scheduled").map((item) => item.id));
        for (const intent of current.intents) {
          if (intent.userId === actorUserId && sessionIds.has(intent.sessionId) && !intent.cancelledAt) intent.cancelledAt = now;
        }
        // Their reminder rows stay sent: rejoining and planning again brings
        // the in-site card back (planToAttend) without mailing it twice.
        // The member's AI Tutor questions still waiting go with them; one
        // already being answered is settled by the drain's membership check.
        const groupSessions = new Set(current.sessions.filter((item) => item.groupId === groupId).map((item) => item.id));
        for (const request of current.tutorRequests) {
          if (request.userId !== actorUserId || !groupSessions.has(request.sessionId) || tutorRequestState(request) !== "queued") continue;
          Object.assign(request, { status: "dead_letter", inFlight: false, terminalReason: "member_left", nextAttemptAt: null });
        }
        // Leaving the Study Group releases the member's seats like an explicit
        // Leave Session: a live session whose last seat this was ends now.
        const at = new Date(now);
        for (const presence of current.presences) {
          if (presence.userId !== actorUserId || presence.leftAt || !presence.enteredAt) continue;
          const session = current.sessions.find((item) => item.id === presence.sessionId && item.groupId === groupId);
          if (!session || session.status === "completed" || session.status === "removed") continue;
          closeLapsedSeats(current, at, session.id);
          if (presence.leftAt) continue;
          presence.leftAt = now;
          endLiveSessionIfEmpty(current, session, at);
        }
        // Copy the generation before releasing the group write barrier. A
        // delayed withdrawal cannot infer ownership from the new live plan.
        const cuts = current.intents.filter(i => i.userId === actorUserId && groupSessions.has(i.sessionId));
        const planGenerations = cuts.length ? Object.fromEntries(cuts.map(i => [i.sessionId, i.planGeneration ?? 0])) : undefined;
        return { sessionIds: [...groupSessions], liveRooms, retiredIdentity, planGenerations };
      };
      const change = { leave: input.groupId, userId: input.actorUserId };
      const atomic = deps.repository.updateWithWithdrawal;
      const departed = atomic ? await atomic(change, leave)
        : await (deps.repository.updateView?.(change, leave) ?? deps.repository.update(leave, { group: input.groupId }));
      if (!departed) return;
      const { sessionIds, liveRooms, planGenerations } = departed;
      // Leaving drops the member's pending Plan-to-Attend reminders (BR-023):
      // withdraw their reminder rows for this group's Sessions only.
      if (!atomic) await deps.withdrawReminders?.({ sessionIds, userId: input.actorUserId, planGenerations })?.catch(() => undefined);
      // A member who left the group is out of its live rooms too, including
      // a room open in another tab, which could otherwise go on talking and
      // watching (QA M17). Best effort, bounded per room: the leave is saved,
      // and a member not in the room is simply not found by the provider.
      await Promise.all(liveRooms.map((room) => removeFromRoom({ id: room.id, liveKitProjectId: room.projectId }, [departed.retiredIdentity])));
    },

    async listDiscover(input: { locale?: Locale; actorUserId: string | null; courseId?: string; query?: string }) {
      const needle = clean(input.query || "").toLowerCase();
      const views: GroupView[] = [];
      const courseSummary = courseSummaries();
      for (const card of await discoverCards(input)) {
        const { group } = card;
        const course = await courseSummary(group.courseId);
        // A group whose Course is no longer available cannot be joined (QA M7).
        if (!course) continue;
        if (needle && !`${group.title} ${group.about} ${course.title}`.toLowerCase().includes(needle)
          && !locales.some(locale => localizedCourseTitle(course, locale).toLowerCase().includes(needle))) continue;
        views.push(groupView(card, course, input.locale));
      }
      // Newest first, like the My list (QA 2026-10-19 N11): the store's row
      // order is not an order (PostgreSQL returns rows in any order).
      views.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
      return views;
    },

    async editGroup(input: { locale?: Locale; actorUserId: string; groupId: string; title: string; about?: string | null; courseId?: string }) {
      const title = requireText(input.title, "Study Group Title", 50);
      const about = input.about === undefined ? undefined : boundedText(input.about, "About this Study Group", 200);
      const now = deps.now().toISOString();
      const edit = (card: GroupCard | null) => {
        if (!card) throw new StudyGroupError("not_found", "Study Group was not found.");
        if (card.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can edit the Study Group.");
        if (input.courseId && input.courseId !== card.group.courseId) throw new StudyGroupError("conflict", "Related Course cannot be changed.");
        card.group.title = title;
        if (about !== undefined) card.group.about = about;
        card.group.updatedAt = now;
        return card;
      };
      const card = deps.repository.editHostGroup
        ? await deps.repository.editHostGroup(input.groupId, input.actorUserId, edit)
        : await saveHostCard(store => edit(storedCard(store, input.groupId, input.actorUserId)).group, { group: input.groupId });
      return groupView(card, await deps.courseSummary(card.group.courseId), input.locale);
    },

    async cancelGroup(input: { actorUserId: string; groupId: string }) {
      const now = deps.now().toISOString();
      const cancel = (store: StudyGroupStore) => {
        const row = store.groups.find((item) => item.id === input.groupId && item.status === "active");
        if (!row) {
          // The Host retrying a cancel that already went through gets the same
          // answer, and nobody is notified or removed twice.
          const cancelled = store.groups.find((item) => item.id === input.groupId && item.status === "cancelled");
          if (cancelled && cancelled.hostUserId === input.actorUserId) return { title: cancelled.title, notified: [], sessionIds: [], liveRooms: [] };
          throw new StudyGroupError("not_found", "Study Group was not found.");
        }
        if (activeMembership(store, row.id, input.actorUserId)?.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can cancel the Study Group.");
        row.status = "cancelled";
        row.updatedAt = now;
        const liveRooms: Array<{ id: string; liveKitProjectId: string | null; identities: string[] }> = [];
        for (const session of store.sessions) {
          if (session.groupId !== row.id) continue;
          if (session.status !== "scheduled" && session.status !== "live") continue;
          // Everyone seated, in a waiting room or in the call, is out now
          // (like cancelSession), so no seat outlives the group.
          const seated = store.presences.filter((presence) => presence.sessionId === session.id && presence.enteredAt && !presence.leftAt);
          for (const presence of seated) presence.leftAt = now;
          delete session.pendingReschedule;
          if (session.status === "scheduled") {
            session.status = "removed";
            session.updatedAt = now;
          } else {
            completeSession(store, session, now);
            liveRooms.push({ id: session.id, liveKitProjectId: session.liveKitProjectId, identities: seated.map((presence) => participant(store, row.id, presence.userId)) });
          }
        }
        return {
          liveRooms,
          title: row.title,
          // PRD: the members are told; the Host who cancelled is not.
          notified: store.memberships.filter((item) => item.groupId === row.id && !item.leftAt && item.userId !== row.hostUserId).map((item) => item.userId),
          sessionIds: store.sessions.filter((item) => item.groupId === row.id).map((item) => item.id)
        };
      };
      const { title, notified, sessionIds, liveRooms } = await (deps.repository.updateView?.({ cancelGroup: input.groupId }, cancel)
        ?? deps.repository.update(cancel, { group: input.groupId }));
      // The cancelled group's pending reminders die with it (storage honesty);
      // the members' in-site cancellation notices below are kept. Like every
      // withdrawal, best effort: the cancel is already saved, and a failed
      // withdrawal must neither fail it nor skip the notices (QA M11-a); the
      // reminders view's validity filter hides what is left behind.
      await deps.withdrawReminders?.({ sessionIds })?.catch(() => undefined);
      // The cancelled group's live call ends for everyone connected, not at
      // their next poll: a token stays valid for minutes (like leaveGroup).
      await Promise.all(liveRooms.map((room) => removeFromRoom(room, room.identities)));
      // Best-effort per member (QA M11): the group is already cancelled, so a
      // failed notice must not report the cancel itself as failed.
      await Promise.all(notified.map(async (userId) => {
        if (!(await reachable(userId))) return;
        try {
          const profile = await deps.userProfile(userId);
          // Title and body share the recipient's locale (hunt L1): the body was
          // already localised while the title stayed hard-coded English, so a
          // zh-CN member got a mixed-language card.
          const copy = profile?.locale === "zh-CN"
            ? { title: "学习小组已取消", body: `学习小组“${title}”已被取消。` }
            : { title: "Study Group cancelled", body: `The Study Group "${title}" has been cancelled.` };
          await deps.notify({ userId, title: copy.title, body: copy.body });
        } catch {
          // One member's failed notice never blocks the others.
        }
      }));
    },

    async scheduleSession(input: { actorUserId: string; groupId: string; title: string; startsAt: string; durationSeconds: number; maxParticipants: number; relatedLessonId?: string | null; focus?: string | null; aiTutorEnabled?: boolean; clientEventId?: string }) {
      const id = scheduledSessionId(input.actorUserId, input.groupId, input.clientEventId);
      // Owner ruling 2026-10-15 (BUG-0128): Session Title allows 50 characters (the Study
      // Group Title limit), mirrored by SESSION_TITLE_MAX in the client.
      const title = requireText(input.title, "Session Title", 50);
      const startsAt = parseStartInstant(input.startsAt);
      const startsAtIso = startsAt.toISOString();
      if (!SESSION_DURATION_SECONDS.includes(input.durationSeconds as (typeof SESSION_DURATION_SECONDS)[number])) throw new StudyGroupError("validation", "Duration is required.");
      if (!Number.isInteger(input.maxParticipants) || input.maxParticipants < 2 || input.maxParticipants > 6) throw new StudyGroupError("validation", "Maximum Participants must be from 2 to 6.");
      const focus = clean(input.focus || "") || null;
      if (focus && focus.length > SESSION_FOCUS_MAX) throw new StudyGroupError("validation", "Session Focus is too long.");
      const relatedLessonId = clean(input.relatedLessonId) || null;
      if (relatedLessonId && relatedLessonId.length > RELATED_LESSON_ID_MAX) throw new StudyGroupError("validation", "Related Lesson is not part of this Course.");
      if (input.aiTutorEnabled !== undefined && typeof input.aiTutorEnabled !== "boolean") throw new StudyGroupError("validation", "aiTutorEnabled must be true or false.");

      function activeGroup(store: StudyGroupStore) {
        return store.groups.find((item) => item.id === input.groupId && item.status === "active");
      }
      function requireHost(store: StudyGroupStore) {
        const group = activeGroup(store);
        if (!group) throw new StudyGroupError("not_found", "Study Group was not found.");
        if (activeMembership(store, group.id, input.actorUserId)?.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can schedule a Live Session.");
        return group;
      }
      function sameDetails(item: LiveSessionRow, tutor: boolean) {
        return item.title === title && item.startsAt === startsAtIso && item.durationSeconds === input.durationSeconds
          && item.maxParticipants === input.maxParticipants && (item.focus || null) === focus
          && (item.relatedLessonId || null) === relatedLessonId && item.aiTutorEnabled === tutor;
      }

      let aiTutorEnabled = input.aiTutorEnabled !== false;
      if (!id) assertSchedulableStart(startsAt, deps.now());
      const projection = { schedule: input.groupId, userId: input.actorUserId, attemptId: id };
      const pre = id || (relatedLessonId && deps.courseLessons) || (aiTutorEnabled && deps.tutorStatus)
        ? await (deps.repository.readView?.(projection) ?? deps.repository.read({ group: input.groupId }))
        : undefined;
      const group = pre ? (id ? requireHost(pre) : activeGroup(pre)) : undefined;
      const findAttempt = (store: StudyGroupStore) => id === undefined ? undefined :
        store.sessions.find((item) => item.id === id || item.scheduleAliases?.includes(id));
      const replay = pre && findAttempt(pre);
      let tutorUnavailable = false;
      if (!replay) {
        if (id) assertSchedulableStart(startsAt, deps.now());
        // The Related Lesson must remain within this Group's course.
        if (group && relatedLessonId && deps.courseLessons && !(await deps.courseLessons(group.courseId)).some((lesson) => lesson.id === relatedLessonId)) {
          throw new StudyGroupError("validation", "Related Lesson is not part of this Course.");
        }
        if (group && aiTutorEnabled && deps.tutorStatus && !(await tutorAvailability(group.courseId, { fresh: true })).available) {
          // Omitted switch (legacy clients) defaults off when KS is unavailable.
          tutorUnavailable = input.aiTutorEnabled === true;
          if (tutorUnavailable && !id) throw new StudyGroupError("tutor_unavailable", "AI Tutor is offline for this course.");
          aiTutorEnabled = false;
        }
      }

      const now = deps.now().toISOString();
      const schedule = (store: StudyGroupStore) => {
        const group = requireHost(store);
        const existing = findAttempt(store);
        if (existing) {
          if (existing.groupId !== group.id || existing.status === "removed" || !sameDetails(existing, input.aiTutorEnabled ?? existing.aiTutorEnabled)) {
            throw new StudyGroupError("conflict", "This schedule attempt already belongs to a different or cancelled Live Session.");
          }
          return existing;
        }
        if (replay) throw new StudyGroupError("conflict", "This schedule attempt is no longer available.");
        if (tutorUnavailable) throw new StudyGroupError("tutor_unavailable", "AI Tutor is offline for this course.");
        // Keep the short content-based deduplication for legacy clients and two tabs.
        const duplicate = store.sessions.find((item) => item.groupId === group.id && item.status === "scheduled" &&
          sameDetails(item, aiTutorEnabled) && sameSubmitWindow(item.createdAt, now));
        if (duplicate) {
          if (id) {
            const aliases = duplicate.scheduleAliases ?? [];
            if (aliases.length >= MAX_SCHEDULE_ALIASES) {
              throw new StudyGroupError("conflict", "This Live Session already has the maximum number of merged schedule attempts.");
            }
            duplicate.scheduleAliases = [...aliases, id];
          }
          return duplicate;
        }
        const row: LiveSessionRow = {
          id: id ?? randomUUID(),
          groupId: group.id,
          title,
          relatedLessonId,
          startsAt: startsAtIso,
          durationSeconds: input.durationSeconds,
          maxParticipants: input.maxParticipants,
          focus,
          aiTutorEnabled,
          liveKitProjectId: null,
          status: "scheduled",
          startedAt: null,
          completedAt: null,
          createdAt: now,
          updatedAt: now
        };
        store.sessions.push(row);
        return row;
      };
      const duplicate = { startsAt: startsAtIso, createdAfter: new Date(Date.parse(now) - DUPLICATE_SUBMIT_WINDOW_MS).toISOString() };
      const session = await (deps.repository.updateView?.({ ...projection, duplicate }, schedule)
        ?? deps.repository.update(schedule, { group: input.groupId }));
      return sessionView(await sessionCardStore(session.id), session, input.actorUserId, { includeTutorStatus: !id });
    },

    async editSession(input: { actorUserId: string; groupId: string; sessionId: string; title?: string; relatedLessonId?: string | null; startsAt?: string; durationSeconds?: number; maxParticipants?: number; focus?: string | null; aiTutorEnabled?: boolean }) {
      if (input.title !== undefined) requireText(input.title, "Session Title", 50);
      if (input.aiTutorEnabled !== undefined && typeof input.aiTutorEnabled !== "boolean") throw new StudyGroupError("validation", "aiTutorEnabled must be true or false.");
      if (input.durationSeconds !== undefined && !STORED_SESSION_DURATION_SECONDS.includes(input.durationSeconds as (typeof STORED_SESSION_DURATION_SECONDS)[number])) throw new StudyGroupError("validation", "Duration is required.");
      if (input.maxParticipants !== undefined && (!Number.isInteger(input.maxParticipants) || input.maxParticipants < 2 || input.maxParticipants > 6)) throw new StudyGroupError("validation", "Maximum Participants must be from 2 to 6.");
      let focus: string | null | undefined;
      if (input.focus !== undefined) {
        focus = clean(input.focus || "");
        if (focus.length > SESSION_FOCUS_MAX) throw new StudyGroupError("validation", "Session Focus is too long.");
        focus = focus || null;
      }
      if (input.aiTutorEnabled !== undefined && deps.tutorStatus) {
        const pre = await readSessionAction({ action: "state", session: input.sessionId });
        const current = pre.sessions.find((item) => item.id === input.sessionId && item.groupId === input.groupId);
        const group = current ? pre.groups.find((item) => item.id === current.groupId) : undefined;
        if (input.aiTutorEnabled && group && !(await tutorAvailability(group.courseId, { fresh: true })).available) {
          throw new StudyGroupError("tutor_unavailable", "AI Tutor is offline for this course.");
        }
      }
      const projection = { action: "edit", session: input.sessionId, userId: input.actorUserId } as const;
      const { session, moved } = await updateSessionAction(projection, (store) => {
        const now = deps.now().toISOString();
        const current = store.sessions.find((item) => item.id === input.sessionId && item.groupId === input.groupId);
        if (!current || current.status === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
        if (activeMembership(store, current.groupId, input.actorUserId)?.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can edit a Live Session.");
        if (current.status !== "scheduled") throw new StudyGroupError("forbidden", "Edit Session is available only before the Session starts.");
        // Checked against the stored time: only a moved Start Time must be in the future.
        const startsAt = input.startsAt !== undefined ? parseStartTime(input.startsAt, deps.now(), current.startsAt) : undefined;
        // An upcoming Session keeps everything people planned around; only its
        // Start Time can move (BUG-0157). Resending an unchanged value is fine.
        const changesOtherThanTime =
          (input.title !== undefined && requireText(input.title, "Session Title", 50) !== current.title) ||
          (input.relatedLessonId !== undefined && (clean(input.relatedLessonId) || null) !== (current.relatedLessonId || null)) ||
          (input.durationSeconds !== undefined && input.durationSeconds !== current.durationSeconds) ||
          (input.maxParticipants !== undefined && input.maxParticipants !== current.maxParticipants) ||
          (focus !== undefined && focus !== (current.focus || null));
        if (changesOtherThanTime) throw new StudyGroupError("session_time_only", "Only the Start Time and the AI Tutor switch of an upcoming Live Session can be changed.");
        // The Host may turn the room AI Tutor on or off until the Session starts.
        if (input.aiTutorEnabled !== undefined) current.aiTutorEnabled = input.aiTutorEnabled;
        const previousStartsAt = current.startsAt;
        // Same instant written another way is not a move (no reschedule notice).
        if (startsAt && startsAt.getTime() !== new Date(current.startsAt).getTime()) current.startsAt = startsAt.toISOString();
        const moved = current.startsAt !== previousStartsAt;
        // Give even two moves in one millisecond an ordered withdrawal cutoff.
        current.updatedAt = new Date(Math.max(Date.parse(now), Date.parse(current.updatedAt) + Number(moved))).toISOString();
        if (moved) {
          // The scoped write both invalidates the old reminder and records
          // this generation. Repeating the same Start Time leaves it alone.
          for (const row of store.reminders) {
            if (row.sessionId === current.id) row.sentAt = new Date(0).toISOString();
          }
          const plans = store.intents.filter(item => item.sessionId === current.id && !item.cancelledAt && item.userId !== input.actorUserId);
          const planned = plans.map(item => item.userId);
          current.pendingReschedule = {
            id: randomUUID(), startsAt: current.startsAt, movedAt: current.updatedAt, planned,
            planGenerations: Object.fromEntries(plans.map(item => [item.userId, item.planGeneration ?? 0])),
            plannedAtByUser: Object.fromEntries(plans.map(item => [item.userId, item.plannedAt])),
            remind: Date.parse(current.startsAt) - Date.parse(now) <= STARTING_SOON_MS ? [input.actorUserId, ...planned] : [],
            availableAt: now, attempts: 0,
          };
        }
        return { session: current, moved };
      });
      if (moved) deps.wakeReschedules?.();
      return sessionView(await sessionCardStore(input.sessionId), session, input.actorUserId);
    },

    async cancelSession(input: { actorUserId: string; sessionId: string }) {
      const now = deps.now().toISOString();
      const projection = { action: "cancel", session: input.sessionId, userId: input.actorUserId } as const;
      const { title, startsAt, groupTitle, planned } = await updateSessionAction(projection, (store) => {
        const current = store.sessions.find((item) => item.id === input.sessionId);
        if (!current) throw new StudyGroupError("not_found", "Live Session was not found.");
        // The Host retrying a cancel that already went through gets the same
        // answer; only the call that cancelled notifies the planned members.
        if (current.status === "removed") {
          if (activeMembership(store, current.groupId, input.actorUserId)?.role === "host") return { title: current.title, startsAt: current.startsAt, groupTitle: "", planned: [] as string[] };
          throw new StudyGroupError("not_found", "Live Session was not found.");
        }
        if (activeMembership(store, current.groupId, input.actorUserId)?.role !== "host") throw new StudyGroupError("forbidden", "Only the Host can cancel a Live Session.");
        if (current.status !== "scheduled") throw new StudyGroupError("forbidden", "Cancel Session is available only before the Session starts.");
        current.status = "removed";
        delete current.pendingReschedule;
        current.updatedAt = now;
        for (const presence of store.presences) {
          if (presence.sessionId === current.id && presence.enteredAt && !presence.leftAt) presence.leftAt = now;
        }
        const group = store.groups.find((item) => item.id === current.groupId);
        return {
          title: current.title,
          startsAt: current.startsAt,
          groupTitle: group?.title ?? "",
          planned: store.intents.filter((item) => item.sessionId === current.id && !item.cancelledAt && item.userId !== group?.hostUserId && activeMembership(store, current.groupId, item.userId)).map((item) => item.userId)
        };
      });
      // The cancelled Session can start no more, so its pending reminders are
      // withdrawn for every audience member (BUG-0109 storage honesty).
      await deps.withdrawReminders?.({ sessionIds: [input.sessionId] })?.catch(() => undefined);
      // The members who planned to attend are told, like a reschedule or a
      // cancelled group. Best effort per member: the cancel is already saved.
      for (const userId of planned) {
        if (!(await reachable(userId))) continue;
        try {
          const profile = await deps.userProfile(userId);
          const copy = profile?.locale === "zh-CN"
            ? { title: "直播课已取消", body: `${title} 已被取消。` }
            : { title: "Live Session cancelled", body: `${title} has been cancelled.` };
          await deps.notify({
            userId,
            title: copy.title,
            body: copy.body,
            sessionId: input.sessionId,
            catalogue: {
              templateId: "LIVE_SESSION_CANCELLED",
              params: noticeParams({ id: input.sessionId, title, startsAt }, groupTitle, profile?.locale),
              // A Session can be cancelled once; one notice per learner.
              eventKey: `live-session-cancelled:${input.sessionId}:${userId}`,
              channels: ["in_app"],
              now,
            },
          });
        } catch {
          // One recipient's failure never blocks the others.
        }
      }
    },

    async getSession(input: { actorUserId: string; sessionId: string; view?: "content" }) {
      const { store, session } = await readSessionForMember(input);
      return sessionView(store, session, input.actorUserId, { includeTutorStatus: input.view !== "content" });
    },

    async getSessionTutorStatus(input: { actorUserId: string; sessionId: string }) {
      const { session, group } = await readSessionForMember(input);
      const tutor = effectiveSessionState(session, deps.now()) === "live" && session.aiTutorEnabled
        ? await tutorAvailability(group.courseId)
        : null;
      return { tutor };
    },

    // Where a link to this session sends the viewer (SG deep links,
    // 2026-10-30): one answer from the server, so the page only renders it.
    // A signed-out viewer and a session that is gone learn nothing about it.
    // Anyone else signed in sees what the deep-link page shows (title, focus,
    // time, size, Course) so they know what they would join or buy; the
    // current occupancy is a member's only, like the group's session list.
    async sessionEntry(input: { locale?: Locale; actorUserId: string | null; sessionId: string }) {
      const now = deps.now();
      const userId = input.actorUserId;
      // `now` is the server's clock: the page times its re-check from it, so
      // a device clock that runs ahead does not ask again every second.
      const nothing = (signedIn: boolean) => ({ next: sessionEntryNext({ signedIn, found: false, state: null, missed: false, courseAvailable: false, courseAccess: false, member: false, host: false, seatForViewer: false }), now: now.toISOString(), opensAt: null, viewer: null, session: null, group: null, course: null });
      // A signed-out visitor learns nothing and costs no store read.
      if (!userId) return nothing(false);
      const store = await deps.repository.read({ session: input.sessionId });
      const session = store.sessions.find((item) => item.id === input.sessionId && item.status !== "removed");
      const group = session ? store.groups.find((item) => item.id === session.groupId && item.status === "active") : undefined;
      const effective = session && group ? effectiveSessionState(session, now) : "removed";
      const state = effective === "removed" ? null : effective;
      if (!session || !group || !state) return nothing(true);
      const { course, allowed } = await courseAccess(userId, group.courseId);
      const member = Boolean(activeMembership(store, group.id, userId));
      const host = group.hostUserId === userId;
      const own = store.presences.find((item) => item.sessionId === session.id && item.userId === userId && Boolean(item.enteredAt));
      const seated = Boolean(own && seatHeld(own, now));
      // A member whose own seat lapsed while in the live call (X-4) is let
      // through: the room's entry asks the provider and gives the seat back,
      // or says the session is full. Only someone the server saw after the
      // start was in the call; a seat that lapsed in the waiting dialog is not.
      const seenLive = Boolean(own && session.startedAt && leaseEndsAt(own) - SEAT_LEASE_MS >= Date.parse(session.startedAt));
      const reseat = state === "live" && Boolean(own && seatLapsed(own, now)) && seenLive && providerCanList(session);
      const next = sessionEntryNext({
        signedIn: true,
        found: true,
        state,
        missed: state === "starting_soon" && !seatRenewable(session, now),
        courseAvailable: Boolean(course),
        courseAccess: allowed,
        member,
        host,
        seatForViewer: seated || reseat || seatsOpen(store, session, state) > 0
      });
      return {
        next,
        now: now.toISOString(),
        // From when a member can enter (Starting Soon, T-10).
        opensAt: state === "scheduled" ? new Date(Date.parse(session.startsAt) - STARTING_SOON_MS).toISOString() : null,
        viewer: {
          host,
          planned: Boolean(member && !host && store.intents.some((item) => item.sessionId === session.id && item.userId === userId && !item.cancelledAt))
        },
        session: {
          id: session.id,
          title: session.title,
          focus: session.focus,
          startsAt: session.startsAt,
          durationSeconds: session.durationSeconds,
          maxParticipants: session.maxParticipants,
          occupancy: member ? seatCount(store, session.id, now) : null,
          // A session that was never started keeps its state; `next` says it is over.
          state
        },
        // Only the id, for the way on; nothing of a group whose Course is no
        // longer offered to anyone outside it (it is not listed anywhere).
        group: next === "course_unavailable" || (!course && !member) ? null : { id: group.id },
        course: course ? { id: course.id, title: input.locale ? localizedCourseTitle(course, input.locale) : course.title, slug: course.slug } : null
      };
    },

    async planToAttend(input: { actorUserId: string; sessionId: string }) {
      const now = deps.now().toISOString();
      type Booking = ReminderJob & { generation: number; plannedAt: string };
      type PlanOutcome = { booking: Booking; reminder: ReminderJob | null };
      const projection = { action: "plan", session: input.sessionId, userId: input.actorUserId } as const;
      const outcome = await updateSessionAction(projection, (store): PlanOutcome | null => {
        const { session, group, membership } = requireOpenSession(store, input.sessionId, input.actorUserId);
        if (session.status !== "scheduled") throw new StudyGroupError("forbidden", "Plan to Attend is only for an unstarted Session.");
        // A session whose planned end passed without a start is over (the
        // list shows it with the ended ones); nobody can plan for it.
        if (missedUnstarted(session, deps.now(), seatCount(store, session.id, deps.now()))) throw new StudyGroupError("forbidden", "Plan to Attend is only for an unstarted Session.");
        // The Host is always reminded and is not one of the planned attendees.
        if (input.actorUserId === group.hostUserId) return null;
        const existing = store.intents.find((item) => item.sessionId === session.id && item.userId === input.actorUserId);
        if (existing && !existing.cancelledAt) return null;
        const generation = existing ? (existing.planGeneration ?? 0) + 1 : (membership.roomGeneration ?? 0);
        const move = session.pendingReschedule;
        // Before a booking snapshot was persisted only the cutoff identified
        // recipients. A same-tick replacement must sort after that cutoff.
        const cutoff = move && !move.planGenerations && !move.plannedAtByUser ? move.movedAt : undefined;
        const times = [existing?.plannedAt, existing?.cancelledAt, cutoff].map(value => Date.parse(value ?? "")).filter(Number.isFinite);
        const bookingAt = new Date(Math.max(Date.parse(now), ...times.map(time => time + 1))).toISOString();
        const booking: Booking = {
          generation,
          userId: input.actorUserId, sessionId: session.id, sessionTitle: session.title,
          groupTitle: group.title, startsAt: session.startsAt, plannedAt: bookingAt,
        };
        if (existing) {
          existing.cancelledAt = null;
          existing.plannedAt = bookingAt;
          existing.planGeneration = generation;
          // Cancelling withdrew the in-site reminder this plan already got
          // for the current Start Time; planning again brings that card back.
          // The row stays sent, so cancel / plan cycles never mail it again.
          const sent = store.reminders.find((item) => item.sessionId === session.id && item.userId === input.actorUserId);
          const reminder = sent && Date.parse(sent.sentAt) >= Date.parse(session.startsAt) - STARTING_SOON_MS
            ? booking
            : null;
          return { booking, reminder };
        }
        const row: AttendanceIntentRow = { id: randomUUID(), ...(generation && { planGeneration: generation }), sessionId: session.id, userId: input.actorUserId, plannedAt: bookingAt, cancelledAt: null };
        store.intents.push(row);
        return { booking, reminder: null };
      });
      if (!outcome) return;
      if (!(await reachable(outcome.booking.userId))) return;
      const profile = await deps.userProfile(outcome.booking.userId).catch(() => null);
      try {
        const booking = outcome.booking;
        const copy = bookedCopy(booking.sessionTitle, booking.groupTitle, profile?.locale);
        await deps.notify({
          userId: booking.userId,
          title: copy.title,
          body: copy.body,
          sessionId: booking.sessionId,
          catalogue: {
            templateId: "LIVE_SESSION_BOOKED",
            params: noticeParams({ id: booking.sessionId, title: booking.sessionTitle, startsAt: booking.startsAt }, booking.groupTitle, profile?.locale),
            // Booking again after cancelling is a new booking (PRD §5): the
            // Count bookings even if the clock is unchanged or goes backwards.
            eventKey: `live-session-booked:${booking.sessionId}:${booking.userId}:plan:${booking.generation}`,
            channels: ["in_app"],
            now: booking.plannedAt,
          },
        });
      } catch {
        // Best effort: the plan is saved.
      }
      if (outcome.reminder) {
        try {
          const job = outcome.reminder;
          const copy = reminderCopy(job, profile?.locale, deps.now());
          await deps.notify({
            userId: job.userId,
            title: copy.title,
            body: copy.body,
            sessionId: job.sessionId,
            copies: reminderCopies(job, deps.now()),
            catalogue: {
              templateId: "LIVE_SESSION_REMINDER",
              params: noticeParams({ id: job.sessionId, title: job.sessionTitle, startsAt: job.startsAt }, job.groupTitle, profile?.locale),
              // The withdrawn card comes back for this booking; the distinct
              // suffix keeps the original reminder (and its email) sent once.
              eventKey: `live-session-reminder:${job.sessionId}:${job.userId}:${job.startsAt}:rebook:${job.generation}`,
              plan: planGuard(job),
              channels: ["in_app"],
              now: outcome.booking.plannedAt,
            },
          });
        } catch {
          // Best effort: the plan is saved; the reminders view still lists the Session.
        }
      }
    },

    async cancelAttendance(input: { actorUserId: string; sessionId: string }) {
      const now = deps.now().toISOString();
      const cancel = (store: StudyGroupStore) => {
        requireOpenSession(store, input.sessionId, input.actorUserId);
        const existing = store.intents.find((item) => item.sessionId === input.sessionId && item.userId === input.actorUserId && !item.cancelledAt);
        // BR-019. A no-op must not touch an independent reminder (e.g. Host).
        if (!existing) return null;
        existing.cancelledAt = now;
        return { sessionIds: [input.sessionId], planGenerations: { [input.sessionId]: existing.planGeneration ?? 0 } };
      };
      const userId = input.actorUserId;
      if (deps.repository.updateWithWithdrawal) {
        await deps.repository.updateWithWithdrawal({ session: input.sessionId, userId }, cancel);
        return;
      }
      const cancelled = await updateSessionAction({ action: "attendance", session: input.sessionId, userId }, cancel);
      if (cancelled) await deps.withdrawReminders?.({ userId, ...cancelled })?.catch(() => undefined);
    },

    enterSession,

    startSession(input: { actorUserId: string; sessionId: string; view?: "content" }) {
      // Single-flight is scoped to the caller: a shared entry keyed only by
      // session handed a member's rejection to the Host's concurrent start.
      const startKey = `${input.sessionId}:${input.actorUserId}`;
      let start = startingSessions.get(startKey);
      if (!start) {
        const snapshot = startSessionSnapshot(input);
        start = { snapshot, views: new Map() };
        startingSessions.set(startKey, start);
      }
      const { snapshot, views } = start;
      const includeTutorStatus = input.view !== "content";
      const existingView = views.get(includeTutorStatus);
      if (existingView) return existingView;

      // Both response types share the authoritative start, even when a legacy
      // request still awaits the room status after the content response is ready.
      const response = snapshot.then(({ store, session }) =>
        sessionView(store, session, input.actorUserId, { includeTutorStatus })
      ).finally(() => {
        views.delete(includeTutorStatus);
        if (views.size === 0) startingSessions.delete(startKey);
      });
      views.set(includeTutorStatus, response);
      return response;
    },

    // A deactivated account (Student Management, review 2026-11-03 M3) is out
    // of every room at once: its seats are released, an emptied live room
    // ends, and the provider disconnects the identity instead of waiting for
    // the participant token to expire. Best effort on the provider side.
    async evictUser(input: { userId: string }) {
      let questions = 0;
      const rooms = await deps.repository.update((store) => {
        const now = deps.now();
        const affected: { id: string; liveKitProjectId: string | null; identity: string }[] = [];
        // Its queued AI Tutor questions are withdrawn (owner 2026-11-03): an
        // answer nobody will read is not produced; one being answered finishes.
        for (const row of store.tutorRequests.filter((item) => item.userId === input.userId && tutorRequestState(item) === "queued")) {
          row.status = "dead_letter";
          row.inFlight = false;
          row.terminalReason = "withdrawn";
          row.nextAttemptAt = null;
          questions += 1;
        }
        for (const presence of store.presences.filter((item) => item.userId === input.userId && !item.leftAt)) {
          const session = store.sessions.find((item) => item.id === presence.sessionId);
          presence.leftAt = now.toISOString();
          if (!session || session.status === "removed") continue;
          closeLapsedSeats(store, now, session.id);
          if (session.status === "live") {
            affected.push({ id: session.id, liveKitProjectId: session.liveKitProjectId, identity: participant(store, session.groupId, input.userId) });
            endLiveSessionIfEmpty(store, session, now);
          }
        }
        return affected;
      }, { seatsOf: input.userId });
      for (const session of rooms) await removeFromRoom(session, [session.identity]);
      return { sessions: rooms.length, questions };
    },

    async leaveSession(input: { actorUserId: string; sessionId: string; reason?: "unload" }) {
      // An unload signal (sent by clients built before the seat lease) is not
      // a Leave: the seat simply stops being renewed and lapses one lease
      // later, which is exactly what a refresh, a closed tab or a lost
      // network must do. Only an explicit Leave releases the seat now.
      if (input.reason === "unload") return;
      await deps.repository.update((store) => {
        const now = deps.now();
        const { session } = requireOpenSession(store, input.sessionId, input.actorUserId);
        closeLapsedSeats(store, now, session.id);
        const presence = store.presences.find((item) => item.sessionId === session.id && item.userId === input.actorUserId && !item.leftAt);
        if (presence) presence.leftAt = now.toISOString();
        endLiveSessionIfEmpty(store, session, now);
      }, { session: input.sessionId });
    },

    // The seat holder's heartbeat: renews the lease of the caller's own seat.
    // `seated: false` tells the client its seat is gone (lapsed while the
    // device slept or was offline, or released elsewhere) and it must enter
    // again, which re-runs every admission rule.
    async heartbeat(input: { actorUserId: string; sessionId: string }) {
      // The common case, a seat still held, is one row write: no store load
      // and no diff (QA 2026-10-19 final review B3). Anything else (the seat
      // lapsed, the session moved on, no such membership) takes the full path
      // below, which validates and answers why.
      const now = deps.now();
      const renewed = await deps.repository.renewSeat({
        sessionId: input.sessionId,
        userId: input.actorUserId,
        at: now.toISOString(),
        heldSince: new Date(now.getTime() - SEAT_LEASE_MS).toISOString(),
        startsBy: new Date(now.getTime() + STARTING_SOON_MS).toISOString()
      });
      if (renewed) return { seated: true };
      const projection = { action: "heartbeat", session: input.sessionId, userId: input.actorUserId } as const;
      return updateSessionAction(projection, (store) => {
        const now = deps.now();
        const { session } = requireOpenSession(store, input.sessionId, input.actorUserId);
        closeLapsedSeats(store, now, session.id);
        const presence = store.presences.find((item) => item.sessionId === session.id && item.userId === input.actorUserId && seatHeld(item, now));
        // A seat renews only while its session is open for seats: live, or
        // Starting Soon before its planned end. A session moved back out of
        // Starting Soon, or a waiting room left open past its end, releases
        // the seat now instead (QA final review B6, X-2).
        const renewable = seatRenewable(session, now);
        if (presence && renewable) presence.lastSeenAt = now.toISOString();
        if (presence && !renewable) presence.leftAt = now.toISOString();
        return { seated: Boolean(presence) && renewable, occupancy: seatCount(store, session.id, now), state: effectiveSessionState(session, now) };
      });
    },

    sweepPresence: () => sweepPresence(),

    async issueToken(input: { actorUserId: string; sessionId: string; recovery?: boolean }) {
      const view = { session: input.sessionId, action: "token", userId: input.actorUserId } as const;
      const { session, group, membership, enteredAt } = requireTokenSeat(await readSessionAction(view), input);
      // Course access is checked at entry and again at every token (each
      // lasts minutes): access that lapsed or was refunded mid-call ends the
      // call at the next refresh instead of lasting as long as the seat.
      if (!await deps.hasCourseAccess(input.actorUserId, group.courseId)) throw new StudyGroupError("course_access_required", "Valid Course access is required.");
      let assignedProjectId = session.liveKitProjectId;
      try {
        // Key first: a token must never be signed when the audit log line
        // cannot be written. An unset key is a typed unavailability, not a 500.
        const tokenLogKey = deps.tokenLogKey();
        if (!tokenLogKey) throw new StudyGroupError("unavailable", "The Study Group token issuance log key is not configured.");
        const profile = await deps.userProfile(input.actorUserId);
        // A hot project list is read as it stands now (a project added,
        // drained or moved to another url within the last minute).
        await deps.liveKitProjects?.refresh?.();
        // Access, profile and credentials may have waited through expiry or a re-entry.
        assignedProjectId = requireTokenSeat(await readSessionAction(view), input, enteredAt).session.liveKitProjectId;
        if (deps.liveKitProjects && deps.liveKitGateway && !assignedProjectId) {
          const selected = deps.liveKitProjects.selectForNewSession({ sessionId: session.id });
          assignedProjectId = await updateSessionAction(view, (current) => {
            const { session: row } = requireTokenSeat(current, input, enteredAt);
            row.liveKitProjectId ??= selected.id;
            return row.liveKitProjectId;
          });
        }
        const signed = deps.liveKitProjects && deps.liveKitGateway
          ? await (() => {
            if (!assignedProjectId) throw new StudyGroupError("unavailable", "LiveKit room is not assigned to a project.");
            const tokenInput = {
              project: deps.liveKitProjects!.getAssigned(assignedProjectId),
              identity: roomIdentity(input.actorUserId, membership.roomGeneration),
              name: profile?.displayName || "",
              room: session.id,
              ttlSeconds: TOKEN_TTL_SECONDS
            };
            if (!input.recovery) return deps.liveKitGateway!.issueParticipantToken(tokenInput);
            if (!deps.liveKitGateway!.recoverParticipantToken) throw new StudyGroupError("unavailable", "LiveKit credential recovery is unavailable.");
            return deps.liveKitGateway!.recoverParticipantToken(tokenInput);
          })()
          : (() => {
            if (!deps.liveKit.apiKey || !deps.liveKit.apiSecret || !deps.liveKit.url) throw new StudyGroupError("unavailable", "LiveKit is not configured.");
            return signParticipantToken({
              apiKey: deps.liveKit.apiKey,
              apiSecret: deps.liveKit.apiSecret,
              identity: roomIdentity(input.actorUserId, membership.roomGeneration),
              name: profile?.displayName || "",
              room: session.id,
              ttlSeconds: TOKEN_TTL_SECONDS,
              now: deps.now()
            });
          })();
        const issuedAt = deps.now();
        const line = encryptTokenLogLine({
          userId: input.actorUserId,
          role: membership.role,
          sessionId: session.id,
          state: "token_issued",
          at: issuedAt.toISOString()
        }, tokenLogKey);
        if (line.includes(signed.token) || (!deps.liveKitGateway && line.includes(deps.liveKit.apiSecret))) throw new StudyGroupError("unavailable", "Token log refused.");
        // Do not hand a token signed during a slow provider lookup to a
        // different membership, a released seat or a now closed session.
        const fresh = await readSessionAction(view);
        const live = requireTokenSeat(fresh, input, enteredAt);
        if (live.membership.roomGeneration !== membership.roomGeneration ||
            effectiveSessionState(live.session, deps.now()) !== "live" ||
            !fresh.presences.some(p => p.sessionId === session.id && p.userId === input.actorUserId && seatHeld(p, deps.now()))) {
          throw new StudyGroupError("forbidden", "Enter the Live Session before requesting a token.");
        }
        if (deps.repository.appendSeatTokenLog) {
          const recorded = await deps.repository.appendSeatTokenLog({
            sessionId: input.sessionId, userId: input.actorUserId, enteredAt,
            heldSince: new Date(issuedAt.getTime() - SEAT_LEASE_MS).toISOString(), line,
          });
          if (!recorded) throw new StudyGroupError("forbidden", "Enter the Live Session before requesting a token.");
        } else {
          await deps.repository.appendTokenLog(line);
        }
        return { token: signed.token, expiresAt: signed.expiresAt, liveKitUrl: "url" in signed ? signed.url : deps.liveKit.url };
      } catch (error) {
        // Issuing a token is not a user leave. Keeping the admission row makes
        // both an initial failure and a verified-recovery failure retryable,
        // and prevents concurrent token requests from evicting a valid user.
        if (error instanceof LiveKitGatewayError) {
          emitLiveKitIncident({
            sessionId: session.id,
            projectId: assignedProjectId,
            code: classifyLiveKitIncident({ source: "gateway", code: error.code, phase: "existing_room" }).code,
            source: "gateway",
            failure: error.code
          });
          throw liveKitFailure(error, "LiveKit cannot issue a verified participant token right now.");
        }
        throw error;
      }
    },

    async reportLiveKitIncident(input: { actorUserId: string; sessionId: string; code: LiveKitIncidentCode }) {
      const store = await deps.repository.read({ session: input.sessionId });
      const { session } = requireOpenSession(store, input.sessionId, input.actorUserId);
      const presence = store.presences.find((item) => item.sessionId === session.id && item.userId === input.actorUserId && item.enteredAt && !item.leftAt);
      if (!presence) throw new StudyGroupError("forbidden", "Enter the Live Session before reporting a connection issue.");
      emitLiveKitIncident({ sessionId: session.id, projectId: session.liveKitProjectId, code: input.code, source: "client" });
      return { accepted: true };
    },

    async enqueueTutor(input: { actorUserId: string; sessionId: string; text: string; clientEventId: string }) {
      const text = requireText(input.text, "AI Tutor request", TUTOR_REQUEST_MAX_LENGTH);
      const clientEventId = requiredValue(input.clientEventId, "Client event id");
      const receivedAt = deps.now().toISOString();
      // The server refuses a question while the course's KS Tutor is
      // unavailable, whatever the reason (no_key / provider_down / offline,
      // D4 in docs/phase1/ai-tutor-answer-layer.md); the room greys the
      // @AI Tutor entry out and shows why. KS-owned Tutor (2026-10-23):
      // availability follows the related Course.
      const availabilityStore = await deps.repository.read({ session: input.sessionId });
      const availabilitySession = availabilityStore.sessions.find((item) => item.id === input.sessionId);
      const availabilityGroup = availabilitySession ? availabilityStore.groups.find((item) => item.id === availabilitySession.groupId) : undefined;
      const availability: TutorAvailability = availabilityGroup
        ? await tutorAvailability(availabilityGroup.courseId)
        : { available: false, reason: "offline" };
      // Each question is a paid model call on the Course's AI Tutor, so only a
      // learner who still has that Course may ask (like issueToken).
      if (availabilityGroup && !await deps.hasCourseAccess(input.actorUserId, availabilityGroup.courseId)) {
        throw new StudyGroupError("course_access_required", "Valid Course access is required.");
      }
      return deps.repository.update((store) => {
        const existing = store.tutorRequests.find((item) => item.sessionId === input.sessionId && item.userId === input.actorUserId && item.clientEventId === clientEventId);
        // A replay of a question no longer waiting carries no position.
        if (existing) return { ...existing, position: tutorRequestPending(existing) ? tutorQueuePosition(store, existing) : null };
        const session = store.sessions.find((item) => item.id === input.sessionId);
        if (!session || session.status === "removed") throw new StudyGroupError("not_found", "Live Session was not found.");
        if (session.status === "completed") throw new StudyGroupError("session_unavailable", "This Live Session has ended.");
        if (session.status !== "live") throw new StudyGroupError("session_not_open", "AI Tutor is available only while the Live Session is live.");
        if (!session.aiTutorEnabled) throw new StudyGroupError("forbidden", "AI Tutor is not enabled for this Live Session.");
        if (!availability.available) throw new StudyGroupError("tutor_unavailable", `AI Tutor is unavailable (${availability.reason}).`);
        const presence = store.presences.find((item) => item.sessionId === session.id && item.userId === input.actorUserId);
        if (!presence || !seatHeld(presence, deps.now())) {
          // A seat that ran out (the page's heartbeats did not get through)
          // says so, so the room can tell the asker to wait for its re-entry
          // rather than "You cannot do that" (QA final review X-5).
          if (presence && seatLapsed(presence, deps.now())) throw new StudyGroupError("seat_lapsed", "Your seat lapsed; ask again once the room has re-entered.");
          throw new StudyGroupError("forbidden", "Enter the Live Session before requesting AI Tutor.");
        }
        const mine = store.tutorRequests.filter((item) => item.sessionId === session.id && item.userId === input.actorUserId);
        if (mine.filter(tutorRequestPending).length >= TUTOR_PENDING_PER_USER) throw new StudyGroupError("tutor_busy", "Wait for the AI Tutor to answer your earlier questions.");
        const minuteAgo = deps.now().getTime() - 60_000;
        if (mine.filter((item) => Date.parse(item.receivedAt) > minuteAgo).length >= TUTOR_REQUESTS_PER_MINUTE) throw new StudyGroupError("tutor_rate_limited", "Too many AI Tutor questions in a minute.");
        // No enqueue-time in-flight marking (design §3.3c): the durable claim
        // owns the single-flight marker, so a new item simply waits as queued.
        const row = {
          id: randomUUID(),
          sessionId: session.id,
          userId: input.actorUserId,
          clientEventId,
          text,
          receivedAt,
          inFlight: false,
          status: "queued" as const
        };
        store.tutorRequests.push(row);
        // Where the question stands, so the asker sees "waiting" with how many
        // are ahead rather than a bare "answering".
        return { ...row, position: tutorQueuePosition(store, row) };
      }, { session: input.sessionId });
    },

    // The asker takes back a question the Tutor has not started on.
    async withdrawTutor(input: { actorUserId: string; sessionId: string; requestId: string }) {
      const requestId = requiredValue(input.requestId, "AI Tutor request id");
      const store = await deps.repository.read({ session: input.sessionId });
      const row = store.tutorRequests.find((item) => item.id === requestId && item.sessionId === input.sessionId && item.userId === input.actorUserId);
      if (!row) throw new StudyGroupError("not_found", "That AI Tutor question was not found.");
      const outcome = await deps.repository.withdrawTutorRequest({ id: requestId, userId: input.actorUserId });
      if (outcome === "not_found") throw new StudyGroupError("not_found", "That AI Tutor question was not found.");
      if (outcome === "answering") throw new StudyGroupError("tutor_answering", "The AI Tutor is already answering that question.");
      // A retried withdrawal of a question already withdrawn says so again.
      return { id: requestId, withdrawn: outcome === "withdrawn" || (tutorRequestState(row) === "dead_letter" && row.terminalReason === "withdrawn") };
    },

    // The room Tutor's readiness: KnowledgeSystem owns the model, prompt, key
    // and budget, so this instance reports only the course-level Online state.
    async tutorHealthSnapshot() {
      return { availability: await tutorAvailability(), source: "ks" as const };
    },

    deliverTutorAnswer(input: { sessionId: string }) {
      return drainTutorSession(input.sessionId);
    },

    async recoverTutorWork() {
      // Bounded recovery (global review risk 1): leases and outbox rows
      // stranded by a crash have no inbound ask left to wake them. The claim
      // path keeps single-flight, so a session another instance is actively
      // draining simply yields nothing to claim.
      const sessions = await deps.repository.listSessionsWithPendingTutorWork({ limit: 5 });
      for (const sessionId of sessions) await drainTutorSession(sessionId);
      return { sessions: sessions.length };
    },

    dispatchReschedules,
    dispatchDueReminders: () => dispatchDueReminders(),
    dispatchDueRemindersOnRequest,

    async handleLiveKitWebhook(input: { rawBody: string; authHeader: string | null }): Promise<StudyGroupWebhookOutcome> {
      // Receipt-first ordering (slice-2 design §3): verify → insert receipt →
      // act → mark. A failure before the mark leaves the row `received` so the
      // provider retry (or sweep A plus retry) resumes instead of being
      // swallowed as a duplicate.
      const gateway = deps.liveKitGateway;
      if (!gateway?.verifyWebhook) throw new StudyGroupWebhookError("webhook_unavailable");
      let event: LiveKitWebhookEvent;
      try {
        event = await gateway.verifyWebhook({ rawBody: input.rawBody, authHeader: input.authHeader });
      } catch (error) {
        if (error instanceof LiveKitGatewayError && error.code === "unverified") {
          // The exact place an invalid or missing signature is determined.
          webhookRejectionCount += 1;
          throw new StudyGroupWebhookError("invalid_signature");
        }
        throw new StudyGroupWebhookError("webhook_unavailable");
      }
      // The gateway already parsed this body; parsing cannot throw on real traffic.
      const payload = JSON.parse(input.rawBody) as unknown;
      let inserted: boolean;
      try {
        inserted = await deps.repository.insertWebhookReceipt({
          receiptId: event.eventId,
          eventType: event.eventType,
          sessionId: event.room,
          payload
        });
      } catch (error) {
        if (error instanceof StudyGroupStoreUnsupportedError) throw new StudyGroupWebhookError("webhook_unavailable");
        throw error;
      }
      if (!inserted) {
        const existing = await deps.repository.getWebhookReceipt(event.eventId);
        // Only a crashed (`received`) or swept (`failed`/`abandoned`) delivery
        // resumes; every other existing state is a settled duplicate that must
        // have no side effect and no second mark (mirrors the stripe_events rule).
        if (existing && !(existing.status === "received" || (existing.status === "failed" && existing.failureClass === "abandoned"))) {
          return { status: "duplicate" };
        }
      }
      // Provider events are recorded, never acted on: who holds a seat is the
      // server's own lease (presence.ts), renewed by the seat holder's
      // heartbeat. A participant_left used to close seats here, which raced
      // the reload it could not tell apart from a departure (BUG-0108) and,
      // with its timestamp misread, closed nothing at all (QA N3). Verifying
      // and recording the receipt keeps the endpoint an honest audit trail.
      const result = "ignored" as const;
      // Success only: an unexpected action failure above propagates with the
      // receipt still `received` (route 500; the retry resumes it).
      await deps.repository.markWebhookProcessed({ receiptId: event.eventId, result });
      return { status: result };
    },

    consumeWebhookRejectionCount() {
      // Read-and-reset in one synchronous step: the metrics timer drains the
      // returned value, so no count is dropped or reported twice.
      const count = webhookRejectionCount;
      webhookRejectionCount = 0;
      return count;
    },

    async reconcileLiveKitState(): Promise<{ abandonedReceipts: number; sessionsChecked: number; presencesClosed: number }> {
      // Bounded reconciliation (slice-2 design §4). Sweep A errors propagate:
      // the runtime timer swallows and logs a tick at its layer. Seats are no
      // longer repaired from the provider's participant list: the seat lease
      // is the single source of truth, so this tick runs the same presence
      // sweep every backend runs.
      const abandonedReceipts = await deps.repository.abandonStaleWebhookReceipts({ olderThanSeconds: 300, limit: 50 });
      const swept = await sweepPresence();
      return { abandonedReceipts, sessionsChecked: swept.sessionsEnded, presencesClosed: swept.seatsClosed };
    },

    // Settled operational history older than HISTORY_RETENTION_DAYS goes
    // (review 2026-11-03 H2): bounded per tick, so the tables every scoped
    // read still touches (outbox, tutor requests, webhook receipts) stay
    // small. Product history is never pruned (repository.pruneHistory).
    async pruneHistory() {
      return deps.repository.pruneHistory({ olderThanDays: HISTORY_RETENTION_DAYS, limit: HISTORY_PRUNE_LIMIT });
    },

    async operationalMetrics(): Promise<StudyGroupOperationalMetrics> {
      // Redacted counts only (slice-3 design §5.2): a thin passthrough. Errors
      // propagate — including the file adapter's typed
      // StudyGroupStoreUnsupportedError — and the runtime metrics timer
      // swallows a failing tick at its layer.
      return deps.repository.studyGroupOperationalMetrics();
    },

    listReminders(actorUserId: string, locale?: "en-GB" | "zh-CN") {
      return deps.listReminders(actorUserId, locale);
    },

    listCreatableCourses(actorUserId: string, locale?: Locale) {
      return deps.accessibleCourses(actorUserId, locale);
    }
  };
}

// The metrics timer's emit-and-reset step, kept a small pure function so the
// cadence behavior is testable without timers: consume the counter (resetting
// it) and return the one redacted line when the count is above zero, else
// null. The line carries only the fixed type, the fixed reason and a number —
// never the signature, the header, the raw body, or any identity — and fires
// once per non-empty cadence, never per rejection (flood-safe).
export function webhookRejectionLogLine(service: { consumeWebhookRejectionCount?: () => number }): string | null {
  const count = service.consumeWebhookRejectionCount?.() ?? 0;
  if (count <= 0) return null;
  return JSON.stringify({ type: "study_group.webhook_rejected", reason: "invalid_signature", count });
}

export type StudyGroupService = Omit<ReturnType<typeof createStudyGroupService>, "consumeWebhookRejectionCount"> & {
  // Optional so lightweight service stand-ins in other fixtures keep
  // compiling; the runtime timer treats an absent method as a zero counter.
  consumeWebhookRejectionCount?: () => number;
};
