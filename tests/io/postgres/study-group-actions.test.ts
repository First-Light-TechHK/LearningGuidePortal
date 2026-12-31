import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "pg";
import { createStudyGroupService, type StudyGroupNotifyInput } from "@/modules/group-study/service";
import { TEST_NOW, closePool, requireDatabaseUrl, resetSchema, seedGroupAndSession, studyGroupRepository, truncateStudyGroupTables } from "./harness";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const repository = studyGroupRepository();
const app = (
  now: () => Date,
  notices: StudyGroupNotifyInput[] = [],
  adapter = repository
) => createStudyGroupService({
  repository: adapter, now, hasCourseAccess: async () => true, courseSummary: async () => null,
  accessibleCourses: async () => [], userProfile: async () => null,
  notify: async notice => { notices.push(notice); }, listReminders: async () => [],
  sendMail: async () => undefined, liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
});

async function seed(sessionId: string) {
  await seedGroupAndSession(repository, { sessionId, maxParticipants: 2, status: "scheduled" });
  await repository.update(store => {
    store.memberships.push({
      id: "member-" + sessionId, groupId: "g-" + sessionId, userId: "learner", role: "member",
      joinedAt: TEST_NOW, leftAt: null, roomGeneration: 3,
    });
  }, { session: sessionId });
}

async function independent<T>(fn: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: requireDatabaseUrl() });
  await client.connect();
  try { return await fn(client); } finally { await client.end(); }
}

async function withoutRoomArchives(run: () => Promise<void>, tables = "study_group_meetings, study_group_tutor_requests, study_group_outbox") {
  await independent(async client => {
    await client.query("BEGIN");
    await client.query(`LOCK TABLE ${tables} IN ACCESS EXCLUSIVE MODE`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const operation = run();
    try {
      await Promise.race([operation, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("action waited on unrelated room archives")), 1500);
      })]);
    } finally {
      clearTimeout(timer);
      await client.query("ROLLBACK");
      await operation.catch(() => undefined);
    }
  });
}

test("reservation, cancellation and last waiting seat do not depend on room archives", async () => {
  const sessionId = "scoped-actions";
  await seed(sessionId);
  await seed("unrelated");
  const now = () => new Date(TEST_NOW);
  const notices: StudyGroupNotifyInput[] = [];
  const service = app(now, notices);
  const otherInstance = app(now);
  const learner = { sessionId, actorUserId: "learner" };
  await withoutRoomArchives(async () => {
    await assert.rejects(service.planToAttend({ sessionId, actorUserId: "visitor" }), { code: "forbidden" });
    await service.planToAttend(learner);
    await service.cancelAttendance(learner);
    await service.cancelAttendance(learner);
    await service.planToAttend(learner);
    assert.deepEqual(await otherInstance.enterSession({ ...learner, requestedAt: TEST_NOW }), { occupancy: 1 });
    assert.deepEqual(await service.heartbeat(learner), { seated: true });
  });
  assert.deepEqual(notices.map(notice => notice.catalogue?.eventKey), [
    "live-session-booked:scoped-actions:learner:plan:3",
    "live-session-booked:scoped-actions:learner:plan:4",
  ]);
  await independent(async client => {
    const intents = await client.query("SELECT session_id, user_id, plan_generation, cancelled_at FROM study_group_attendance_intents");
    assert.deepEqual(intents.rows, [{ session_id: sessionId, user_id: "learner", plan_generation: 4, cancelled_at: null }]);
    const sessions = await client.query("SELECT id, occupancy, status FROM live_sessions ORDER BY id");
    assert.deepEqual(sessions.rows, [
      { id: sessionId, occupancy: 1, status: "scheduled" },
      { id: "unrelated", occupancy: 0, status: "scheduled" },
    ]);
  });
});

test("reschedule edit and worker recover the pending generation without room archives", async () => {
  const sessionId = "scoped-move";
  await seed(sessionId);
  const now = () => new Date(TEST_NOW);
  const service = app(now);
  const delivered: StudyGroupNotifyInput[] = [];
  const worker = app(now, delivered, studyGroupRepository());
  await service.planToAttend({ sessionId, actorUserId: "learner" });
  const startsAt = new Date(now().getTime() + 5 * 60_000).toISOString();
  await withoutRoomArchives(async () => {
    const result = await service.editSession({ sessionId, groupId: "g-" + sessionId, actorUserId: "host", startsAt });
    assert.equal(result.startsAt, startsAt);
    await worker.dispatchReschedules([sessionId]);
    await worker.dispatchReschedules([sessionId]);
  });
  assert.deepEqual(delivered.map(notice => [notice.catalogue?.templateId, notice.userId, notice.catalogue?.plan?.generation]).sort(), [
    ["LIVE_SESSION_REMINDER", "host", undefined],
    ["LIVE_SESSION_REMINDER", "learner", 3],
    ["LIVE_SESSION_RESCHEDULED", "learner", 3],
  ]);
  await independent(async client => {
    const { rows } = await client.query("SELECT starts_at, pending_reschedule FROM live_sessions WHERE id=$1", [sessionId]);
    assert.deepEqual(rows, [{ starts_at: new Date(startsAt), pending_reschedule: null }]);
    const settled = await client.query("SELECT user_id FROM study_group_reminders WHERE session_id=$1 ORDER BY user_id", [sessionId]);
    assert.deepEqual(settled.rows, [{ user_id: "host" }, { user_id: "learner" }]);
  });
});

test("session and group cancellation cover their own seats and suppress late reschedule work", async () => {
  await seed("cancel-session");
  await seed("cancel-group");
  await seed("unrelated");
  const now = () => new Date(TEST_NOW);
  const notices: StudyGroupNotifyInput[] = [];
  const service = app(now, notices);
  const actorUserId = "host";
  const startsAt = new Date(now().getTime() + 5 * 60_000).toISOString();
  for (const sessionId of ["cancel-session", "cancel-group", "unrelated"]) {
    await service.planToAttend({ sessionId, actorUserId: "learner" });
    await service.enterSession({ sessionId, actorUserId: "learner", requestedAt: TEST_NOW });
    await service.editSession({ sessionId, groupId: "g-" + sessionId, actorUserId, startsAt });
  }
  await service.startSession({ sessionId: "cancel-group", actorUserId, view: "content" });
  notices.length = 0;
  await withoutRoomArchives(async () => {
    const input = { sessionId: "cancel-session", actorUserId };
    await service.cancelSession(input);
    await service.cancelSession(input);
  });
  await withoutRoomArchives(async () => {
    const input = { groupId: "g-cancel-group", actorUserId };
    await service.cancelGroup(input);
    await service.cancelGroup(input);
  }, "study_group_tutor_requests, study_group_outbox");
  await service.dispatchReschedules(["cancel-session", "cancel-group"]);
  assert.deepEqual(notices.map(notice => [notice.title, notice.userId]), [
    ["Live Session cancelled", "learner"], ["Study Group cancelled", "learner"],
  ]);
  await independent(async client => {
    const sessions = await client.query("SELECT id, status, occupancy, pending_reschedule IS NOT NULL AS pending FROM live_sessions ORDER BY id");
    assert.deepEqual(sessions.rows, [
      { id: "cancel-group", status: "completed", occupancy: 0, pending: false },
      { id: "cancel-session", status: "removed", occupancy: 0, pending: false },
      { id: "unrelated", status: "scheduled", occupancy: 1, pending: true },
    ]);
    const meetings = await client.query("SELECT session_id, ended_at FROM study_group_meetings");
    assert.deepEqual(meetings.rows, [{ session_id: "cancel-group", ended_at: now() }]);
  });
});

test("the reminder timer uses the scheduled audience without waiting for seat cleanup", async () => {
  const sessionId = "due-notice";
  await seed(sessionId);
  const due = new Date(Date.parse(TEST_NOW) + 8 * 60_000).toISOString();
  const outside = new Date(Date.parse(TEST_NOW) + 12 * 60_000).toISOString();
  await seed("not-yet-due");
  await repository.update(store => {
    store.sessions.find(row => row.id === sessionId)!.startsAt = due;
    store.sessions.find(row => row.id === "not-yet-due")!.startsAt = outside;
  });
  const notices: StudyGroupNotifyInput[] = [];
  const service = app(() => new Date(TEST_NOW), notices);
  await service.planToAttend({ sessionId, actorUserId: "learner" });
  notices.length = 0;
  await withoutRoomArchives(async () => {
    await service.dispatchDueReminders();
    await service.dispatchDueReminders();
  }, "study_group_presences, study_group_meetings");
  assert.deepEqual(notices.map(notice => [notice.sessionId, notice.userId]).sort(), [[sessionId, "host"], [sessionId, "learner"]]);
  await independent(async client => {
    const { rows } = await client.query("SELECT session_id, user_id FROM study_group_reminders ORDER BY user_id");
    assert.deepEqual(rows, [{ session_id: sessionId, user_id: "host" }, { session_id: sessionId, user_id: "learner" }]);
  });
});

test("scheduling merges recent attempts, keeps late aliases and rejects a cancelled replay", async () => {
  const groupId = "g-older-session";
  await seed("older-session");
  let clock = Date.parse(TEST_NOW);
  const service = app(() => new Date(clock));
  const input = {
    groupId, actorUserId: "host", title: "Schedule", durationSeconds: 1200, maxParticipants: 2, aiTutorEnabled: false,
    startsAt: new Date(clock + 20 * 60_000).toISOString(),
  };
  const attempt = (suffix: string) => `10000000-0000-4000-8000-00000000000${suffix}`;
  const first = await service.scheduleSession({ ...input, clientEventId: attempt("1") });
  clock += 9999;
  const merged = await service.scheduleSession({ ...input, clientEventId: attempt("2") });
  assert.equal(merged.id, first.id);
  clock += 1;
  const separate = await service.scheduleSession({ ...input, clientEventId: attempt("3") });
  assert.notEqual(separate.id, first.id);
  clock += 60_000;
  assert.equal((await service.scheduleSession({ ...input, clientEventId: attempt("2") })).id, first.id);
  await service.cancelSession({ actorUserId: "host", sessionId: first.id });
  await assert.rejects(service.scheduleSession({ ...input, clientEventId: attempt("2") }), { code: "conflict" });
  await independent(async client => {
    const { rows } = await client.query("SELECT id, status, cardinality(schedule_aliases) AS aliases FROM live_sessions");
    assert.deepEqual(rows.map(row => [row.id, row.status, row.aliases]).sort(), [
      [first.id, "removed", 1], [separate.id, "scheduled", 0], ["older-session", "scheduled", 0],
    ].sort());
  });
});

test("projected and aggregate adapters agree on reserve, cancel, rebook and re-enter", async () => {
  async function exercise(adapter: typeof repository) {
    const sessionId = "parity";
    const notices: StudyGroupNotifyInput[] = [];
    const service = app(() => new Date(TEST_NOW), notices, adapter);
    await seed(sessionId);
    const learner = { sessionId, actorUserId: "learner" };
    await service.planToAttend(learner);
    await service.cancelAttendance(learner);
    await service.planToAttend(learner);
    const entered = await service.enterSession({ ...learner, requestedAt: TEST_NOW });
    const reentered = await service.enterSession({ ...learner, requestedAt: TEST_NOW });
    return independent(async client => {
      const intents = await client.query("SELECT user_id, plan_generation, cancelled_at FROM study_group_attendance_intents");
      const presence = await client.query("SELECT user_id, phase, left_at, last_seen_at FROM study_group_presences");
      return { entered, reentered, intents: intents.rows, presence: presence.rows, events: notices.map(notice => notice.catalogue?.eventKey) };
    });
  }
  const aggregate = await exercise({ ...repository, readView: undefined, updateView: undefined });
  await truncateStudyGroupTables();
  assert.deepEqual(await exercise(repository), aggregate);
  assert.deepEqual(aggregate.entered, { occupancy: 1 });
  assert.deepEqual(aggregate.intents, [{ user_id: "learner", plan_generation: 4, cancelled_at: null }]);
});
