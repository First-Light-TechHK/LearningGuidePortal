import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "pg";
import { createStudyGroupService, type StudyGroupDeps, type StudyGroupNotifyInput } from "@/modules/group-study/service";
import { TEST_NOW, closePool, requireDatabaseUrl, resetSchema, seedGroupAndSession, studyGroupRepository } from "./harness";

before(resetSchema);
after(closePool);

function service(overrides: Partial<StudyGroupDeps> = {}) {
  return createStudyGroupService({
    repository: studyGroupRepository(), now: () => new Date(TEST_NOW), hasCourseAccess: async () => true,
    courseSummary: async () => null, accessibleCourses: async () => [], userProfile: async () => null,
    notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null, ...overrides,
  });
}

async function replayMove(legacy = false) {
  const sessionId = legacy ? "legacy-move-replay" : "move-replay";
  const groupId = "g-" + sessionId;
  const member = { actorUserId: "learner", sessionId };
  const repo = studyGroupRepository();
  await seedGroupAndSession(repo, { sessionId, maxParticipants: 2, status: "scheduled" });
  await repo.update(store => {
    store.memberships.push({ id: sessionId + "-learner", groupId, userId: "learner", role: "member", joinedAt: TEST_NOW, leftAt: null });
  }, { group: groupId });

  const actor = service();
  await actor.planToAttend(member);
  const startsAt = new Date(Date.parse(TEST_NOW) + 5 * 60_000).toISOString();
  await actor.editSession({ actorUserId: "host", groupId, sessionId, startsAt });
  if (legacy) {
    await repo.update(store => {
      delete store.sessions[0].pendingReschedule!.plannedAtByUser;
      delete store.sessions[0].pendingReschedule!.planGenerations;
    }, { session: sessionId });
  }

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const notices: StudyGroupNotifyInput[] = [];
  const worker = service({
    accountActive: async userId => {
      if (userId === "learner") {
        entered.resolve();
        await resume.promise;
      }
      return true;
    },
    notify: async input => { notices.push(input); },
  });
  const dispatch = worker.dispatchReschedules([sessionId]);
  await Promise.race([dispatch, entered.promise]);
  try {
    await actor.cancelAttendance(member);
    await actor.planToAttend(member);
    const current = await repo.read({ session: sessionId });
    const pending = current.sessions[0].pendingReschedule;
    assert.ok(pending);
    if (legacy) assert.ok(current.intents[0].plannedAt > pending.movedAt);
    else assert.equal(current.intents[0].plannedAt, pending.movedAt);
  } finally {
    resume.resolve();
    await dispatch;
  }

  assert.deepEqual(notices.map(input => [input.catalogue?.templateId, input.userId]), [["LIVE_SESSION_REMINDER", "host"]]);
  const db = new Client({ connectionString: requireDatabaseUrl() });
  await db.connect();
  try {
    const reminders = await db.query("SELECT user_id FROM study_group_reminders WHERE session_id=$1 ORDER BY user_id", [sessionId]);
    assert.deepEqual(reminders.rows, [{ user_id: "host" }]);
    const pending = await db.query("SELECT pending_reschedule FROM live_sessions WHERE id=$1", [sessionId]);
    assert.deepEqual(pending.rows, [{ pending_reschedule: null }]);
  } finally {
    await db.end();
  }
}

test("a delayed move cannot send or settle reminders for a replacement booking at its cutoff", () => replayMove());
test("a rebooking exceeds the cutoff in a pending move written before booking snapshots", () => replayMove(true));
