import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { after, before, beforeEach, test } from "node:test";
import { createStudyGroupService, type StudyGroupDeps } from "@/modules/group-study/service";
import { getPool } from "@/services/persistence/db";
import { TEST_NOW, closePool, resetSchema, rows, seatUser, seedGroupAndSession, seedTutorRequest,
  studyGroupRepository, truncateStudyGroupTables } from "./harness";
import { withoutGroupTables } from "./study-group-locks";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const repo = studyGroupRepository();
const input = { groupId: "g-live", actorUserId: "reader" };
const app = (withdrawReminders?: StudyGroupDeps["withdrawReminders"]) => createStudyGroupService({
  repository: repo, now: () => new Date(TEST_NOW), withdrawReminders,
  courseSummary: async () => null, accessibleCourses: async () => [], hasCourseAccess: async () => false,
  userProfile: async () => null, notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
  liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null
});

async function seed() {
  await seedGroupAndSession(repo, { sessionId: "live", maxParticipants: 4 });
  await seedTutorRequest(repo, { id: "question", sessionId: "live", userId: "reader" });
  await seatUser(repo, "live", "reader");
  await repo.update(store => {
    store.meetings.push({ id: "meeting", sessionId: "live", startedAt: TEST_NOW, endedAt: null });
    store.sessions.push({ ...store.sessions[0], id: "next", status: "scheduled", startedAt: null });
  });
  await repo.update(store => {
    for (const userId of ["reader", "host"]) {
      store.intents.push({ id: "plan-" + userId, userId, sessionId: "next", plannedAt: TEST_NOW, cancelledAt: null });
      store.reminders.push({ id: "sent-" + userId, userId, sessionId: "next", sentAt: TEST_NOW });
    }
  });
}

test("a concurrent Leave releases the last seat once, keeps sent history and does not load the outbox", async () => {
  await seed();
  await seedTutorRequest(repo, { id: "other", sessionId: "live", userId: "host" });
  const withdrawals: string[][] = [];
  const service = app(async event => {
    withdrawals.push([event.userId!, ...event.sessionIds.toSorted()]);
    throw new Error("delivery offline");
  });
  await withoutGroupTables("study_group_reminders, study_group_outbox", async () => {
    await Promise.all([service.leaveGroup(input), service.leaveGroup(input)]);
  });
  await service.leaveGroup(input);
  assert.deepEqual(withdrawals, [["reader", "live", "next"]]);
  const data = await repo.read();
  assert.equal(data.memberships.find(x => x.userId === "reader")?.leftAt, TEST_NOW);
  assert.equal(data.memberships.find(x => x.userId === "host")?.leftAt, null);
  assert.equal(data.presences[0].leftAt, TEST_NOW);
  assert.equal(data.meetings[0].endedAt, TEST_NOW);
  assert.equal(data.intents.find(x => x.userId === "reader")?.cancelledAt, TEST_NOW);
  assert.equal(data.intents.find(x => x.userId === "host")?.cancelledAt, null);
  assert.equal(data.reminders.length, 2);
  assert.equal(data.tutorRequests.find(x => x.id === "question")?.terminalReason, "member_left");
  assert.equal(data.tutorRequests.find(x => x.id === "other")?.status, "queued");
  assert.deepEqual(await rows("SELECT status,occupancy FROM live_sessions WHERE id='live'"), [{ status: "completed", occupancy: 0 }]);
});

for (const situation of ["held", "lapsed", "grace"] as const) {
  test("Leave retains other members and respects " + situation + " seats", async () => {
    await seed();
    await seatUser(repo, "live", "host");
    if (situation !== "held") {
      const ms = situation === "grace" ? 32_000 : 105_000;
      const entered = new Date(Date.parse(TEST_NOW) - ms).toISOString();
      await rows("UPDATE study_group_presences SET entered_at=$1, last_seen_at=$1 WHERE user_id='host'", [entered]);
    }
    await app().leaveGroup(input);
    const shouldEnd = situation === "lapsed";
    assert.deepEqual(await rows("SELECT status,occupancy FROM live_sessions WHERE id='live'"), [
      { status: shouldEnd ? "completed" : "live", occupancy: situation === "held" ? 1 : 0 }
    ]);
    const data = await repo.read();
    assert.equal(data.meetings[0].endedAt, shouldEnd ? TEST_NOW : null);
    assert.equal(data.memberships.find(x => x.userId === "host")?.leftAt, null);
  });
}

test("a rejected seat write rolls back membership and related changes before any external cleanup", async () => {
  await seed();
  const before = await repo.read();
  let attempts = 0;
  const service = app(async () => { attempts++; });
  await rows("CREATE FUNCTION block_leave_seat() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'seat write failed'; END $$");
  await rows("CREATE TRIGGER fail_leave BEFORE UPDATE ON study_group_presences FOR EACH ROW EXECUTE FUNCTION block_leave_seat()");
  try { await assert.rejects(service.leaveGroup(input), /seat write failed/); }
  finally { await rows("DROP FUNCTION block_leave_seat() CASCADE"); }
  assert.deepEqual(await repo.read(), before);
  assert.equal(attempts, 0);
  await service.leaveGroup(input);
  assert.equal(attempts, 1);
  await assert.rejects(service.leaveGroup({ ...input, actorUserId: "stranger" }), { code: "forbidden" });
  await assert.rejects(service.leaveGroup({ ...input, actorUserId: "host" }), { code: "forbidden" });
  await rows("UPDATE study_groups SET status='cancelled'");
  await assert.rejects(service.leaveGroup(input), { code: "not_found" });
  assert.equal(attempts, 1);
});

test("a tutor claim committed during Leave must not be overwritten as member_left", async () => {
  await seed();
  const barrier = await getPool().connect();
  // Pause the actual claim after it has acquired the question, before it
  // commits. No application query or repository method is replaced.
  const waitFor = async (pid: number, action: Promise<unknown>, phase: string) => {
    let finished = false;
    const blocker = (async () => {
      while (!finished) {
        const [row] = await rows<{ pid: number }>(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [pid]);
        if (row) return row.pid;
        if (!finished) await pause(75);
      }
      throw new Error("Lock probe finished without a waiter");
    })();
    try {
      return await Promise.race([blocker, action.then(() => assert.fail(phase))]);
    } finally {
      finished = true;
      await blocker.catch(() => undefined);
    }
  };
  await rows("CREATE FUNCTION hold_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(117151, 61); RETURN NEW; END $$");
  await rows("CREATE TRIGGER hold_claim AFTER UPDATE ON study_group_tutor_requests FOR EACH ROW WHEN (NEW.status='in_flight') EXECUTE FUNCTION hold_claim()");
  const { rows: [holder] } = await barrier.query("SELECT pg_backend_pid() AS pid, pg_advisory_lock(117151, 61)");
  const claim = repo.claimNextTutorRequest({ sessionId: "live", leaseOwner: "drain", leaseSeconds: 30, maxAttempts: 3 });
  let departure: Promise<void> | undefined;
  try {
    const claimant = await waitFor(holder.pid, claim, "claim escaped its advisory lock");
    departure = app().leaveGroup(input);
    await waitFor(claimant, departure, "departure completed before the tutor claim committed");
  } finally {
    await barrier.query("SELECT pg_advisory_unlock(117151, 61)");
    barrier.release();
    await Promise.allSettled([claim, departure]);
    await rows("DROP FUNCTION hold_claim() CASCADE");
  }
  assert.equal((await claim)?.id, "question");
  await departure;
  const data = await repo.read();
  const item = data.tutorRequests.find(x => x.id === "question");
  assert.equal(item?.status, "in_flight");
  assert.equal(item?.leaseOwner, "drain");
  assert.equal(data.memberships.find(m => m.userId === "reader")?.leftAt, TEST_NOW);
});
