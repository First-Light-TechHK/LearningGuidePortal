import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { compareTutorFairOrder, emptyStore, mergeScopedRows, plannedEndMs, scopeStore, tutorRequestState, type LiveSessionRow, type MembershipRow, type OutboxRow, type StudyGroupRow, type StudyGroupScope, type StudyGroupStore, type TutorOutboxPayload, type TutorRequestRow, type TutorRequestStatus } from "./domain";

export type {
  OutboxKind,
  OutboxRow,
  OutboxStatus,
  StudyGroupScope,
  TutorRequestRow,
  TutorRequestStatus
} from "./domain";

// What the history prune removed (review 2026-11-03 H2): settled operational
// rows only, never product history (groups, memberships, sessions, intents,
// presences, meetings, reminders stay).
export type StudyGroupPruneResult = Readonly<{ outbox: number; tutorRequests: number; webhookReceipts: number }>;

// The receipt status union mirrors the CHECK on study_group_webhook_receipts
// in db/migrations/012_study_group_persistence.sql.
export type WebhookReceiptStatus = "received" | "processed" | "ignored" | "failed";
export type WebhookReceiptRow = Readonly<{
  receiptId: string;
  status: WebhookReceiptStatus;
  failureClass: string | null;
}>;

// Redacted operational metrics (Phase C slice 3): counts and one age only —
// never identities, session ids, receipt ids, or payload contents. These feed
// the CloudWatch metric filters behind the release-gate alarms
// (release-runbook.md § Study Group / LiveKit release gate).
export type StudyGroupOperationalMetrics = Readonly<{
  tutorQueued: number;
  tutorInFlight: number;
  tutorDeadLetter: number;
  tutorOldestQueuedAgeSeconds: number;
  webhookAbandoned: number;
  webhookFailed: number;
}>;

// Only the caller’s role, aggregate member count and live flag accompany the group.
export type GroupCard = {
  group: StudyGroupRow;
  role: MembershipRow["role"] | null;
  memberCount: number;
  live: boolean;
};

export type MineGroup = GroupCard & { role: MembershipRow["role"]; joinedAt: string };

// Writable projections are selected under the write barrier. Leaving needs
// the actor's past membership as well as open and recently expired seats.
export type SessionActionProjection = { session: string } & (
  | { action: "state" }
  | { action: "enter" | "heartbeat" | "plan" | "attendance" | "edit" | "cancel" | "token"; userId: string }
  | { action: "finishMove"; userIds: readonly string[] }
);

export type ScheduleProjection = {
  schedule: string;
  userId: string;
  attemptId?: string;
  duplicate?: { startsAt: string; createdAfter: string };
};

type SharedProjection = ScheduleProjection | { activity: Date } | { reminderTick: Date } | SessionActionProjection;
// The leave projection locks queued questions and cannot run under READ ONLY.
export type StudyGroupChange = SharedProjection | { leave: string; userId: string } | { cancelGroup: string };
export type StudyGroupView =
  | SharedProjection
  | { detail: string; viewer: string | null }
  | { sessionCard: string }
  | { remindersFor: string; now: Date };

export type LearnerSchedule = {
  memberships: Pick<MembershipRow, "userId" | "groupId" | "role" | "leftAt">[];
  groups: Pick<StudyGroupRow, "id" | "status">[];
  sessions: Pick<LiveSessionRow, "groupId" | "startsAt" | "status">[];
};

export type MemberWithdrawal = { sessionIds: string[]; planGenerations?: Record<string, number> };
export type MemberChange = { leave: string; userId: string } | { session: string; userId: string };

// The port is extended additively (design §3.1): the durable tutor-queue and
// outbox operations are implemented by the PostgreSQL adapter
// (repositories/studyGroupRepository.ts) and, to keep one service code path,
// trivially by the single-process file adapter below. The webhook-receipt
// operations are used only by the slice-2 route, which never runs on the file
// store, so the file adapter refuses them with a typed error.
export type SeatTokenLog = { sessionId: string; userId: string; enteredAt: string; heldSince: string; line: string };
export type StudyGroupRepository = {
  // With a scope (domain.ts StudyGroupScope, review 2026-11-03 H2) only the
  // rows the scope holds are loaded; without one, the whole store. A scoped
  // update() sees and writes those rows only (the file adapter filters the
  // same way, so the unit suite proves a scope is wide enough).
  read(scope?: StudyGroupScope): Promise<StudyGroupStore>;
  // Optional for stores without indexed membership reads.
  readMine?(actorUserId: string): Promise<MineGroup[]>;
  readDiscover?(actorUserId: string | null, courseId?: string): Promise<GroupCard[]>;
  readGroupCard?(groupId: string, userId: string): Promise<GroupCard | null>;
  readLearnerSchedule?(actorUserId: string): Promise<LearnerSchedule>;
  readView?(view: StudyGroupView): Promise<StudyGroupStore>;
  updateView?<T>(view: StudyGroupChange, mutate: (store: StudyGroupStore) => T): Promise<T>;
  // Stores sharing the product database commit both sides on one connection.
  updateWithWithdrawal?<T extends MemberWithdrawal | null>(change: MemberChange, mutate: (store: StudyGroupStore) => T): Promise<T>;
  // Creation is atomic with host membership. A duplicate active group returns false.
  createHostGroup?(group: StudyGroupRow): Promise<boolean>;
  editHostGroup?(groupId: string, userId: string, edit: (card: GroupCard | null) => GroupCard): Promise<GroupCard>;
  // Match the same active group and course after the caller verifies access.
  joinMember?(groupId: string, userId: string, courseId: string, joinedAt: string): Promise<GroupCard | null>;
  appendTokenLog(line: string): Promise<void>;
  appendSeatTokenLog?(input: SeatTokenLog): Promise<boolean>;
  update<T>(mutate: (store: StudyGroupStore) => T | Promise<T>, scope?: StudyGroupScope): Promise<T>;
  listPendingReschedules(input: { now: string; limit: number }): Promise<string[]>;
  // Bounded removal of settled operational history older than the cutoff:
  // delivered or dead outbox rows, answered or dead-lettered tutor requests,
  // settled webhook receipts. The only deletion path; update() still refuses
  // to delete (persistDiff assertNoDeletions).
  pruneHistory(input: { olderThanDays: number; limit: number }): Promise<StudyGroupPruneResult>;
  // The heartbeat's one-row write: moves lastSeenAt of the caller's open seat
  // to `at` when that seat was last seen after `heldSince` (still held) and
  // its session is live, or scheduled with a start at or before `startsBy`
  // (Starting Soon) and a planned end after `at` (presence.ts seatRenewable).
  // Returns whether a seat was renewed. Touches nothing else, so a room full
  // of heartbeats never loads the store.
  renewSeat(input: { sessionId: string; userId: string; at: string; heldSince: string; startsBy: string }): Promise<boolean>;

  // durable tutor queue (hazard 2). A claim that dead-letters an item whose
  // attempts ran out (every attempt died with its process) queues an
  // "unavailable" room message for it while the session is live (QA M21).
  claimNextTutorRequest(input: {
    sessionId: string; leaseOwner: string; leaseSeconds: number; maxAttempts: number;
  }): Promise<TutorRequestRow | null>;
  settleTutorRequest(input: {
    id: string; leaseOwner: string;
    outcome: { status: "answered" | "dead_letter"; terminalReason: string };
    outbox?: TutorOutboxPayload;
  }): Promise<void>;
  // The asker takes back a question nobody has started answering (tutor
  // infra 2026-10-20): only a queued row of theirs settles, as dead_letter
  // "withdrawn"; one being answered, or settled, is left alone and says so.
  withdrawTutorRequest(input: { id: string; userId: string }): Promise<"withdrawn" | "answering" | "settled" | "not_found">;

  // durable room-message outbox (at-least-once publish, bounded)
  claimNextOutboxMessage(input: { sessionId: string; leaseOwner: string; leaseSeconds: number }): Promise<OutboxRow | null>;
  markOutboxDelivered(input: { id: string; leaseOwner: string }): Promise<void>;
  // A row that runs out of attempts goes dead and, unless it already was an
  // "unavailable" notice, queues one (dedupe key `<key>:unavailable`, same
  // messageId, empty text): the asker hears that no answer is coming instead
  // of nothing (QA M21). The notice gets its own bounded attempts.
  markOutboxFailed(input: { id: string; leaseOwner: string; failureClass: string; maxAttempts: number; retryDelaySeconds: number }): Promise<void>;

  // webhook receipts (used by the slice-2 route; operations land now)
  insertWebhookReceipt(input: { receiptId: string; eventType: string; sessionId: string | null; payload: unknown }): Promise<boolean>;
  getWebhookReceipt(receiptId: string): Promise<WebhookReceiptRow | null>;
  markWebhookProcessed(input: { receiptId: string; result: "processed" | "ignored" | "failed"; failureClass?: string }): Promise<void>;

  // bounded reconciliation sweeps (slice-2 design §4). Sweep A abandons
  // receipts stuck in `received`; sweep B lists live sessions that still have
  // an open presence. Both are PostgreSQL-only facts about durable dedupe and
  // presence state, so the file adapter refuses them like the receipt ops.
  abandonStaleWebhookReceipts(input: { olderThanSeconds: number; limit: number }): Promise<number>;
  listLiveSessionsWithOpenPresences(limit: number): Promise<ReadonlyArray<{ id: string; liveKitProjectId: string | null }>>;
  // Bounded tutor recovery (global review risk 1): session ids whose durable
  // tutor work has no inbound ask left to wake it — queued items that came due,
  // in-flight leases that expired, and outbox rows that are due or whose send
  // lease expired. The drain itself re-claims through the normal single-flight
  // claim, so a session another instance is actively draining yields nothing.
  listSessionsWithPendingTutorWork(input: { limit: number }): Promise<string[]>;

  // redacted operational metrics (slice-3 design §5.2): one aggregate read of
  // durable facts only. The file adapter refuses it like the receipt ops; the
  // PostgreSQL implementation serves the runtime metrics timer.
  studyGroupOperationalMetrics(): Promise<StudyGroupOperationalMetrics>;
};

export class StudyGroupStoreUnsupportedError extends Error {
  readonly code = "store_unsupported";

  constructor(operation: string) {
    super(`${operation} is not supported in the file Study Group store.`);
    this.name = "StudyGroupStoreUnsupportedError";
  }
}

function withoutMinutes(session: StudyGroupStore["sessions"][number] & { durationMinutes?: number; liveKitProjectId?: string | null }) {
  const { durationMinutes: _minutes, ...rest } = session;
  return { ...rest, liveKitProjectId: rest.liveKitProjectId ?? null };
}

function normalise(value: Partial<StudyGroupStore> | null): StudyGroupStore {
  const base = emptyStore();
  if (!value) return base;
  return {
    groups: value.groups ?? [],
    memberships: value.memberships ?? [],
    sessions: (value.sessions ?? []).map((session) => withoutMinutes(session)),
    intents: value.intents ?? [],
    presences: value.presences ?? [],
    meetings: value.meetings ?? [],
    reminders: value.reminders ?? [],
    tutorRequests: value.tutorRequests ?? [],
    outbox: value.outbox ?? []
  };
}

const tutorStatus = tutorRequestState;

function queuedOutbox(dedupeKey: string, sessionId: string, payload: TutorOutboxPayload): OutboxRow {
  return {
    id: randomUUID(),
    kind: "room_message",
    dedupeKey,
    sessionId,
    payload,
    status: "queued",
    attempts: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    failureClass: null,
    createdAt: new Date().toISOString(),
    deliveredAt: null
  };
}

function dueAt(value: string | null | undefined, nowMs: number) {
  return !value || Date.parse(value) <= nowMs;
}

// One write queue per store file for the whole process. The dev server
// evaluates this module more than once (one copy per route bundle, again
// after a recompile), and each copy used to keep its own queue: two copies
// then wrote the file at once, lost each other's changes and raced on the
// temporary file (a 500 on enter or heartbeat).
const fileQueues = globalThis as typeof globalThis & { __lgStudyGroupFileQueues?: Map<string, Promise<unknown>> };

export function createStudyGroupRepository(directory: string): StudyGroupRepository {
  const file = path.join(directory, "study-group.json");
  const queues = (fileQueues.__lgStudyGroupFileQueues ??= new Map());

  async function readWhole(): Promise<StudyGroupStore> {
    try {
      return normalise(JSON.parse(await readFile(file, "utf8")) as StudyGroupStore);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
      throw error;
    }
  }

  async function read(scope?: StudyGroupScope): Promise<StudyGroupStore> {
    const whole = await readWhole();
    return scope ? scopeStore(whole, scope) : whole;
  }

  async function write(store: StudyGroupStore) {
    await mkdir(directory, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(store)}\n`, "utf8");
    await rename(tmp, file);
  }

  async function appendTokenLog(line: string) {
    await mkdir(directory, { recursive: true });
    const logFile = path.join(directory, "token-issuance.log");
    let previous = "";
    try {
      previous = await readFile(logFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await writeFile(logFile, `${previous}${line}\n`, "utf8");
  }

  function update<T>(mutate: (store: StudyGroupStore) => T | Promise<T>, scope?: StudyGroupScope) {
    const run = (queues.get(file) ?? Promise.resolve()).then(async () => {
      const whole = await readWhole();
      // The scoped view shares its row objects with the whole store, so a
      // change made through it is already in `whole`; only added rows merge.
      const store = scope ? scopeStore(whole, scope) : whole;
      const result = await mutate(store);
      if (scope) mergeScopedRows(whole, store);
      await write(whole);
      return result;
    });
    queues.set(file, run.then(() => undefined, () => undefined));
    return run;
  }

  function renewSeat(input: { sessionId: string; userId: string; at: string; heldSince: string; startsBy: string }) {
    return update((store) => {
      const session = store.sessions.find((item) => item.id === input.sessionId);
      if (!session) return false;
      const open = session.status === "live"
        || (session.status === "scheduled" && Date.parse(session.startsAt) <= Date.parse(input.startsBy) && plannedEndMs(session) > Date.parse(input.at));
      if (!open) return false;
      const since = Date.parse(input.heldSince);
      const seat = store.presences.find((item) => item.sessionId === input.sessionId && item.userId === input.userId && item.enteredAt && !item.leftAt && Date.parse(item.lastSeenAt ?? item.enteredAt) > since);
      if (!seat) return false;
      if (Date.parse(input.at) > Date.parse(seat.lastSeenAt ?? seat.enteredAt!)) seat.lastSeenAt = input.at;
      return true;
    });
  }

  // The durable operations below are single-process equivalents of the
  // PostgreSQL adapter's statements (design §3.1/§4.3). Leases, attempts and
  // dead letters behave the same; cross-process single-flight does not exist
  // on the file store (dev-only stopgap, FIX-PROPOSAL §3).
  async function claimNextTutorRequest(input: {
    sessionId: string; leaseOwner: string; leaseSeconds: number; maxAttempts: number;
  }): Promise<TutorRequestRow | null> {
    for (;;) {
      const claimed = await update((store) => {
        const now = Date.now();
        const rows = store.tutorRequests.filter((item) => item.sessionId === input.sessionId);
        const active = rows.find((item) => tutorStatus(item) === "in_flight" && item.leaseExpiresAt && Date.parse(item.leaseExpiresAt) > now);
        if (active) return null;
        const candidate = rows
          .filter((item) => {
            const status = tutorStatus(item);
            if (status !== "queued" && status !== "in_flight") return false;
            if (!dueAt(item.nextAttemptAt, now)) return false;
            // An in-flight row with no lease (legacy pre-marked rows) is reclaimable.
            if (status === "in_flight" && item.leaseExpiresAt && Date.parse(item.leaseExpiresAt) > now) return false;
            return true;
          })
          .sort(compareTutorFairOrder(rows))[0];
        if (!candidate) return null;
        candidate.status = "in_flight";
        candidate.inFlight = true;
        candidate.leaseOwner = input.leaseOwner;
        candidate.leaseExpiresAt = new Date(now + input.leaseSeconds * 1000).toISOString();
        candidate.nextAttemptAt = null;
        candidate.attempts = (candidate.attempts ?? 0) + 1;
        return { ...candidate };
      });
      if (!claimed) return null;
      if ((claimed.attempts ?? 0) > input.maxAttempts) {
        // The candidate was an expired lease whose attempts had already
        // reached maxAttempts: dead-letter it and re-run the bounded claim so
        // a poisoned item cannot stall later questions (design §3.2).
        await update((store) => {
          const row = store.tutorRequests.find((item) => item.id === claimed.id);
          if (row && row.leaseOwner === input.leaseOwner && tutorStatus(row) === "in_flight") {
            row.status = "dead_letter";
            row.inFlight = false;
            row.terminalReason = "attempts_exhausted";
            row.leaseOwner = null;
            row.leaseExpiresAt = null;
            row.nextAttemptAt = null;
            const session = store.sessions.find((item) => item.id === row.sessionId);
            if (session?.status === "live" && !store.outbox.some((item) => item.dedupeKey === row.id)) {
              store.outbox.push(queuedOutbox(row.id, row.sessionId, { room: row.sessionId, projectId: session.liveKitProjectId ?? "", text: "", messageId: row.id, mode: "unavailable" }));
            }
          }
        });
        continue;
      }
      return claimed;
    }
  }

  async function settleTutorRequest(input: {
    id: string; leaseOwner: string;
    outcome: { status: "answered" | "dead_letter"; terminalReason: string };
    outbox?: TutorOutboxPayload;
  }) {
    await update((store) => {
      const row = store.tutorRequests.find((item) => item.id === input.id);
      if (!row || tutorStatus(row) !== "in_flight" || row.leaseOwner !== input.leaseOwner) return;
      row.status = input.outcome.status;
      row.inFlight = false;
      row.terminalReason = input.outcome.terminalReason;
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
      row.nextAttemptAt = null;
      if (input.outcome.status === "answered") row.answeredAt = new Date().toISOString();
      if (!input.outbox) return;
      row.outboxMessageId = input.outbox.messageId;
      if (store.outbox.some((item) => item.dedupeKey === row.id)) return;
      store.outbox.push(queuedOutbox(row.id, row.sessionId, { ...input.outbox }));
    });
  }

  async function withdrawTutorRequest(input: { id: string; userId: string }) {
    return update((store) => {
      const row = store.tutorRequests.find((item) => item.id === input.id && item.userId === input.userId);
      if (!row) return "not_found" as const;
      const status = tutorStatus(row);
      if (status === "in_flight") return "answering" as const;
      if (status !== "queued") return "settled" as const;
      row.status = "dead_letter";
      row.inFlight = false;
      row.terminalReason = "withdrawn";
      row.nextAttemptAt = null;
      return "withdrawn" as const;
    });
  }

  async function claimNextOutboxMessage(input: { sessionId: string; leaseOwner: string; leaseSeconds: number }): Promise<OutboxRow | null> {
    return update((store) => {
      const now = Date.now();
      const candidate = store.outbox
        .filter((item) => {
          if (item.sessionId !== input.sessionId) return false;
          if (item.status === "queued" || item.status === "failed") return dueAt(item.nextAttemptAt, now);
          if (item.status !== "sending") return false;
          return !item.leaseExpiresAt || Date.parse(item.leaseExpiresAt) <= now;
        })
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0];
      if (!candidate) return null;
      candidate.status = "sending";
      candidate.attempts += 1;
      candidate.leaseOwner = input.leaseOwner;
      candidate.leaseExpiresAt = new Date(now + input.leaseSeconds * 1000).toISOString();
      candidate.nextAttemptAt = null;
      return { ...candidate };
    });
  }

  async function markOutboxDelivered(input: { id: string; leaseOwner: string }) {
    await update((store) => {
      const row = store.outbox.find((item) => item.id === input.id);
      if (!row || row.status !== "sending" || row.leaseOwner !== input.leaseOwner) return;
      row.status = "delivered";
      row.deliveredAt = new Date().toISOString();
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
    });
  }

  async function markOutboxFailed(input: { id: string; leaseOwner: string; failureClass: string; maxAttempts: number; retryDelaySeconds: number }) {
    await update((store) => {
      const row = store.outbox.find((item) => item.id === input.id);
      if (!row || row.status !== "sending" || row.leaseOwner !== input.leaseOwner) return;
      row.failureClass = input.failureClass;
      row.leaseOwner = null;
      row.leaseExpiresAt = null;
      if (row.attempts >= input.maxAttempts) {
        row.status = "dead";
        row.nextAttemptAt = null;
        const noticeKey = `${row.dedupeKey}:unavailable`;
        if (row.payload.mode !== "unavailable" && !store.outbox.some((item) => item.dedupeKey === noticeKey)) {
          store.outbox.push(queuedOutbox(noticeKey, row.sessionId, { ...row.payload, text: "", mode: "unavailable" }));
        }
        return;
      }
      row.status = "failed";
      row.nextAttemptAt = new Date(Date.now() + input.retryDelaySeconds * 1000).toISOString();
    });
  }

  async function listSessionsWithPendingTutorWork(input: { limit: number }): Promise<string[]> {
    const store = await read();
    const now = Date.now();
    const pending = new Set<string>();
    for (const row of store.tutorRequests) {
      const status = tutorStatus(row);
      if (status === "queued" && dueAt(row.nextAttemptAt, now)) pending.add(row.sessionId);
      if (status === "in_flight" && (!row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= now)) pending.add(row.sessionId);
    }
    for (const row of store.outbox) {
      if ((row.status === "queued" || row.status === "failed") && dueAt(row.nextAttemptAt, now)) pending.add(row.sessionId);
      if (row.status === "sending" && (!row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= now)) pending.add(row.sessionId);
    }
    return [...pending].sort().slice(0, input.limit);
  }

  // Single-process equivalent of the PostgreSQL prune: the one path that
  // removes rows from the file store, bounded, oldest first.
  function pruneHistory(input: { olderThanDays: number; limit: number }) {
    return update((store) => {
      const cutoff = Date.now() - input.olderThanDays * 86_400_000;
      // The bound is per table, like the PostgreSQL statements' LIMIT.
      const stale = <T>(rows: T[], settled: (row: T) => boolean, at: (row: T) => string) =>
        new Set(rows.filter((row) => settled(row) && Date.parse(at(row)) < cutoff).sort((a, b) => Date.parse(at(a)) - Date.parse(at(b))).slice(0, Math.max(0, input.limit)));
      const outbox = stale(store.outbox, (row) => row.status === "delivered" || row.status === "dead", (row) => row.createdAt);
      // Like the PostgreSQL statement: a settled request whose answer or
      // "unavailable" notice is still in the outbox (by dedupe key) waits for
      // that row to be pruned first. (The file store keeps no webhook receipts.)
      const referenced = new Set(store.outbox.map((row) => row.dedupeKey));
      const tutorRequests = stale(store.tutorRequests, (row) => (tutorRequestState(row) === "answered" || tutorRequestState(row) === "dead_letter") && !referenced.has(row.id) && !referenced.has(`${row.id}:unavailable`), (row) => row.receivedAt);
      store.outbox = store.outbox.filter((row) => !outbox.has(row));
      store.tutorRequests = store.tutorRequests.filter((row) => !tutorRequests.has(row));
      return { outbox: outbox.size, tutorRequests: tutorRequests.size, webhookReceipts: 0 };
    });
  }

  return {
    read,
    appendTokenLog,
    async listPendingReschedules({ now, limit }) {
      return (await readWhole()).sessions
        .filter((session) => session.pendingReschedule && session.pendingReschedule.availableAt <= now)
        .sort((left, right) => left.pendingReschedule!.availableAt.localeCompare(right.pendingReschedule!.availableAt))
        .slice(0, limit)
        .map((session) => session.id);
    },
    update,
    pruneHistory,
    renewSeat,
    claimNextTutorRequest,
    settleTutorRequest,
    withdrawTutorRequest,
    claimNextOutboxMessage,
    markOutboxDelivered,
    markOutboxFailed,
    listSessionsWithPendingTutorWork,
    insertWebhookReceipt() {
      throw new StudyGroupStoreUnsupportedError("insertWebhookReceipt");
    },
    getWebhookReceipt() {
      throw new StudyGroupStoreUnsupportedError("getWebhookReceipt");
    },
    markWebhookProcessed() {
      throw new StudyGroupStoreUnsupportedError("markWebhookProcessed");
    },
    abandonStaleWebhookReceipts() {
      throw new StudyGroupStoreUnsupportedError("abandonStaleWebhookReceipts");
    },
    listLiveSessionsWithOpenPresences() {
      throw new StudyGroupStoreUnsupportedError("listLiveSessionsWithOpenPresences");
    },
    studyGroupOperationalMetrics() {
      throw new StudyGroupStoreUnsupportedError("studyGroupOperationalMetrics");
    }
  };
}
