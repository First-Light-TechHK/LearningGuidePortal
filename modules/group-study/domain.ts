export type GroupRole = "host" | "member";
export type GroupStatus = "active" | "cancelled";
export type SessionStatus = "scheduled" | "live" | "completed" | "removed";
export type EffectiveSessionState = "scheduled" | "starting_soon" | "live" | "completed";

export type StudyGroupRow = {
  id: string;
  title: string;
  courseId: string;
  about: string;
  hostUserId: string;
  status: GroupStatus;
  createdAt: string;
  updatedAt: string;
};

export type MembershipRow = {
  id: string;
  groupId: string;
  userId: string;
  role: GroupRole;
  roomGeneration?: number;
  joinedAt: string;
  leftAt: string | null;
};

// A new move supersedes any unfinished announcement for this session. The
// availability timestamp is ISO UTC, both for the send lease and retry delay.
export type PendingReschedule = {
  id: string;
  movedAt: string;
  startsAt: string;
  planned: string[];
  planGenerations?: Record<string, number>;
  remind: string[];
  /** Captured booking timestamps for members targeted by a new move. */
  plannedAtByUser?: Record<string, string>;
  attempts: number;
  availableAt: string;
  leaseOwner?: string;
};

export type LiveSessionRow = {
  id: string;
  groupId: string;
  /** Derived UUIDs for schedule attempts merged into this session. */
  scheduleAliases?: string[];
  pendingReschedule?: PendingReschedule;
  title: string;
  relatedLessonId: string | null;
  startsAt: string;
  durationSeconds: number;
  maxParticipants: number;
  focus: string | null;
  aiTutorEnabled: boolean;
  liveKitProjectId: string | null;
  status: SessionStatus;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AttendanceIntentRow = {
  id: string;
  sessionId: string;
  userId: string;
  planGeneration?: number;
  plannedAt: string;
  cancelledAt: string | null;
};

export type PresenceRow = {
  id: string;
  sessionId: string;
  userId: string;
  requestedAt: string;
  enteredAt: string | null;
  leftAt: string | null;
  phase: "waiting" | "live";
  // The seat lease (modules/group-study/presence.ts): when the server last
  // heard from the seat holder (entry or heartbeat). The seat is released one
  // lease after it. Optional: rows written before the lease existed read
  // their enteredAt instead.
  lastSeenAt?: string | null;
  // Legacy (audit F-5), no longer written: the LiveKit connection id the
  // participant_joined webhook used to record. Seats are decided by the lease
  // above alone; the column stays so existing rows and schemas keep loading.
  liveKitParticipantSid?: string | null;
};

export type MeetingRow = {
  id: string;
  sessionId: string;
  startedAt: string;
  endedAt: string | null;
};

export type ReminderRow = {
  id: string;
  sessionId: string;
  userId: string;
  sentAt: string;
};

export type TutorRequestStatus = "queued" | "in_flight" | "answered" | "dead_letter";

export type TutorRequestRow = {
  id: string;
  sessionId: string;
  userId: string;
  clientEventId: string;
  text: string;
  receivedAt: string;
  inFlight: boolean;
  answeredAt?: string | null;
  // Durable queue fields (Phase C slice 1, design §3.1). Additive: the file
  // store leaves them undefined; the PostgreSQL adapter always sets them, and
  // inFlight mirrors `status === "in_flight"` on every row it returns.
  status?: TutorRequestStatus;
  seq?: number;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  nextAttemptAt?: string | null;
  attempts?: number;
  terminalReason?: string | null;
  outboxMessageId?: string | null;
};

export function tutorRequestState(row: TutorRequestRow): TutorRequestStatus {
  if (row.status) return row.status;
  if (row.answeredAt) return "answered";
  return row.inFlight ? "in_flight" : "queued";
}

// Fair answer order (tutor infra 2026-10-20): the room's questions are
// answered one at a time, by turns between askers — everyone's first
// question before anyone's second — and in receipt order within a turn. A
// question's turn is how many of the same asker's questions in this session
// came in before it, waiting or already answered; withdrawn and dead-lettered
// ones do not count. Counting answered ones keeps an asker whose first
// question was just answered from jumping back to the front. The PostgreSQL
// claim orders by the same key in SQL.
// Receipt order: received time, then the PostgreSQL sequence; the file store
// has no sequence, so its array order (append order) breaks the last tie.
function tutorReceiptOrder(index: Map<TutorRequestRow, number>) {
  return (left: TutorRequestRow, right: TutorRequestRow) =>
    left.receivedAt.localeCompare(right.receivedAt) || (left.seq ?? 0) - (right.seq ?? 0) || (index.get(left) ?? 0) - (index.get(right) ?? 0);
}

export function tutorFairTurn(rows: TutorRequestRow[], row: TutorRequestRow) {
  return tutorFairTurns(rows).get(row) ?? 0;
}

// Every row's turn in one pass: each asker's countable rows in receipt order.
export function tutorFairTurns(rows: TutorRequestRow[]) {
  const byAsker = new Map<string, TutorRequestRow[]>();
  for (const row of rows) {
    const key = `${row.sessionId}\u0000${row.userId}`;
    const list = byAsker.get(key);
    if (list) list.push(row);
    else byAsker.set(key, [row]);
  }
  const receipt = tutorReceiptOrder(new Map(rows.map((row, position) => [row, position])));
  const turns = new Map<TutorRequestRow, number>();
  for (const list of byAsker.values()) {
    list.sort(receipt);
    let counted = 0;
    for (const row of list) {
      turns.set(row, counted);
      if (tutorRequestState(row) !== "dead_letter") counted += 1;
    }
  }
  return turns;
}

export function compareTutorFairOrder(rows: TutorRequestRow[]) {
  const turns = tutorFairTurns(rows);
  const receipt = tutorReceiptOrder(new Map(rows.map((row, position) => [row, position])));
  return (left: TutorRequestRow, right: TutorRequestRow) => (turns.get(left) ?? 0) - (turns.get(right) ?? 0) || receipt(left, right);
}

// Who the AI Tutor answer replies to, so everyone in the room can tell which
// question an answer belongs to (QA 2026-10-19 N6).
export type TutorReplyTo = { name: string; question: string };
// `reason` is the failure class of an unavailable answer. It rides in the JSON
// payload: no schema change. The Tutor's reply format is KnowledgeSystem's.
export type TutorOutboxPayload = { room: string; projectId: string; text: string; messageId: string; mode?: string; replyTo?: TutorReplyTo; reason?: string };

export type OutboxKind = "room_message";
export type OutboxStatus = "queued" | "sending" | "delivered" | "failed" | "dead";

export type OutboxRow = {
  id: string;
  kind: OutboxKind;
  dedupeKey: string;
  sessionId: string;
  payload: TutorOutboxPayload;
  status: OutboxStatus;
  attempts: number;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  nextAttemptAt: string | null;
  failureClass: string | null;
  createdAt: string;
  deliveredAt: string | null;
};

export type StudyGroupStore = {
  groups: StudyGroupRow[];
  memberships: MembershipRow[];
  sessions: LiveSessionRow[];
  intents: AttendanceIntentRow[];
  presences: PresenceRow[];
  meetings: MeetingRow[];
  reminders: ReminderRow[];
  tutorRequests: TutorRequestRow[];
  outbox: OutboxRow[];
};

// What a Host can schedule (owner 2026-10-29: 10/20/30/40 minutes).
export const SESSION_DURATION_SECONDS = [600, 1200, 1800, 2400] as const;
// What a stored Session may carry: the schedulable set plus the earlier
// 45/60/90-minute choices, so Sessions scheduled before 2026-10-29 stay valid.
export const STORED_SESSION_DURATION_SECONDS = [...SESSION_DURATION_SECONDS, 2700, 3600, 5400] as const;
export const STARTING_SOON_MS = 10 * 60 * 1000;
export const TOKEN_TTL_SECONDS = 10 * 60;

export function emptyStore(): StudyGroupStore {
  return { groups: [], memberships: [], sessions: [], intents: [], presences: [], meetings: [], reminders: [], tutorRequests: [], outbox: [] };
}

export function plannedEndMs(session: { startsAt: string; durationSeconds: number }) {
  return new Date(session.startsAt).getTime() + session.durationSeconds * 1000;
}

export function missedUnstarted(session: { status: string; startsAt: string; durationSeconds: number }, now: Date, occupancyCount: number) {
  return session.status === "scheduled" && occupancyCount === 0 && now.getTime() >= plannedEndMs(session);
}

export function effectiveSessionState(session: LiveSessionRow, now: Date): EffectiveSessionState | "removed" {
  if (session.status === "removed") return "removed";
  if (session.status === "completed") return "completed";
  if (session.status === "live") return "live";
  const opensAt = new Date(session.startsAt).getTime() - STARTING_SOON_MS;
  return now.getTime() >= opensAt ? "starting_soon" : "scheduled";
}

export class StudyGroupError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "StudyGroupError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Scoped reads (backend review 2026-11-03 H2). The service used to load the
// whole Study Group store for every request; a request about one session, one
// group or one user's seats now names its scope, and the repository loads
// only those rows. The rule for what a scope holds lives here, once, so the
// file adapter filters exactly what the PostgreSQL adapter selects, and the
// unit suite (file adapter) proves every scoped call site needs nothing more.
//
//   { session }  the session, its group, the group's memberships and every row
//                of that session (intents, presences, meetings, reminders, tutor
//                requests, outbox).
//   { group }    the group, its memberships, its sessions and every row of
//                those sessions.
//   { seatsOf }  the sessions where this user holds an open seat (presence
//                without leftAt), with their groups, memberships and rows.
export type StudyGroupScope = { session: string } | { group: string } | { seatsOf: string };

export function scopeSessionIds(store: StudyGroupStore, scope: StudyGroupScope): Set<string> {
  if ("session" in scope) return new Set([scope.session]);
  if ("group" in scope) return new Set(store.sessions.filter((item) => item.groupId === scope.group).map((item) => item.id));
  return new Set(store.presences.filter((item) => item.userId === scope.seatsOf && !item.leftAt).map((item) => item.sessionId));
}

/** The rows of `store` that `scope` holds, as the same row objects (a mutation through the subset reaches the whole). */
export function scopeStore(store: StudyGroupStore, scope: StudyGroupScope): StudyGroupStore {
  const sessionIds = scopeSessionIds(store, scope);
  const sessions = store.sessions.filter((item) => sessionIds.has(item.id));
  const groupIds = new Set(sessions.map((item) => item.groupId));
  if ("group" in scope) groupIds.add(scope.group);
  const ofSession = <T extends { sessionId: string }>(rows: T[]) => rows.filter((item) => sessionIds.has(item.sessionId));
  return {
    groups: store.groups.filter((item) => groupIds.has(item.id)),
    memberships: store.memberships.filter((item) => groupIds.has(item.groupId)),
    sessions,
    intents: ofSession(store.intents),
    presences: ofSession(store.presences),
    meetings: ofSession(store.meetings),
    reminders: ofSession(store.reminders),
    tutorRequests: ofSession(store.tutorRequests),
    outbox: ofSession(store.outbox)
  };
}

/**
 * Rows a scoped mutation added (appended to the whole store) or replaced by a
 * new object under a known id (swapped in, so the file adapter persists what
 * PostgreSQL's by-id diff persists); a shared object changed in place is
 * already in the whole store.
 */
export function mergeScopedRows(whole: StudyGroupStore, scoped: StudyGroupStore) {
  for (const table of Object.keys(whole) as Array<keyof StudyGroupStore>) {
    const rows = whole[table] as Array<{ id: string }>;
    const at = new Map(rows.map((row, index) => [row.id, index]));
    for (const row of scoped[table] as Array<{ id: string }>) {
      const index = at.get(row.id);
      if (index === undefined) rows.push(row);
      else if (rows[index] !== row) rows[index] = row;
    }
  }
}
