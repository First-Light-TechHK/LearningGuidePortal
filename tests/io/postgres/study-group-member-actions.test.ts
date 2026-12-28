import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "pg";
import { createStudyGroupService, type StudyGroupDeps, type StudyGroupNotifyInput } from "@/modules/group-study/service";
import {
  TEST_NOW, closePool, requireDatabaseUrl, resetSchema, seatUser, seedGroupAndSession, studyGroupRepository,
  truncateStudyGroupTables,
} from "./harness";
import { withoutGroupTables as whileLocked } from "./study-group-locks";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const repository = studyGroupRepository();
const iso = (deltaMs: number) => new Date(Date.parse(TEST_NOW) + deltaMs).toISOString();

function service(overrides: Partial<StudyGroupDeps> = {}) {
  return createStudyGroupService({
    repository: studyGroupRepository(), now: () => new Date(TEST_NOW), hasCourseAccess: async () => true,
    courseSummary: async (id) => ({ id, title: "Course", slug: "course" }), accessibleCourses: async () => [],
    userProfile: async () => null, notify: async () => undefined, listReminders: async () => [],
    sendMail: async () => undefined, liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
    ...overrides,
  });
}

async function seed(id: string, status: "live" | "scheduled" = "scheduled") {
  await seedGroupAndSession(repository, { sessionId: id, maxParticipants: 2, status });
  await repository.update(store => {
    store.memberships.push(...["learner", "peer"].map(userId => ({
      id: id + "-" + userId, groupId: "g-" + id, userId, role: "member" as const, joinedAt: TEST_NOW, leftAt: null,
    })));
  }, { group: "g-" + id });
}

async function independent<T>(read: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: requireDatabaseUrl() });
  await client.connect();
  try { return await read(client); } finally { await client.end(); }
}

test("reservation, cancellation, admission and an unseated heartbeat skip room archives", async () => {
  const sessionId = "reservation";
  await seed(sessionId);
  const a = service();
  const b = service();
  const learner = { sessionId, actorUserId: "learner" };
  const peer = { sessionId, actorUserId: "peer" };
  await assert.rejects(whileLocked("study_group_outbox", async () => {
    await repository.read({ session: sessionId });
  }), /unrelated relations/);
  await whileLocked("study_group_meetings, study_group_tutor_requests, study_group_outbox", async () => {
    await assert.rejects(a.planToAttend({ sessionId, actorUserId: "visitor" }), { code: "forbidden" });
    await a.planToAttend(learner);
    await b.planToAttend(peer);
    await a.cancelAttendance(learner);
    await a.cancelAttendance(learner);
    assert.deepEqual(await a.enterSession({ ...learner, requestedAt: TEST_NOW }), { occupancy: 1 });
    assert.deepEqual(await b.heartbeat(peer), { seated: false, occupancy: 1, state: "starting_soon" });
    assert.deepEqual(await b.heartbeat(learner), { seated: true });
  });
  await independent(async client => {
    const { rows } = await client.query("SELECT user_id, cancelled_at FROM study_group_attendance_intents ORDER BY user_id");
    assert.deepEqual(rows, [
      { user_id: "learner", cancelled_at: new Date(TEST_NOW) }, { user_id: "peer", cancelled_at: null },
    ]);
    const status = await client.query("SELECT occupancy FROM live_sessions WHERE id=$1", [sessionId]);
    assert.deepEqual(status.rows, [{ occupancy: 1 }]);
  });
});

test("duplicate group withdrawals release the target room without cleaning a different room", async () => {
  await seed("target", "live");
  await repository.update(store => {
    const session = store.sessions.find(row => row.id === "target")!;
    store.sessions.push({ ...session, id: "same-group-other-room" });
  }, { group: "g-target" });
  await seatUser(repository, "target", "learner");
  await seatUser(repository, "same-group-other-room", "peer");
  await independent(client => client.query(
    "UPDATE study_group_presences SET entered_at=$2, last_seen_at=$2 WHERE session_id=$1",
    ["same-group-other-room", iso(-90_000)]));
  const withdrawals: unknown[] = [];
  const withdrawReminders: StudyGroupDeps["withdrawReminders"] = async input => { withdrawals.push(input); };
  const first = service({ withdrawReminders });
  const second = service({ withdrawReminders });
  const input = { groupId: "g-target", actorUserId: "learner" };
  await Promise.all([first.leaveGroup(input), second.leaveGroup(input)]);
  assert.equal(withdrawals.length, 1);
  await independent(async client => {
    const { rows } = await client.query("SELECT user_id, left_at FROM study_group_presences ORDER BY user_id");
    assert.deepEqual(rows, [{ user_id: "learner", left_at: new Date(TEST_NOW) }, { user_id: "peer", left_at: null }]);
    const sessions = await client.query("SELECT id, status FROM live_sessions ORDER BY id");
    assert.deepEqual(sessions.rows, [{ id: "same-group-other-room", status: "live" }, { id: "target", status: "completed" }]);
  });
  await second.joinGroup(input);
  assert.equal((await repository.readGroupCard?.(input.groupId, input.actorUserId))?.role, "member");
});

test("group departure needs no reminder archive, and a refused leave writes no member", async () => {
  const id = "withdraw";
  await seed(id);
  const a = service();
  const input = { groupId: "g-" + id, actorUserId: "learner" };
  await whileLocked("study_group_reminders, study_group_outbox", async () => {
    await assert.rejects(a.leaveGroup({ ...input, actorUserId: "host" }), { code: "forbidden" });
    await assert.rejects(a.leaveGroup({ ...input, actorUserId: "stranger" }), { code: "forbidden" });
    await a.leaveGroup(input);
  });
  await independent(async client => {
    const { rows } = await client.query("SELECT user_id, left_at FROM study_group_memberships ORDER BY user_id");
    assert.deepEqual(rows, [
      { user_id: "host", left_at: null }, { user_id: "learner", left_at: new Date(TEST_NOW) }, { user_id: "peer", left_at: null },
    ]);
  });
});

test("an ordinary reminder delayed by account lookup stays with the original booking", async () => {
  const sessionId = "due";
  await seed(sessionId);
  await repository.update(store => { store.sessions[0].startsAt = iso(5 * 60_000); }, { session: sessionId });
  const input = { sessionId, actorUserId: "learner" };
  const actor = service();
  await actor.planToAttend(input);
  await actor.planToAttend({ ...input, actorUserId: "peer" });
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const notices: StudyGroupNotifyInput[] = [];
  const worker = service({
    accountActive: async (userId) => {
      if (userId === "learner") {
        entered.resolve();
        await gate.promise;
      }
      return true;
    },
    notify: async notice => { notices.push(notice); },
  });
  const dispatch = worker.dispatchDueReminders();
  await Promise.race([entered.promise, dispatch]);
  try {
    await actor.cancelAttendance(input);
    await actor.planToAttend(input);
  } finally {
    gate.resolve();
    await dispatch;
  }
  assert.deepEqual(notices.map(notice => notice.userId).sort(), ["host", "peer"]);
  await independent(async client => {
    const { rows } = await client.query("SELECT user_id, planned_at, cancelled_at FROM study_group_attendance_intents ORDER BY user_id");
    assert.deepEqual(rows, [
      { user_id: "learner", planned_at: new Date(iso(1)), cancelled_at: null },
      { user_id: "peer", planned_at: new Date(TEST_NOW), cancelled_at: null },
    ]);
  });
});

test("scheduled reminders and the sidebar view do not open seat or meeting history", async () => {
  const id = "due-only";
  await seed(id);
  await seed("future");
  await repository.update(store => {
    store.sessions.find(row => row.id === id)!.startsAt = iso(5 * 60_000);
    store.sessions.find(row => row.id === "future")!.startsAt = iso(20 * 60_000);
  });
  const notices: StudyGroupNotifyInput[] = [];
  const app = service({ notify: async input => { notices.push(input); } });
  await app.planToAttend({ sessionId: id, actorUserId: "learner" });
  await app.planToAttend({ sessionId: id, actorUserId: "peer" });
  notices.length = 0;
  await whileLocked("study_group_presences, study_group_meetings, study_group_outbox", async () => {
    await app.dispatchDueReminders();
    await app.dispatchDueReminders();
    const view = await repository.readView?.({ remindersFor: "learner", now: new Date(TEST_NOW) });
    assert.deepEqual(view?.intents.map(row => row.userId), ["learner"]);
    assert.deepEqual(view?.reminders.map(row => row.userId), ["learner"]);
  });
  assert.deepEqual(notices.map(item => [item.sessionId, item.userId]).sort(), [[id, "host"], [id, "learner"], [id, "peer"]]);
});

test("cancelled sessions and groups release their own seats and suppress pending moves", async () => {
  await seed("cancel-session");
  await seed("cancel-group");
  await seed("independent");
  const notices: StudyGroupNotifyInput[] = [];
  const host = "host";
  const app = service({ notify: async input => { notices.push(input); } });
  const worker = service({ notify: async input => { notices.push(input); } });
  for (const sessionId of ["cancel-session", "cancel-group", "independent"]) {
    await app.planToAttend({ sessionId, actorUserId: "learner" });
    await app.enterSession({ sessionId, actorUserId: "learner", requestedAt: TEST_NOW });
    await app.editSession({ sessionId, actorUserId: host, groupId: "g-" + sessionId, startsAt: iso(5 * 60_000) });
  }
  await app.startSession({ actorUserId: host, sessionId: "cancel-group", view: "content" });
  notices.length = 0;
  await whileLocked("study_group_tutor_requests, study_group_outbox", async () => {
    await app.cancelSession({ actorUserId: host, sessionId: "cancel-session" });
    await app.cancelSession({ actorUserId: host, sessionId: "cancel-session" });
    await app.cancelGroup({ actorUserId: host, groupId: "g-cancel-group" });
    await app.cancelGroup({ actorUserId: host, groupId: "g-cancel-group" });
    await worker.dispatchReschedules(["cancel-session", "cancel-group"]);
  });
  assert.deepEqual(notices.map(input => [input.title, input.userId]).sort(), [
    ["Live Session cancelled", "learner"], ["Study Group cancelled", "learner"], ["Study Group cancelled", "peer"],
  ]);
  await independent(async client => {
    const { rows } = await client.query("SELECT id, status, occupancy, pending_reschedule IS NOT NULL AS pending FROM live_sessions ORDER BY id");
    assert.deepEqual(rows, [
      { id: "cancel-group", status: "completed", occupancy: 0, pending: false },
      { id: "cancel-session", status: "removed", occupancy: 0, pending: false },
      { id: "independent", status: "scheduled", occupancy: 1, pending: true },
    ]);
    const meetings = await client.query("SELECT session_id, ended_at FROM study_group_meetings");
    assert.deepEqual(meetings.rows, [{ session_id: "cancel-group", ended_at: new Date(TEST_NOW) }]);
  });
});

test("a rejoin during delayed withdrawal is not removed by the old leave", async () => {
  await seed("live", "live");
  await repository.update(store => { store.sessions[0].liveKitProjectId = "local"; }, { session: "live" });
  await seatUser(repository, "live", "learner");
  await seatUser(repository, "live", "peer");
  const { parseLiveKitProjects } = await import("@/modules/group-study/liveKitProjectRegistry");
  const projects = parseLiveKitProjects(JSON.stringify([{
    id: "local", url: "wss://media.example.test", state: "active", credentialSecretId: "fixture",
  }]));
  const arrived = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const removed: string[] = [];
  const app = service({
    liveKitProjects: projects,
    liveKitGateway: {
      ensureRoom: async () => undefined, publishTutorMessage: async () => undefined,
      issueParticipantToken: async () => assert.fail("no provider token for this test"),
      healthCheck: async () => assert.fail("no provider health request for this test"),
      removeParticipant: async input => { removed.push(input.identity); },
    },
    withdrawReminders: async () => { arrived.resolve(); await resume.promise; },
  });
  const member = { groupId: "g-live", actorUserId: "learner" };
  const exiting = app.leaveGroup(member);
  await Promise.race([arrived.promise, exiting]);
  try {
    const other = service();
    await other.joinGroup(member);
    await other.enterSession({ actorUserId: member.actorUserId, sessionId: "live", requestedAt: TEST_NOW });
  } finally {
    resume.resolve();
    await exiting;
  }
  // The old token must be retired even when leave finishes after the rejoin.
  assert.deepEqual(removed, ["learner"]);
  assert.deepEqual(await independent(async client => (await client.query(
    "SELECT room_generation, left_at FROM study_group_memberships WHERE user_id='learner' AND left_at IS NULL",
  )).rows), [{ room_generation: 1, left_at: null }]);
  await independent(async client => {
    const { rows } = await client.query("SELECT user_id, left_at FROM study_group_presences ORDER BY user_id");
    assert.deepEqual(rows, [{ user_id: "learner", left_at: null }, { user_id: "peer", left_at: null }]);
  });
});

test("a provider response arriving after rejoin uses current room membership", async () => {
  const sessionId = "sweep-rejoin";
  const member = { groupId: "g-" + sessionId, actorUserId: "learner" };
  await seed(sessionId, "live");
  await repository.update(store => {
    const session = store.sessions[0];
    session.liveKitProjectId = "local";
    session.startedAt = iso(-140_000);
  }, { session: sessionId });
  const actor = service();
  await actor.leaveGroup(member);

  const { parseLiveKitProjects } = await import("@/modules/group-study/liveKitProjectRegistry");
  const projects = parseLiveKitProjects(JSON.stringify([{
    id: "local", url: "wss://media.example.test", state: "active", credentialSecretId: "fixture",
  }]));
  const asked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const removed: string[] = [];
  const worker = service({
    liveKitProjects: projects,
    liveKitGateway: {
      ensureRoom: async () => undefined, publishTutorMessage: async () => undefined,
      issueParticipantToken: async () => assert.fail("no provider token for this test"),
      healthCheck: async () => assert.fail("no provider health request for this test"),
      listParticipants: async () => {
        asked.resolve();
        await resume.promise;
        return [{ identity: "learner", sid: "old-sid" }, { identity: "lg-member:1:learner", sid: "fresh-sid" },
          { identity: "visitor", sid: "visitor-sid" }];
      },
      removeParticipant: async input => { removed.push(input.identity); },
    },
  });

  const sweep = worker.sweepPresence();
  await Promise.race([asked.promise, sweep.then(() => assert.fail("the expired room was not checked"))]);
  try {
    await actor.joinGroup(member);
  } finally {
    resume.resolve();
    await sweep;
  }

  assert.deepEqual(removed, ["learner", "visitor"]);
  assert.deepEqual(await independent(async client => (await client.query(
    "SELECT room_generation FROM study_group_memberships WHERE user_id='learner' AND left_at IS NULL",
  )).rows), [{ room_generation: 1 }]);
  assert.deepEqual(await independent(async client => {
    const data = await client.query("SELECT status FROM live_sessions WHERE id=$1", [sessionId]);
    return data.rows;
  }), [{ status: "live" }]);
});
