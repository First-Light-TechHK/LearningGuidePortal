import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { ensureSchema, getPool, query } from "@/services/persistence/db";
import {
  emptyStore, STARTING_SOON_MS,
  type AttendanceIntentRow,
  type LiveSessionRow,
  type MeetingRow,
  type MembershipRow,
  type OutboxRow,
  type PresenceRow,
  type ReminderRow,
  type StudyGroupRow,
  type StudyGroupStore,
  type TutorOutboxPayload,
  type TutorRequestRow,
  type TutorRequestStatus
} from "@/modules/group-study/domain";
import { SEAT_LEASE_MS } from "@/modules/group-study/presence";
import { persistenceEnabled } from "@/services/persistence/config";
import { withMemberWithdrawal } from "./groupWithdrawal";
import type { SeatTokenLog, MemberChange, MemberWithdrawal, GroupCard, LearnerSchedule, ScheduleProjection, SessionActionProjection, StudyGroupChange, StudyGroupView, StudyGroupOperationalMetrics, StudyGroupPruneResult, StudyGroupRepository, StudyGroupScope, WebhookReceiptRow } from "@/modules/group-study/repository";

// Study Group production store (Phase C slice 1, design §3.1/§3.2). SQL lives
// only here (AGENTS: repositories own SQL); the schema is
// db/migrations/012_study_group_persistence.sql, mirrored by ensureSchema.
//
// Aggregate diffs and pruning retain the exclusive barrier. Targeted writes
// hold its shared side, then serialize only peers on the same business key.
// Claims and outbox delivery retain their session-level coordination.
type WriteTarget = { group: string } | { create: StudyGroupRow } | { session: string } | "tick";
const STUDY_GROUP_WRITE_LOCK = "SELECT pg_advisory_xact_lock(719302, 1)";

// Called from the already serialized notification transaction. No further
// connection or group lock. A later cancellation must wait to withdraw the
// notice, an earlier cancellation or replacement fails this predicate.
export async function acceptsPlanNotice(
  read: typeof query, sessionId: string, userId: string, generation: number, startsAt: unknown
) {
  const { rowCount } = await read(
    `SELECT 1 FROM study_group_attendance_intents i
       JOIN live_sessions s ON s.id=i.session_id
       JOIN study_groups g ON g.id=s.group_id
       JOIN study_group_memberships m ON m.group_id=g.id AND m.user_id=i.user_id
      WHERE i.session_id=$1 AND i.user_id=$2 AND i.plan_generation=$3 AND i.cancelled_at IS NULL
        AND s.starts_at=$4::timestamptz AND s.status='scheduled' AND g.status='active' AND m.left_at IS NULL`,
    [sessionId, userId, generation, startsAt]);
  return rowCount === 1;
}

type GroupDbRow = {
  id: string;
  title: string;
  course_id: string;
  about: string;
  host_user_id: string;
  status: StudyGroupRow["status"];
  created_at: Date;
  updated_at: Date;
};

type MembershipDbRow = {
  id: string;
  group_id: string;
  user_id: string;
  role: MembershipRow["role"];
  room_generation: number;
  joined_at: Date;
  left_at: Date | null;
};

type SessionDbRow = {
  id: string;
  group_id: string;
  schedule_aliases: string[];
  pending_reschedule: LiveSessionRow["pendingReschedule"] | null;
  title: string;
  related_lesson_id: string | null;
  starts_at: Date;
  duration_seconds: number;
  max_participants: number;
  focus: string | null;
  ai_tutor_enabled: boolean;
  livekit_project_id: string | null;
  status: LiveSessionRow["status"];
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

type IntentDbRow = {
  id: string;
  session_id: string;
  user_id: string;
  plan_generation: number;
  planned_at: Date;
  cancelled_at: Date | null;
};

type PresenceDbRow = {
  id: string;
  session_id: string;
  user_id: string;
  requested_at: string;
  entered_at: Date | null;
  left_at: Date | null;
  phase: PresenceRow["phase"];
  livekit_participant_sid: string | null;
  last_seen_at: Date | null;
};

type MeetingDbRow = {
  id: string;
  session_id: string;
  started_at: Date;
  ended_at: Date | null;
};

type ReminderDbRow = {
  id: string;
  session_id: string;
  user_id: string;
  sent_at: Date;
};

type TutorDbRow = {
  id: string;
  seq: string | number;
  session_id: string;
  user_id: string;
  client_event_id: string;
  text: string;
  received_at: Date;
  status: TutorRequestStatus;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date | null;
  attempts: number;
  terminal_reason: string | null;
  outbox_message_id: string | null;
  answered_at: Date | null;
};

type OutboxDbRow = {
  id: string;
  kind: OutboxRow["kind"];
  dedupe_key: string;
  session_id: string;
  payload: OutboxRow["payload"];
  status: OutboxRow["status"];
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date | null;
  failure_class: string | null;
  created_at: Date;
  delivered_at: Date | null;
};

type WebhookReceiptDbRow = {
  receipt_id: string;
  status: WebhookReceiptRow["status"];
  failure_class: string | null;
};

type LiveSessionRefDbRow = {
  id: string;
  livekit_project_id: string | null;
};

// COUNT(*) arrives as a bigint string and FLOOR(...) as a numeric string;
// Number() maps both to the integer metrics the service reports.
type OperationalMetricsDbRow = {
  tutor_queued: string | number;
  tutor_in_flight: string | number;
  tutor_dead_letter: string | number;
  tutor_oldest_queued_age_seconds: string | number;
  webhook_abandoned: string | number;
  webhook_failed: string | number;
};

function iso(value: Date): string;
function iso(value: Date | null): string | null;
function iso(value: Date | null): string | null {
  return value ? value.toISOString() : null;
}

function mapGroup(row: GroupDbRow): StudyGroupRow {
  return {
    id: row.id,
    title: row.title,
    courseId: row.course_id,
    about: row.about,
    hostUserId: row.host_user_id,
    status: row.status,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

function mapMembership(row: MembershipDbRow): MembershipRow {
  return {
    id: row.id,
    groupId: row.group_id,
    userId: row.user_id,
    role: row.role,
    ...(row.room_generation ? { roomGeneration: row.room_generation } : {}),
    joinedAt: iso(row.joined_at),
    leftAt: iso(row.left_at)
  };
}

function mapSession(row: SessionDbRow): LiveSessionRow {
  return {
    id: row.id,
    groupId: row.group_id,
    ...(row.schedule_aliases?.length ? { scheduleAliases: row.schedule_aliases } : {}),
    ...(row.pending_reschedule ? { pendingReschedule: row.pending_reschedule } : {}),
    title: row.title,
    relatedLessonId: row.related_lesson_id,
    startsAt: iso(row.starts_at),
    durationSeconds: row.duration_seconds,
    maxParticipants: row.max_participants,
    focus: row.focus,
    aiTutorEnabled: row.ai_tutor_enabled,
    liveKitProjectId: row.livekit_project_id,
    status: row.status,
    startedAt: iso(row.started_at),
    completedAt: iso(row.completed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at)
  };
}

function mapIntent(row: IntentDbRow): AttendanceIntentRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    ...(row.plan_generation ? { planGeneration: row.plan_generation } : {}),
    plannedAt: iso(row.planned_at),
    cancelledAt: iso(row.cancelled_at)
  };
}

function mapPresence(row: PresenceDbRow): PresenceRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    requestedAt: row.requested_at,
    enteredAt: iso(row.entered_at),
    leftAt: iso(row.left_at),
    phase: row.phase,
    // NULL (including every row written before the column existed) reads as
    // "connection unknown"; the webhook's timestamp guard decides for it.
    liveKitParticipantSid: row.livekit_participant_sid ?? null,
    // The seat lease (presence.ts); NULL on rows written before the column
    // existed, which the lease reads as their entry time.
    lastSeenAt: iso(row.last_seen_at ?? null)
  };
}

function mapMeeting(row: MeetingDbRow): MeetingRow {
  return { id: row.id, sessionId: row.session_id, startedAt: iso(row.started_at), endedAt: iso(row.ended_at) };
}

function mapReminder(row: ReminderDbRow): ReminderRow {
  return { id: row.id, sessionId: row.session_id, userId: row.user_id, sentAt: iso(row.sent_at) };
}

function mapTutorRequest(row: TutorDbRow): TutorRequestRow {
  return {
    id: row.id,
    sessionId: row.session_id,
    userId: row.user_id,
    clientEventId: row.client_event_id,
    text: row.text,
    receivedAt: iso(row.received_at),
    inFlight: row.status === "in_flight",
    answeredAt: iso(row.answered_at),
    status: row.status,
    seq: Number(row.seq),
    leaseOwner: row.lease_owner,
    leaseExpiresAt: iso(row.lease_expires_at),
    nextAttemptAt: iso(row.next_attempt_at),
    attempts: row.attempts,
    terminalReason: row.terminal_reason,
    outboxMessageId: row.outbox_message_id
  };
}

function mapOutbox(row: OutboxDbRow): OutboxRow {
  return {
    id: row.id,
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    sessionId: row.session_id,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: iso(row.lease_expires_at),
    nextAttemptAt: iso(row.next_attempt_at),
    failureClass: row.failure_class,
    createdAt: iso(row.created_at),
    deliveredAt: iso(row.delivered_at)
  };
}

function mapWebhookReceipt(row: WebhookReceiptDbRow): WebhookReceiptRow {
  return {
    receiptId: row.receipt_id,
    status: row.status,
    failureClass: row.failure_class
  };
}

function mapLiveSessionRef(row: LiveSessionRefDbRow): { id: string; liveKitProjectId: string | null } {
  return { id: row.id, liveKitProjectId: row.livekit_project_id };
}

// The WHERE clauses of a scoped load (domain.ts StudyGroupScope, review
// 2026-11-03 H2): the same rows scopeStore() keeps on the file adapter.
// `children` filters every per-session table by session_id.
function scopeClauses(scope: StudyGroupScope | undefined): { groups: string; memberships: string; sessions: string; children: string; params: unknown[] } {
  if (!scope) return { groups: "", memberships: "", sessions: "", children: "", params: [] };
  if ("session" in scope) {
    return {
      groups: " WHERE id IN (SELECT group_id FROM live_sessions WHERE id = $1)",
      memberships: " WHERE group_id IN (SELECT group_id FROM live_sessions WHERE id = $1)",
      sessions: " WHERE id = $1",
      children: " WHERE session_id = $1",
      params: [scope.session]
    };
  }
  if ("group" in scope) {
    return {
      groups: " WHERE id = $1",
      memberships: " WHERE group_id = $1",
      sessions: " WHERE group_id = $1",
      children: " WHERE session_id IN (SELECT id FROM live_sessions WHERE group_id = $1)",
      params: [scope.group]
    };
  }
  const open = "(SELECT session_id FROM study_group_presences WHERE user_id = $1 AND left_at IS NULL)";
  return {
    groups: ` WHERE id IN (SELECT group_id FROM live_sessions WHERE id IN ${open})`,
    memberships: ` WHERE group_id IN (SELECT group_id FROM live_sessions WHERE id IN ${open})`,
    sessions: ` WHERE id IN ${open}`,
    children: ` WHERE session_id IN ${open}`,
    params: [scope.seatsOf]
  };
}

// Select IDs once per transaction, not once for every dependent table.
// A seat may lapse even on a session that is no longer live. A live room
// with no held seat needs the full release history for its grace period.
async function viewClauses(client: PoolClient, view: Exclude<StudyGroupView | StudyGroupChange, ScheduleProjection | SessionActionProjection | { cancelGroup: string }>) {
  if ("detail" in view) return scopeClauses({ group: view.detail });
  if ("leave" in view) return scopeClauses({ group: view.leave });
  if ("sessionCard" in view) return scopeClauses({ session: view.sessionCard });
  let rows: Array<{ id: string }>;
  if ("activity" in view) {
    const threshold = new Date(view.activity.getTime() - SEAT_LEASE_MS);
    ({ rows } = await client.query<{ id: string }>(
      `SELECT id FROM live_sessions s
       WHERE status='live' AND NOT EXISTS (
         SELECT 1 FROM study_group_presences p WHERE p.session_id=s.id AND entered_at IS NOT NULL
           AND left_at IS NULL AND COALESCE(last_seen_at, entered_at) > $1)
       UNION SELECT session_id FROM study_group_presences
       WHERE entered_at IS NOT NULL AND left_at IS NULL AND COALESCE(last_seen_at, entered_at) <= $1`,
      [threshold]));
  } else if ("reminderTick" in view) {
    ({ rows } = await client.query<{ id: string }>(
      `SELECT s.id FROM live_sessions s JOIN study_groups g ON g.id=s.group_id
       WHERE s.status='scheduled' AND g.status='active' AND s.starts_at > $1 AND s.starts_at <= $2`,
      [view.reminderTick, new Date(view.reminderTick.getTime() + STARTING_SOON_MS)]));
  } else {
    ({ rows } = await client.query<{ id: string }>(
      `SELECT s.id FROM study_group_memberships m JOIN live_sessions s ON s.group_id=m.group_id
       WHERE m.user_id=$1 AND m.left_at IS NULL AND s.status='scheduled' AND s.starts_at > $2`,
      [view.remindersFor, view.now]));
  }
  if (!rows.length) return null;
  const groups = "(SELECT group_id FROM live_sessions WHERE id = ANY($1::text[]))";
  return {
    groups: ` WHERE id IN ${groups}`,
    memberships: ` WHERE group_id IN ${groups}`,
    sessions: " WHERE id = ANY($1::text[])",
    children: " WHERE session_id = ANY($1::text[])",
    params: [rows.map(row => row.id)]
  };
}

// Project the rows each command inspects or changes under the existing write barrier.
async function loadSessionAction(client: PoolClient, view: SessionActionProjection): Promise<StudyGroupStore> {
  const store = emptyStore();
  const key = [view.session];
  store.sessions = (await client.query<SessionDbRow>("SELECT * FROM live_sessions WHERE id=$1", key)).rows.map(mapSession);
  const session = store.sessions[0];
  if (!session || (view.action === "finishMove" && !view.userIds.length)) return store;
  store.groups = (await client.query<GroupDbRow>("SELECT * FROM study_groups WHERE id=$1", [session.groupId])).rows.map(mapGroup);
  if (view.action === "finishMove") {
    const recipients = [session.id, view.userIds];
    store.reminders = (await client.query<ReminderDbRow>(
      "SELECT * FROM study_group_reminders WHERE session_id=$1 AND user_id=ANY($2::text[])", recipients)).rows.map(mapReminder);
    store.intents = (await client.query<IntentDbRow>(
      "SELECT * FROM study_group_attendance_intents WHERE session_id=$1 AND user_id=ANY($2::text[]) AND cancelled_at IS NULL",
      recipients)).rows.map(mapIntent);
    store.memberships = (await client.query<MembershipDbRow>(
      "SELECT * FROM study_group_memberships WHERE group_id=$1 AND user_id=ANY($2::text[]) AND left_at IS NULL",
      [session.groupId, view.userIds])).rows.map(mapMembership);
    return store;
  }

  if (view.action === "state") return store;

  const actor = [view.session, view.userId];
  const audience = view.action === "enter"
    ? " OR user_id IN (SELECT user_id FROM study_group_presences WHERE session_id=$3 AND left_at IS NULL)"
    : view.action === "cancel"
      ? " OR user_id IN (SELECT user_id FROM study_group_attendance_intents WHERE session_id=$3 AND cancelled_at IS NULL)"
      : "";
  store.memberships = (await client.query<MembershipDbRow>(
    `SELECT * FROM study_group_memberships WHERE group_id=$1 AND left_at IS NULL AND (user_id=$2${audience})`,
    audience ? [session.groupId, view.userId, view.session] : [session.groupId, view.userId])).rows.map(mapMembership);

    if (view.action === "token") {
      store.presences = (await client.query<PresenceDbRow>(
        "SELECT * FROM study_group_presences WHERE session_id=$1 AND user_id=$2 AND entered_at IS NOT NULL AND left_at IS NULL",
        actor)).rows.map(mapPresence);
      return store;
    }
  if (view.action === "enter" || view.action === "heartbeat" || view.action === "plan" || view.action === "cancel") {
    // An entering caller may need their previous seat. Other closed seats
    // cannot contribute to occupancy or LiveKit displacement.
    const includePrior = view.action === "enter" ? " OR user_id=$2" : "";
    store.presences = (await client.query<PresenceDbRow>(
      `SELECT * FROM study_group_presences WHERE session_id=$1 AND (left_at IS NULL${includePrior})`,
      includePrior ? actor : key)).rows.map(mapPresence);
  }
  if (view.action === "plan" || view.action === "attendance" || view.action === "edit" || view.action === "cancel") {
    const forAudience = view.action === "edit" || view.action === "cancel";
    const filter = forAudience ? "cancelled_at IS NULL" : "user_id=$2";
    store.intents = (await client.query<IntentDbRow>(
      `SELECT * FROM study_group_attendance_intents WHERE session_id=$1 AND ${filter}`,
      forAudience ? key : actor)).rows.map(mapIntent);
  }
  if (view.action === "plan" || view.action === "edit") {
    const filter = view.action === "plan" ? " AND user_id=$2" : "";
    store.reminders = (await client.query<ReminderDbRow>(
      `SELECT * FROM study_group_reminders WHERE session_id=$1${filter}`,
      filter ? actor : key)).rows.map(mapReminder);
  }
  return store;
}

async function loadSchedule(client: PoolClient, view: ScheduleProjection): Promise<StudyGroupStore> {
  const store = emptyStore();
  store.groups = (await client.query<GroupDbRow>(
    "SELECT * FROM study_groups WHERE id=$1 AND status='active'", [view.schedule])).rows.map(mapGroup);
  if (!store.groups.length) return store;
  store.memberships = (await client.query<MembershipDbRow>(
    "SELECT * FROM study_group_memberships WHERE group_id=$1 AND user_id=$2 AND left_at IS NULL",
    [view.schedule, view.userId])).rows.map(mapMembership);
  if (!view.attemptId && !view.duplicate) return store;
  // Explicit attempts include removed/booked history so late replays can
  // distinguish cancellation from absence. Only recent scheduled rows can
  // qualify for the separate content-based attempt.
  store.sessions = (await client.query<SessionDbRow>(
    `SELECT * FROM live_sessions WHERE group_id=$1
       AND (id=$2 OR $2=ANY(schedule_aliases) OR (status='scheduled'
         AND starts_at >= $3::timestamptz AND starts_at < $3::timestamptz + INTERVAL '1 millisecond' AND created_at>$4))`,
    [view.schedule, view.attemptId ?? null, view.duplicate?.startsAt ?? null, view.duplicate?.createdAfter ?? null])).rows.map(mapSession);
  return store;
}

async function loadGroupCancellation(client: PoolClient, groupId: string): Promise<StudyGroupStore> {
  const store = emptyStore();
  const key = [groupId];
  store.groups = (await client.query<GroupDbRow>("SELECT * FROM study_groups WHERE id=$1", key)).rows.map(mapGroup);
  if (store.groups[0]?.status !== "active") return store;

  store.memberships = (await client.query<MembershipDbRow>(
    "SELECT * FROM study_group_memberships WHERE group_id=$1 AND left_at IS NULL", key)).rows.map(mapMembership);
  // Withdrawal still receives all session IDs because older sessions may
  // have outstanding product reminders. Only scheduled and live rooms change.
  store.sessions = (await client.query<SessionDbRow>("SELECT * FROM live_sessions WHERE group_id=$1", key)).rows.map(mapSession);
  const openRooms = store.sessions.filter(row => row.status === "live" || row.status === "scheduled");
  if (openRooms.length) {
    store.presences = (await client.query<PresenceDbRow>(
      "SELECT * FROM study_group_presences WHERE session_id=ANY($1::text[]) AND entered_at IS NOT NULL AND left_at IS NULL",
      [openRooms.map(row => row.id)])).rows.map(mapPresence);
  }
  const liveIds = openRooms.filter(row => row.status === "live").map(row => row.id);
  if (liveIds.length) {
    store.meetings = (await client.query<MeetingDbRow>(
      "SELECT * FROM study_group_meetings WHERE session_id=ANY($1::text[]) AND ended_at IS NULL", [liveIds])).rows.map(mapMeeting);
  }
  return store;
}

async function loadStore(client: PoolClient, scope?: StudyGroupScope, view?: StudyGroupView | StudyGroupChange, writable = false): Promise<StudyGroupStore> {
  if (view && "action" in view) return loadSessionAction(client, view);
  if (view && "schedule" in view) return loadSchedule(client, view);
  if (view && "cancelGroup" in view) return loadGroupCancellation(client, view.cancelGroup);
  const store = emptyStore();
  let where = view ? await viewClauses(client, view) : scopeClauses(scope);
  if (where && writable && view && ("reminderTick" in view || "activity" in view)) {
    // Do not stall a timer on a busy group. Re-read candidates after acquiring
    // the writable groups, and revisit any skipped group on the next tick.
    const { rows } = await client.query<{ id: string }>(
      "SELECT id FROM study_groups WHERE id IN (SELECT group_id FROM live_sessions WHERE id=ANY($1::text[])) " +
      "ORDER BY id FOR NO KEY UPDATE SKIP LOCKED", [where.params[0]]);
    if (!rows.length) return store;
    where = await viewClauses(client, view);
    if (!where) return store;
    const sessions = await client.query<{ id: string }>(
      "SELECT id FROM live_sessions WHERE group_id=ANY($1::text[]) AND id=ANY($2::text[])",
      [rows.map(row => row.id), where.params[0]]);
    if (!sessions.rows.length) return store;
    where.params[0] = sessions.rows.map(row => row.id);
  }
  if (!where) return store;
  const card = view && ("detail" in view || "sessionCard" in view);
  const reminders = view && "remindersFor" in view;
  const due = view && "reminderTick" in view;
  const sweeping = view && "activity" in view;
  const leaving = view && "leave" in view;
  const actor = reminders ? view.remindersFor : leaving ? view.userId : undefined;
  const mine = actor !== undefined ? " AND user_id=$2" : "";
  const audience = actor !== undefined ? [...where.params, actor] : where.params;
  // Memberships are authoritative. A visitor sees the public card and
  // roster, never the room's questions, attendees or individual seats.
  store.groups = (await client.query<GroupDbRow>(`SELECT * FROM study_groups${where.groups}`, where.params)).rows.map(mapGroup);
  const dueAudience = due ? ` AND (user_id = (SELECT host_user_id FROM study_groups WHERE id=m.group_id)
    OR EXISTS (SELECT 1 FROM study_group_attendance_intents i JOIN live_sessions s ON s.id=i.session_id
               WHERE i.session_id=ANY($1::text[]) AND s.group_id=m.group_id AND i.user_id=m.user_id AND i.cancelled_at IS NULL))` : "";
  store.memberships = (await client.query<MembershipDbRow>(
    `SELECT m.* FROM study_group_memberships m${where.memberships}${mine}${view && !leaving ? " AND left_at IS NULL" : ""}${dueAudience}`,
    audience)).rows.map(mapMembership);
  // Keep a former membership distinguishable from a stranger, but avoid
  // projecting room data when the actor cannot make a transition.
  if (leaving && (!store.groups.some(g => g.status === "active") ||
    !store.memberships.some(m => m.role === "member" && !m.leftAt))) return store;
  const visitor = view && "detail" in view && !store.memberships.some(row => row.userId === view.viewer);
  const filter = visitor ? " AND status='live' LIMIT 1" : card ? " AND status <> 'removed'" : "";
  store.sessions = (await client.query<SessionDbRow>(
    `SELECT * FROM live_sessions${where.sessions}${filter}`, where.params)).rows.map(mapSession);
  if (visitor || (view && !store.sessions.length)) return store;
  const child = card ? " WHERE session_id = ANY($1::text[])" : where.children;
  const params = card ? [store.sessions.map(row => row.id)] : where.params;
  if (!sweeping) store.intents = (await client.query<IntentDbRow>(
    `SELECT * FROM study_group_attendance_intents${child}${mine}${due ? " AND cancelled_at IS NULL" : ""}`,
    reminders || leaving ? audience : params)).rows.map(mapIntent);
  if (!reminders && !due) store.presences = (await client.query<PresenceDbRow>(
    `SELECT * FROM study_group_presences${child}`, params)).rows.map(mapPresence);
  if (!card && !reminders && !due) store.meetings = (await client.query<MeetingDbRow>(
    `SELECT * FROM study_group_meetings${child}`, params)).rows.map(mapMeeting);
  if (!card && !leaving && !sweeping) store.reminders = (await client.query<ReminderDbRow>(
    `SELECT * FROM study_group_reminders${child}${mine}`, audience)).rows.map(mapReminder);
  // Queue fairness includes answered questions, but only live tutor rooms
  // display it. Exclude other rooms' question histories from card reads.
  const tutorRooms = card && store.sessions.filter(row => row.aiTutorEnabled && row.status === "live");
  if (leaving) {
    // Claims and withdrawals run outside the group barrier. Lock only this
    // member's queued rows so a winning claim is rechecked, never overwritten.
    store.tutorRequests = (await client.query<TutorDbRow>(
      `SELECT * FROM study_group_tutor_requests${child}${mine} AND status='queued' FOR UPDATE`, audience)).rows.map(mapTutorRequest);
  } else if (!view || (tutorRooms && tutorRooms.length)) {
    store.tutorRequests = (await client.query<TutorDbRow>(
      `SELECT * FROM study_group_tutor_requests${child}`, tutorRooms ? [tutorRooms.map(row => row.id)] : params)).rows.map(mapTutorRequest);
  }
  if (!view) store.outbox = (await client.query<OutboxDbRow>(
    `SELECT * FROM study_group_outbox${child}`, params)).rows.map(mapOutbox);
  return store;
}

function byId<T extends { id: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [row.id, row]));
}

function changed<T extends { id: string }>(before: Map<string, T>, row: T): boolean {
  const previous = before.get(row.id);
  return !previous || JSON.stringify(previous) !== JSON.stringify(row);
}

function assertNoDeletions<T extends { id: string }>(table: string, before: Map<string, T>, after: T[]) {
  const afterIds = new Set(after.map((row) => row.id));
  for (const id of before.keys()) {
    if (!afterIds.has(id)) throw new Error(`Study Group rows cannot be deleted through update() (${table} ${id}).`);
  }
}

function tutorStatusOf(row: TutorRequestRow): TutorRequestStatus {
  if (row.status) return row.status;
  if (row.answeredAt) return "answered";
  return row.inFlight ? "in_flight" : "queued";
}

async function persistDiff(client: PoolClient, before: StudyGroupStore, after: StudyGroupStore) {
  // Order (design §3.2): base tables → presences → live_sessions, whose
  // occupancy column is derived from the presences last so the
  // CHECK (occupancy <= max_participants) backstop sees the final seat count.
  const beforeGroups = byId(before.groups);
  const beforeMemberships = byId(before.memberships);
  const beforeSessions = byId(before.sessions);
  const beforeIntents = byId(before.intents);
  const beforePresences = byId(before.presences);
  const beforeMeetings = byId(before.meetings);
  const beforeReminders = byId(before.reminders);
  const beforeTutorRequests = byId(before.tutorRequests);
  assertNoDeletions("study_groups", beforeGroups, after.groups);
  assertNoDeletions("study_group_memberships", beforeMemberships, after.memberships);
  assertNoDeletions("live_sessions", beforeSessions, after.sessions);
  assertNoDeletions("study_group_attendance_intents", beforeIntents, after.intents);
  assertNoDeletions("study_group_presences", beforePresences, after.presences);
  assertNoDeletions("study_group_meetings", beforeMeetings, after.meetings);
  assertNoDeletions("study_group_reminders", beforeReminders, after.reminders);
  assertNoDeletions("study_group_tutor_requests", beforeTutorRequests, after.tutorRequests);
  if (JSON.stringify(before.outbox) !== JSON.stringify(after.outbox)) {
    throw new Error("The Study Group outbox is written by the delivery operations, not update().");
  }

  for (const row of after.groups) {
    if (!changed(beforeGroups, row)) continue;
    await client.query(
      `INSERT INTO study_groups (id, title, course_id, about, host_user_id, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, course_id = EXCLUDED.course_id, about = EXCLUDED.about,
         host_user_id = EXCLUDED.host_user_id, status = EXCLUDED.status, created_at = EXCLUDED.created_at, updated_at = EXCLUDED.updated_at`,
      [row.id, row.title, row.courseId, row.about, row.hostUserId, row.status, row.createdAt, row.updatedAt]
    );
  }
  for (const row of after.memberships) {
    if (!changed(beforeMemberships, row)) continue;
    await client.query(
      `INSERT INTO study_group_memberships (id, group_id, user_id, role, joined_at, left_at, room_generation)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO UPDATE SET group_id = EXCLUDED.group_id, user_id = EXCLUDED.user_id, role = EXCLUDED.role,
         joined_at = EXCLUDED.joined_at, left_at = EXCLUDED.left_at, room_generation = EXCLUDED.room_generation`,
      [row.id, row.groupId, row.userId, row.role, row.joinedAt, row.leftAt, row.roomGeneration ?? 0]
    );
  }
  for (const row of after.intents) {
    if (!changed(beforeIntents, row)) continue;
    await client.query(
      `INSERT INTO study_group_attendance_intents (id, session_id, user_id, planned_at, cancelled_at, plan_generation)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET session_id = EXCLUDED.session_id, user_id = EXCLUDED.user_id,
         planned_at = EXCLUDED.planned_at, cancelled_at = EXCLUDED.cancelled_at, plan_generation = EXCLUDED.plan_generation`,
      [row.id, row.sessionId, row.userId, row.plannedAt, row.cancelledAt, row.planGeneration ?? 0]
    );
  }
  for (const row of after.meetings) {
    if (!changed(beforeMeetings, row)) continue;
    await client.query(
      `INSERT INTO study_group_meetings (id, session_id, started_at, ended_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET session_id = EXCLUDED.session_id, started_at = EXCLUDED.started_at, ended_at = EXCLUDED.ended_at`,
      [row.id, row.sessionId, row.startedAt, row.endedAt]
    );
  }
  for (const row of after.reminders) {
    if (!changed(beforeReminders, row)) continue;
    await client.query(
      `INSERT INTO study_group_reminders (id, session_id, user_id, sent_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET session_id = EXCLUDED.session_id, user_id = EXCLUDED.user_id, sent_at = EXCLUDED.sent_at`,
      [row.id, row.sessionId, row.userId, row.sentAt]
    );
  }
  for (const row of after.tutorRequests) {
    if (!changed(beforeTutorRequests, row)) continue;
    await client.query(
      `INSERT INTO study_group_tutor_requests
         (id, session_id, user_id, client_event_id, text, received_at, status, lease_owner, lease_expires_at,
          next_attempt_at, attempts, terminal_reason, outbox_message_id, answered_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       ON CONFLICT (id) DO UPDATE SET session_id = EXCLUDED.session_id, user_id = EXCLUDED.user_id,
         client_event_id = EXCLUDED.client_event_id, text = EXCLUDED.text, received_at = EXCLUDED.received_at,
         status = EXCLUDED.status, lease_owner = EXCLUDED.lease_owner, lease_expires_at = EXCLUDED.lease_expires_at,
         next_attempt_at = EXCLUDED.next_attempt_at, attempts = EXCLUDED.attempts, terminal_reason = EXCLUDED.terminal_reason,
         outbox_message_id = EXCLUDED.outbox_message_id, answered_at = EXCLUDED.answered_at`,
      [
        row.id, row.sessionId, row.userId, row.clientEventId, row.text, row.receivedAt, tutorStatusOf(row),
        row.leaseOwner ?? null, row.leaseExpiresAt ?? null, row.nextAttemptAt ?? null, row.attempts ?? 0,
        row.terminalReason ?? null, row.outboxMessageId ?? null, row.answeredAt ?? null
      ]
    );
  }
  const occupancySessions = new Set<string>();
  for (const row of after.presences) {
    if (!changed(beforePresences, row)) continue;
    occupancySessions.add(row.sessionId);
    await client.query(
      `INSERT INTO study_group_presences (id, session_id, user_id, requested_at, entered_at, left_at, phase, livekit_participant_sid, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (id) DO UPDATE SET session_id = EXCLUDED.session_id, user_id = EXCLUDED.user_id,
         requested_at = EXCLUDED.requested_at, entered_at = EXCLUDED.entered_at, left_at = EXCLUDED.left_at,
         phase = EXCLUDED.phase, livekit_participant_sid = EXCLUDED.livekit_participant_sid, last_seen_at = EXCLUDED.last_seen_at`,
      [row.id, row.sessionId, row.userId, row.requestedAt, row.enteredAt, row.leftAt, row.phase, row.liveKitParticipantSid ?? null, row.lastSeenAt ?? null]
    );
  }
  for (const row of after.sessions) {
    if (!changed(beforeSessions, row) && !occupancySessions.has(row.id)) continue;
    await client.query(
      `INSERT INTO live_sessions
         (id, group_id, title, related_lesson_id, starts_at, duration_seconds, max_participants, focus, ai_tutor_enabled,
          livekit_project_id, status, occupancy, started_at, completed_at, created_at, updated_at, schedule_aliases, pending_reschedule)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11,
         (SELECT count(*) FROM study_group_presences WHERE session_id = $1 AND entered_at IS NOT NULL AND left_at IS NULL),
         $12, $13, $14, $15, $16, $17)
       ON CONFLICT (id) DO UPDATE SET group_id = EXCLUDED.group_id, title = EXCLUDED.title,
         related_lesson_id = EXCLUDED.related_lesson_id, starts_at = EXCLUDED.starts_at, duration_seconds = EXCLUDED.duration_seconds,
         max_participants = EXCLUDED.max_participants, focus = EXCLUDED.focus, ai_tutor_enabled = EXCLUDED.ai_tutor_enabled,
         livekit_project_id = EXCLUDED.livekit_project_id, status = EXCLUDED.status, occupancy = EXCLUDED.occupancy,
         started_at = EXCLUDED.started_at, completed_at = EXCLUDED.completed_at, created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at, schedule_aliases = EXCLUDED.schedule_aliases,
         pending_reschedule = EXCLUDED.pending_reschedule`,
      [
        row.id, row.groupId, row.title, row.relatedLessonId, row.startsAt, row.durationSeconds, row.maxParticipants,
        row.focus, row.aiTutorEnabled, row.liveKitProjectId, row.status, row.startedAt, row.completedAt, row.createdAt, row.updatedAt,
        row.scheduleAliases ?? [], row.pendingReschedule ?? null
      ]
    );
  }
  // A presence changed for a session this snapshot did not load (a scoped
  // update reaching outside its scope, persistence review 2026-11-03): that
  // session's derived occupancy — the input of the capacity CHECK backstop —
  // must follow its seats too, or the backstop is bypassed for one write.
  const loaded = new Set(after.sessions.map((row) => row.id));
  for (const sessionId of occupancySessions) {
    if (loaded.has(sessionId)) continue;
    await client.query(
      `UPDATE live_sessions SET occupancy = (SELECT count(*) FROM study_group_presences WHERE session_id = $1 AND entered_at IS NOT NULL AND left_at IS NULL)
       WHERE id = $1`,
      [sessionId]
    );
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as PromiseLike<unknown>).then === "function";
}

export function createPostgresStudyGroupRepository(): StudyGroupRepository {
  async function read(scope?: StudyGroupScope, view?: StudyGroupView): Promise<StudyGroupStore> {
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const store = await loadStore(client, scope, view);
      await client.query("COMMIT");
      return store;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is unusable; the original error is the real one.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function lockedWrite<T>(write: (client: PoolClient) => Promise<T>, target?: WriteTarget): Promise<T> {
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      if (!target) {
        await client.query(STUDY_GROUP_WRITE_LOCK);
      } else {
        await client.query("SELECT pg_advisory_xact_lock_shared(719302, 1)");
        if (target !== "tick") {
          if ("create" in target) {
            const key = ["create", target.create.hostUserId, target.create.courseId];
            await client.query("SELECT pg_advisory_xact_lock(719307, hashtext($1))", [JSON.stringify(key)]);
          } else if ("group" in target) {
            await client.query("SELECT id FROM study_groups WHERE id=$1 FOR NO KEY UPDATE", [target.group]);
          } else {
            await client.query(
              "SELECT g.id FROM live_sessions s JOIN study_groups g ON g.id=s.group_id WHERE s.id=$1 FOR NO KEY UPDATE OF g",
              [target.session]);
          }
        }
      }
      const result = await write(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is unusable; the original error is the real one.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function applyUpdate<T>(client: PoolClient, mutate: (store: StudyGroupStore) => T | Promise<T>,
    scope?: StudyGroupScope, view?: StudyGroupChange) {
    const snapshot = await loadStore(client, scope, view, true);
    const before = structuredClone(snapshot);
    const result = mutate(snapshot);
    if (isThenable(result)) {
      throw new Error("Study Group update() requires a synchronous mutate (design §3.2); the mutate promise pended before the diff stage.");
    }
    await persistDiff(client, before, snapshot);
    return result;
  }

  function update<T>(mutate: (store: StudyGroupStore) => T | Promise<T>, scope?: StudyGroupScope, view?: StudyGroupChange) {
    const target: WriteTarget | undefined = view
      ? "schedule" in view ? { group: view.schedule }
        : "session" in view ? { session: view.session }
        : "leave" in view ? { group: view.leave }
        : "cancelGroup" in view ? { group: view.cancelGroup } : "tick"
      : scope && "group" in scope ? { group: scope.group }
      : scope && "session" in scope ? { session: scope.session } : undefined;
    return lockedWrite(client => applyUpdate(client, mutate, scope, view), target);
  }

  function updateWithWithdrawal<T extends MemberWithdrawal | null>(change: MemberChange, mutate: (store: StudyGroupStore) => T) {
    return withMemberWithdrawal(change.userId, async client => {
      await client.query(STUDY_GROUP_WRITE_LOCK);
      return "leave" in change
        ? applyUpdate<T>(client, mutate, undefined, change)
        : applyUpdate<T>(client, mutate, undefined, { action: "attendance", ...change });
    });
  }

  // Count memberships independently of sessions. A scheduled session, even
  // when starting soon, is not live. The group card never needs room history.
  const cardFields = `g.id, g.title, g.course_id, g.about, g.host_user_id, g.status, g.created_at, g.updated_at,
    mine.role, (SELECT count(*) FROM study_group_memberships m
                WHERE m.group_id = g.id AND m.left_at IS NULL) AS member_count,
    EXISTS (SELECT 1 FROM live_sessions s WHERE s.group_id = g.id AND s.status = 'live') AS live`;
  type CardRow = GroupDbRow & { role: GroupCard["role"]; member_count: string; live: boolean };

  const activeCards = `SELECT ${cardFields} FROM study_groups g
    LEFT JOIN study_group_memberships mine ON mine.group_id = g.id AND mine.user_id = $1 AND mine.left_at IS NULL
    WHERE g.status = 'active'`;

  function mapCard(row: CardRow): GroupCard {
    return { group: mapGroup(row), role: row.role, memberCount: Number(row.member_count), live: row.live };
  }

  async function readGroupCard(groupId: string, userId: string, client?: PoolClient): Promise<GroupCard | null> {
    const sql = `${activeCards} AND g.id = $2`;
    const args = [userId, groupId];
    const { rows: [row] } = client ? await client.query<CardRow>(sql, args) : await query<CardRow>(sql, args);
    return row ? mapCard(row) : null;
  }

  function createHostGroup(group: StudyGroupRow) {
    return lockedWrite(async client => {
      // A separate statement after the host/course lock sees the previous
      // creator's commit even if this transaction began while it was pending.
      const result = await client.query(
        `WITH created AS (
           INSERT INTO study_groups (id, title, course_id, about, host_user_id, status, created_at, updated_at)
           SELECT $1, $2, $3, $4, $5, 'active', $6, $6
           WHERE NOT EXISTS (
             SELECT 1 FROM study_groups WHERE host_user_id = $5 AND course_id = $3 AND status = 'active'
           ) RETURNING id, host_user_id, created_at
         )
         INSERT INTO study_group_memberships (id, group_id, user_id, role, joined_at, left_at)
         SELECT $7, id, host_user_id, 'host', created_at, NULL FROM created`,
        [group.id, group.title, group.courseId, group.about, group.hostUserId, group.createdAt, randomUUID()]
      );
      return result.rowCount === 1;
    }, { create: group });
  }

  function editHostGroup(groupId: string, userId: string, edit: (card: GroupCard | null) => GroupCard) {
    return lockedWrite(async client => {
      const card = edit(await readGroupCard(groupId, userId, client));
      await client.query("UPDATE study_groups SET title=$2, about=$3, updated_at=$4 WHERE id=$1",
        [groupId, card.group.title, card.group.about, card.group.updatedAt]);
      return card;
    }, { group: groupId });
  }

  async function readLearnerSchedule(userId: string) {
    type Entry = {
      id: string; status: StudyGroupRow["status"]; role: MembershipRow["role"];
      starts_at: Date | null; session_status: LiveSessionRow["status"] | null;
    };
    // Preserve cancelled groups and removed sessions for the helpdesk. A
    // membership still belongs in the result if no session was scheduled.
    const { rows } = await query<Entry>(
      `SELECT g.id, g.status, m.role, s.starts_at, s.status AS session_status
       FROM study_group_memberships m JOIN study_groups g ON g.id = m.group_id
       LEFT JOIN live_sessions s ON s.group_id = m.group_id
       WHERE m.user_id = $1 AND m.left_at IS NULL`, [userId]
    );
    const result: LearnerSchedule = { groups: [], memberships: [], sessions: [] };
    const seen = new Set<string>();
    for (const row of rows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        result.memberships.push({ userId, groupId: row.id, role: row.role, leftAt: null });
        result.groups.push({ id: row.id, status: row.status });
      }
      if (row.starts_at && row.session_status) result.sessions.push({ groupId: row.id, startsAt: iso(row.starts_at), status: row.session_status });
    }
    return result;
  }

  function joinMember(groupId: string, userId: string, courseId: string, joinedAt: string) {
    return lockedWrite(async client => {
      // Access was checked outside the lock. A cancelled or replaced course
      // must not inherit the grant. A concurrent join keeps its role and date.
      await client.query(
        `INSERT INTO study_group_memberships (id, group_id, user_id, role, joined_at, left_at)
         SELECT $5, g.id, $2, 'member', $4, NULL FROM study_groups g
         WHERE g.id = $1 AND g.course_id = $3 AND g.status = 'active'
         ON CONFLICT (group_id, user_id) DO UPDATE
           SET joined_at = EXCLUDED.joined_at, role = 'member', left_at = NULL
           WHERE study_group_memberships.left_at IS NOT NULL`,
        [groupId, userId, courseId, joinedAt, randomUUID()]
      );
      const card = await readGroupCard(groupId, userId, client);
      return card?.group.courseId === courseId ? card : null;
    }, { group: groupId });
  }

  async function appendSeatTokenLog({ sessionId, userId, enteredAt, heldSince, line }: SeatTokenLog) {
    return lockedWrite(async client => {
      // Record issuance only while the same admission is still authorized.
      // Store snapshots represent PostgreSQL timestamps to millisecond precision.
      const result = await client.query(
        `INSERT INTO study_group_token_log (line)
         SELECT $1 WHERE EXISTS (
           SELECT 1 FROM study_group_presences p
           JOIN live_sessions s ON s.id=p.session_id AND s.status='live'
           JOIN study_groups g ON g.id=s.group_id AND g.status='active'
           JOIN study_group_memberships m ON m.group_id=g.id AND m.user_id=p.user_id AND m.left_at IS NULL
           WHERE p.session_id=$2 AND p.user_id=$3 AND p.left_at IS NULL
             AND p.entered_at >= $4::timestamptz AND p.entered_at < $4::timestamptz + INTERVAL '1 millisecond'
             AND COALESCE(p.last_seen_at,p.entered_at) > $5::timestamptz)`,
        [line, sessionId, userId, enteredAt, heldSince]);
      return result.rowCount === 1;
    }, { session: sessionId });
  }

  async function appendTokenLog(line: string) {
    await query("INSERT INTO study_group_token_log (line) VALUES ($1)", [line]);
  }

  async function attemptTutorClaim(input: { sessionId: string; leaseOwner: string; leaseSeconds: number }) {
    try {
      // The single-statement conditional claim (design §3.2): lease expiry
      // reclaim, the NOT EXISTS one-in-flight-per-session refinement, receipt
      // order (received_at, seq) and a plain FOR UPDATE. Deliberately NOT
      // SKIP LOCKED: with SKIP LOCKED a claimer skipped an earlier row locked
      // by a competing in-flight claim and fell through to a LATER row, which
      // then lost the partial-index race and left the earlier question queued
      // behind — receipt order must not invert. A plain FOR UPDATE serializes
      // same-session claim attempts on the earliest candidate; the lock-wait
      // predicate recheck then skips it once the winner commits.
      // "Earliest" is the fair answer order (tutor infra 2026-10-20, domain.ts
      // tutorFairTurn): by the asker's turn — how many of their own questions
      // in this session (waiting or answered) came in before this one — then
      // receipt order.
      const result = await getPool().query<TutorDbRow>(
        `UPDATE study_group_tutor_requests SET
           status = 'in_flight', lease_owner = $1,
           lease_expires_at = NOW() + ($2::int * INTERVAL '1 second'),
           attempts = attempts + 1, next_attempt_at = NULL
         WHERE id = (
           SELECT candidate.id FROM study_group_tutor_requests candidate
           WHERE candidate.session_id = $3
             AND (candidate.next_attempt_at IS NULL OR candidate.next_attempt_at <= NOW())
             AND (
               candidate.status = 'queued'
               OR (candidate.status = 'in_flight' AND candidate.lease_expires_at <= NOW())
             )
             AND NOT EXISTS (
               SELECT 1 FROM study_group_tutor_requests other
               WHERE other.session_id = $3 AND other.status = 'in_flight'
                 AND other.lease_expires_at > NOW())
           ORDER BY (
               SELECT count(*) FROM study_group_tutor_requests mine
               WHERE mine.session_id = candidate.session_id AND mine.user_id = candidate.user_id
                 AND mine.id <> candidate.id
                 AND mine.status IN ('queued', 'in_flight', 'answered')
                 AND (mine.received_at, mine.seq) < (candidate.received_at, candidate.seq)),
             candidate.received_at, candidate.seq
           LIMIT 1 FOR UPDATE OF candidate)
         RETURNING *`,
        [input.leaseOwner, input.leaseSeconds, input.sessionId]
      );
      return result.rows[0] ? mapTutorRequest(result.rows[0]) : null;
    } catch (error) {
      // The claimer fell through to a later row while the winner of the
      // earliest row committed: the partial unique index rejects the second
      // in-flight row. That is the single-flight guarantee, not an error path
      // (design §3.2).
      if ((error as { code?: string }).code === "23505") return null;
      throw error;
    }
  }

  async function claimNextTutorRequest(input: { sessionId: string; leaseOwner: string; leaseSeconds: number; maxAttempts: number }): Promise<TutorRequestRow | null> {
    await ensureSchema();
    const claimed = await attemptTutorClaim(input);
    if (!claimed) return null;
    if ((claimed.attempts ?? 0) > input.maxAttempts) {
      // The candidate was an expired lease whose attempts had already reached
      // maxAttempts: dead-letter it and re-run the bounded claim once more so
      // a poisoned item cannot stall later questions (design §3.2).
      // One statement: the dead letter and, while the session is live, its
      // "unavailable" room message (QA M21), so the asker is not left waiting.
      await query(
        `WITH dead AS (
           UPDATE study_group_tutor_requests
           SET status = 'dead_letter', terminal_reason = 'attempts_exhausted',
             lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL
           WHERE id = $1 AND lease_owner = $2 AND status = 'in_flight'
           RETURNING id, session_id)
         INSERT INTO study_group_outbox (id, kind, dedupe_key, session_id, payload, status, created_at)
         SELECT $3, 'room_message', dead.id, dead.session_id,
           jsonb_build_object('room', dead.session_id, 'projectId', COALESCE(s.livekit_project_id, ''), 'text', '', 'messageId', dead.id, 'mode', 'unavailable'),
           'queued', NOW()
         FROM dead JOIN live_sessions s ON s.id = dead.session_id
         WHERE s.status = 'live'
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [claimed.id, input.leaseOwner, randomUUID()]
      );
      return attemptTutorClaim(input);
    }
    return claimed;
  }

  async function withdrawTutorRequest(input: { id: string; userId: string }): Promise<"withdrawn" | "answering" | "settled" | "not_found"> {
    await ensureSchema();
    // One conditional statement: only a queued row of the asker's settles, so
    // a claim racing the withdrawal either wins (the row is answered) or loses
    // (the row is withdrawn), never both.
    const withdrawn = await query<{ id: string }>(
      `UPDATE study_group_tutor_requests
       SET status = 'dead_letter', terminal_reason = 'withdrawn', next_attempt_at = NULL
       WHERE id = $1 AND user_id = $2 AND status = 'queued'
       RETURNING id`,
      [input.id, input.userId]
    );
    if (withdrawn.rows.length > 0) return "withdrawn";
    const current = await query<{ status: string }>("SELECT status FROM study_group_tutor_requests WHERE id = $1 AND user_id = $2", [input.id, input.userId]);
    const status = current.rows[0]?.status;
    if (!status) return "not_found";
    return status === "in_flight" ? "answering" : "settled";
  }

  async function settleTutorRequest(input: {
    id: string; leaseOwner: string;
    outcome: { status: "answered" | "dead_letter"; terminalReason: string };
    outbox?: TutorOutboxPayload;
  }) {
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      const settled = await client.query<{ session_id: string }>(
        `UPDATE study_group_tutor_requests SET
           status = $3, terminal_reason = $4,
           answered_at = CASE WHEN $3 = 'answered' THEN NOW() ELSE answered_at END,
           outbox_message_id = $5,
           lease_owner = NULL, lease_expires_at = NULL, next_attempt_at = NULL
         WHERE id = $1 AND lease_owner = $2 AND status = 'in_flight'
         RETURNING session_id`,
        [input.id, input.leaseOwner, input.outcome.status, input.outcome.terminalReason, input.outbox?.messageId ?? null]
      );
      if ((settled.rowCount ?? 0) === 0) {
        // The lease was reclaimed while the answer was being produced; the
        // outcome is discarded and the new owner re-runs the item.
        await client.query("COMMIT");
        return;
      }
      if (input.outbox) {
        await client.query(
          `INSERT INTO study_group_outbox (id, kind, dedupe_key, session_id, payload, status, created_at)
           VALUES ($1, 'room_message', $2, $3, $4::jsonb, 'queued', NOW())
           ON CONFLICT (dedupe_key) DO NOTHING`,
          [randomUUID(), input.id, settled.rows[0].session_id, JSON.stringify(input.outbox)]
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is unusable; the original error is the real one.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  async function claimNextOutboxMessage(input: { sessionId: string; leaseOwner: string; leaseSeconds: number }): Promise<OutboxRow | null> {
    await ensureSchema();
    const result = await getPool().query<OutboxDbRow>(
      `UPDATE study_group_outbox SET
         status = 'sending', lease_owner = $1,
         lease_expires_at = NOW() + ($2::int * INTERVAL '1 second'),
         attempts = attempts + 1, next_attempt_at = NULL
       WHERE id = (
         SELECT id FROM study_group_outbox
         WHERE session_id = $3
           AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
           AND (status IN ('queued', 'failed') OR (status = 'sending' AND lease_expires_at <= NOW()))
         ORDER BY created_at, id
         LIMIT 1 FOR UPDATE SKIP LOCKED)
       RETURNING *`,
      [input.leaseOwner, input.leaseSeconds, input.sessionId]
    );
    return result.rows[0] ? mapOutbox(result.rows[0]) : null;
  }

  async function markOutboxDelivered(input: { id: string; leaseOwner: string }) {
    await query(
      `UPDATE study_group_outbox SET status = 'delivered', delivered_at = NOW(), lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 AND lease_owner = $2 AND status = 'sending'`,
      [input.id, input.leaseOwner]
    );
  }

  async function markOutboxFailed(input: { id: string; leaseOwner: string; failureClass: string; maxAttempts: number; retryDelaySeconds: number }) {
    // A row that goes dead queues its one "unavailable" notice in the same
    // statement (QA M21); a dead notice queues nothing further.
    await query(
      `WITH failed AS (
         UPDATE study_group_outbox SET
           status = CASE WHEN attempts >= $5 THEN 'dead' ELSE 'failed' END,
           failure_class = $3,
           next_attempt_at = CASE WHEN attempts >= $5 THEN NULL ELSE NOW() + ($4::int * INTERVAL '1 second') END,
           lease_owner = NULL, lease_expires_at = NULL
         WHERE id = $1 AND lease_owner = $2 AND status = 'sending'
         RETURNING dedupe_key, session_id, payload, status)
       INSERT INTO study_group_outbox (id, kind, dedupe_key, session_id, payload, status, created_at)
       SELECT $6, 'room_message', failed.dedupe_key || ':unavailable', failed.session_id,
         failed.payload || jsonb_build_object('text', '', 'mode', 'unavailable'), 'queued', NOW()
       FROM failed
       WHERE failed.status = 'dead' AND COALESCE(failed.payload->>'mode', '') <> 'unavailable'
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [input.id, input.leaseOwner, input.failureClass, input.retryDelaySeconds, input.maxAttempts, randomUUID()]
    );
  }

  async function insertWebhookReceipt(input: { receiptId: string; eventType: string; sessionId: string | null; payload: unknown }): Promise<boolean> {
    // Mirror of the stripe_events rule: a duplicate receipt id returns false
    // and never writes a second row (design §1.4).
    const result = await query(
      `INSERT INTO study_group_webhook_receipts (receipt_id, event_type, session_id, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (receipt_id) DO NOTHING`,
      [input.receiptId, input.eventType, input.sessionId, JSON.stringify(input.payload ?? null)]
    );
    return (result.rowCount ?? 0) > 0;
  }

  async function getWebhookReceipt(receiptId: string): Promise<WebhookReceiptRow | null> {
    const result = await query<WebhookReceiptDbRow>(
      "SELECT receipt_id, status, failure_class FROM study_group_webhook_receipts WHERE receipt_id = $1",
      [receiptId]
    );
    return result.rows[0] ? mapWebhookReceipt(result.rows[0]) : null;
  }

  // PostgreSQL serializes concurrent updates of this seat. A delayed heartbeat
  // cannot move its lease backwards. Aggregate writers still wait at the barrier.
  async function renewSeat(input: { sessionId: string; userId: string; at: string; heldSince: string; startsBy: string }) {
    return lockedWrite(async client => {
      const result = await client.query(
        `UPDATE study_group_presences p SET last_seen_at = GREATEST(p.last_seen_at, p.entered_at, $3::timestamptz)
          WHERE p.session_id = $1 AND p.user_id = $2 AND p.entered_at IS NOT NULL AND p.left_at IS NULL
            AND COALESCE(p.last_seen_at, p.entered_at) > $4
            AND EXISTS (SELECT 1 FROM live_sessions s WHERE s.id = p.session_id AND (s.status = 'live'
              OR (s.status = 'scheduled' AND s.starts_at <= $5 AND s.starts_at + s.duration_seconds * INTERVAL '1 second' > $3)))
          RETURNING p.id`,
        [input.sessionId, input.userId, input.at, input.heldSince, input.startsBy]
      );
      return (result.rowCount ?? 0) > 0;
    }, { session: input.sessionId });
  }

  async function markWebhookProcessed(input: { receiptId: string; result: "processed" | "ignored" | "failed"; failureClass?: string }) {
    await query(
      `UPDATE study_group_webhook_receipts
          SET status = $2, failure_class = $3, processed_at = NOW()
        WHERE receipt_id = $1
          AND (status = 'received' OR (status = 'failed' AND failure_class = 'abandoned'))`,
      [input.receiptId, input.result, input.failureClass ?? null]
    );
  }

  async function abandonStaleWebhookReceipts(input: { olderThanSeconds: number; limit: number }): Promise<number> {
    // Sweep A (design §4): one bounded statement. Receipts stuck in `received`
    // past the grace window become failed/abandoned so a crashed delivery is
    // visible to slice-3 dead-letter metrics instead of leaking silently; a
    // provider retry still resumes them (design §3), so no event is lost.
    const result = await query(
      `UPDATE study_group_webhook_receipts
       SET status = 'failed', failure_class = 'abandoned', processed_at = NOW()
       WHERE status = 'received' AND receipt_id IN (
         SELECT receipt_id FROM study_group_webhook_receipts
         WHERE status = 'received' AND received_at < NOW() - ($1::int * INTERVAL '1 second')
         ORDER BY received_at, receipt_id
         LIMIT $2
       )`,
      [input.olderThanSeconds, input.limit]
    );
    return result.rowCount ?? 0;
  }

  async function listLiveSessionsWithOpenPresences(limit: number): Promise<ReadonlyArray<{ id: string; liveKitProjectId: string | null }>> {
    // Sweep B (design §4): at most `limit` sessions in status `live` with an
    // open presence, oldest-observed first (started_at, then id) so a bounded
    // tick walks the backlog in a stable order.
    const result = await query<LiveSessionRefDbRow>(
      `SELECT ls.id, ls.livekit_project_id FROM live_sessions ls
       WHERE ls.status = 'live' AND ls.livekit_project_id IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM study_group_presences sp
           WHERE sp.session_id = ls.id AND sp.left_at IS NULL)
       ORDER BY ls.started_at ASC NULLS LAST, ls.id ASC
       LIMIT $1`,
      [limit]
    );
    return result.rows.map(mapLiveSessionRef);
  }

  async function listSessionsWithPendingTutorWork(input: { limit: number }): Promise<string[]> {
    await ensureSchema();
    const result = await getPool().query<{ session_id: string }>(
      `SELECT DISTINCT session_id FROM (
         SELECT session_id FROM study_group_tutor_requests
         WHERE (status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))
            OR (status = 'in_flight' AND (lease_expires_at IS NULL OR lease_expires_at <= NOW()))
         UNION
         SELECT session_id FROM study_group_outbox
         WHERE (status IN ('queued', 'failed') AND (next_attempt_at IS NULL OR next_attempt_at <= NOW()))
            OR (status = 'sending' AND (lease_expires_at IS NULL OR lease_expires_at <= NOW()))
       ) AS pending
       ORDER BY session_id
       LIMIT $1`,
      [input.limit]
    );
    return result.rows.map((row) => row.session_id);
  }

  async function studyGroupOperationalMetrics(): Promise<StudyGroupOperationalMetrics> {
    // Redacted operational counts (slice-3 design §5.2): one bounded aggregate
    // statement of scalar subselects over durable state. Counts and whole
    // seconds only — no identities, ids, or payloads leave this query; the
    // oldest queued age coalesces to 0 when nothing is queued.
    await ensureSchema();
    const result = await query<OperationalMetricsDbRow>(
      `SELECT
         (SELECT count(*) FROM study_group_tutor_requests WHERE status = 'queued') AS tutor_queued,
         (SELECT count(*) FROM study_group_tutor_requests WHERE status = 'in_flight') AS tutor_in_flight,
         (SELECT count(*) FROM study_group_tutor_requests WHERE status = 'dead_letter') AS tutor_dead_letter,
         (SELECT COALESCE(FLOOR(EXTRACT(EPOCH FROM (NOW() - MIN(received_at)))), 0)
            FROM study_group_tutor_requests WHERE status = 'queued') AS tutor_oldest_queued_age_seconds,
         (SELECT count(*) FROM study_group_webhook_receipts WHERE status = 'failed' AND failure_class = 'abandoned') AS webhook_abandoned,
         (SELECT count(*) FROM study_group_webhook_receipts WHERE status = 'failed') AS webhook_failed`
    );
    const row = result.rows[0];
    return {
      tutorQueued: Number(row.tutor_queued),
      tutorInFlight: Number(row.tutor_in_flight),
      tutorDeadLetter: Number(row.tutor_dead_letter),
      tutorOldestQueuedAgeSeconds: Number(row.tutor_oldest_queued_age_seconds),
      webhookAbandoned: Number(row.webhook_abandoned),
      webhookFailed: Number(row.webhook_failed)
    };
  }

  // The one deletion path (review 2026-11-03 H2): settled operational rows
  // older than the cutoff, oldest first, at most `limit` rows per table per
  // call, under the write lock so no update() diff spans a vanished row. Product
  // history (groups, memberships, sessions, intents, presences, meetings,
  // reminders) is never pruned. An outbox row goes before the tutor request
  // whose answer it carried, so a settled request never loses its row first.
  async function pruneHistory(input: { olderThanDays: number; limit: number }): Promise<StudyGroupPruneResult> {
    await ensureSchema();
    const client = await getPool().connect();
    try {
      await client.query("BEGIN");
      await client.query(STUDY_GROUP_WRITE_LOCK);
      const params = [input.olderThanDays, input.limit];
      const outbox = await client.query(
        `DELETE FROM study_group_outbox WHERE id IN (
           SELECT id FROM study_group_outbox
           WHERE status IN ('delivered', 'dead') AND created_at < NOW() - ($1::int * INTERVAL '1 day')
           ORDER BY created_at, id LIMIT $2)`,
        params
      );
      const tutorRequests = await client.query(
        `DELETE FROM study_group_tutor_requests WHERE id IN (
           SELECT id FROM study_group_tutor_requests
           WHERE status IN ('answered', 'dead_letter') AND received_at < NOW() - ($1::int * INTERVAL '1 day')
             AND NOT EXISTS (SELECT 1 FROM study_group_outbox o WHERE o.dedupe_key = study_group_tutor_requests.id OR o.dedupe_key = study_group_tutor_requests.id || ':unavailable')
           ORDER BY received_at, seq LIMIT $2)`,
        params
      );
      const webhookReceipts = await client.query(
        `DELETE FROM study_group_webhook_receipts WHERE receipt_id IN (
           SELECT receipt_id FROM study_group_webhook_receipts
           WHERE status <> 'received' AND received_at < NOW() - ($1::int * INTERVAL '1 day')
           ORDER BY received_at, receipt_id LIMIT $2)`,
        params
      );
      await client.query("COMMIT");
      return { outbox: outbox.rowCount ?? 0, tutorRequests: tutorRequests.rowCount ?? 0, webhookReceipts: webhookReceipts.rowCount ?? 0 };
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is unusable; the original error is the real one.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  return {
    read,
    readView: view => read(undefined, view),
    updateView: (view, mutate) => update(mutate, undefined, view),
    updateWithWithdrawal: persistenceEnabled() ? updateWithWithdrawal : undefined,
    readGroupCard,
    createHostGroup,
    editHostGroup,
    readLearnerSchedule,
    joinMember,
    async readDiscover(actorUserId, courseId) {
      // An unrepresentable filter cannot match a stored text key. An empty filter still means all courses.
      if (courseId && (courseId.includes("\0") || !courseId.isWellFormed())) return [];
      const result = await query<CardRow>(
        `${activeCards} AND mine.user_id IS NULL AND ($2::text IS NULL OR g.course_id = $2)`,
        [actorUserId, courseId || null]
      );
      return result.rows.map(mapCard);
    },
    async readMine(actorUserId) {
      const result = await query<CardRow & Pick<MembershipDbRow, "role" | "joined_at">>(
        `SELECT ${cardFields}, mine.joined_at
         FROM study_group_memberships mine
         JOIN study_groups g ON g.id = mine.group_id
         WHERE mine.user_id = $1 AND mine.left_at IS NULL AND g.status = 'active'`,
        [actorUserId], "lg_groups_mine_v1"
      );
      return result.rows.map(row => ({ ...mapCard(row), role: row.role, joinedAt: iso(row.joined_at) }));
    },
    appendTokenLog,
    appendSeatTokenLog,
    async listPendingReschedules({ now, limit }) {
      const result = await query<{ id: string }>(
        `SELECT id FROM live_sessions
         WHERE pending_reschedule IS NOT NULL AND pending_reschedule->>'availableAt' <= $1
         ORDER BY pending_reschedule->>'availableAt', id LIMIT $2`,
        [now, limit]
      );
      return result.rows.map((row) => row.id);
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
    insertWebhookReceipt,
    getWebhookReceipt,
    markWebhookProcessed,
    abandonStaleWebhookReceipts,
    listLiveSessionsWithOpenPresences,
    listSessionsWithPendingTutorWork,
    studyGroupOperationalMetrics
  };
}
