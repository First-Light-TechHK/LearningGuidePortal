import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { createStudyGroupService, type StudyGroupDeps, type StudyGroupNotifyInput } from "@/modules/group-study/service";
import { editProductData } from "@/repositories/productRepository";
import {
  TEST_NOW, closePool, requireDatabaseUrl, resetSchema, rows, runWorkers, seedGroupAndSession,
  studyGroupRepository, truncateStudyGroupTables, workerResult,
} from "./harness";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const minutesAfter = (time: string, minutes: number) =>
  new Date(Date.parse(time) + minutes * 60_000).toISOString();

function service(time: string, overrides: Partial<StudyGroupDeps> = {}) {
  return createStudyGroupService({
    repository: studyGroupRepository(), now: () => new Date(time),
    hasCourseAccess: async () => true, courseSummary: async () => null, accessibleCourses: async () => [],
    userProfile: async () => null, notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null, ...overrides,
  });
}

async function seed(sessionId: string, time = TEST_NOW) {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId, maxParticipants: 4, status: "scheduled" });
  const groupId = "g-" + sessionId;
  await repository.update(store => {
    store.memberships.push({
      id: sessionId + "-reader", groupId, userId: "reader", role: "member", joinedAt: time, leftAt: null,
    });
    store.intents.push({ id: sessionId + "-booking", sessionId, userId: "reader", plannedAt: time, cancelledAt: null });
  }, { group: groupId });
  return { groupId, sessionId, actorUserId: "host" };
}

async function readSession(sessionId: string) {
  const client = new Client({ connectionString: requireDatabaseUrl() });
  await client.connect();
  try {
    const { rows: result } = await client.query<{
      status: string; starts_at: Date; occupancy: number;
      pending_reschedule: { id: string; leaseOwner?: string; planGenerations?: Record<string, number>; plannedAtByUser?: Record<string, string> } | null;
    }>("SELECT status, starts_at, occupancy, pending_reschedule FROM live_sessions WHERE id=$1", [sessionId]);
    assert.equal(result.length, 1);
    return result[0];
  } finally {
    await client.end();
  }
}

for (const transition of ["cancel session", "cancel group", "start session"] as const) {
  test(transition + " invalidates a claimed move in the same commit", async () => {
    const sessionId = transition.replaceAll(" ", "-");
    const input = await seed(sessionId);
    const app = service(TEST_NOW);
    const peer = await seed("other");
    await app.editSession({ ...peer, startsAt: minutesAfter(TEST_NOW, 7) });
    const other = await readSession(peer.sessionId);
    await app.editSession({ ...input, startsAt: minutesAfter(TEST_NOW, 5) });

    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const notices: StudyGroupNotifyInput[] = [];
    const worker = service(TEST_NOW, {
      withdrawReminders: async () => { entered.resolve(); await resume.promise; },
      notify: async notice => { notices.push(notice); },
    });
    const pending = worker.dispatchReschedules([sessionId]);
    await Promise.race([entered.promise, pending.then(() => assert.fail("move was not claimed"))]);
    try {
      assert.ok((await readSession(sessionId)).pending_reschedule?.leaseOwner);
      if (transition === "cancel session") await app.cancelSession(input);
      if (transition === "cancel group") await app.cancelGroup(input);
      if (transition === "start session") await app.startSession({ ...input, view: "content" });
      const committed = await readSession(sessionId);
      assert.equal(committed.status, transition === "start session" ? "live" : "removed");
      assert.equal(committed.occupancy, transition === "start session" ? 1 : 0);
      assert.equal(committed.pending_reschedule, null, "restart must not be needed to clear a terminal move");
      assert.deepEqual(await readSession(peer.sessionId), other);
    } finally {
      resume.resolve();
      await pending;
    }
    assert.equal(notices.length, 0);
    assert.equal((await readSession(sessionId)).pending_reschedule, null);
  });
}

test("a replacement move survives settlement from a competing instance", async () => {
  const input = await seed("reorder");
  const app = service(TEST_NOW);
  await app.editSession({ ...input, startsAt: minutesAfter(TEST_NOW, 5) });
  const old = (await readSession(input.sessionId)).pending_reschedule;
  assert.ok(old);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const notices: StudyGroupNotifyInput[] = [];
  const delayed = service(TEST_NOW, {
    withdrawReminders: async () => { entered.resolve(); await resume.promise; },
    notify: async notice => { notices.push(notice); },
  });
  const stale = delayed.dispatchReschedules([input.sessionId]);
  await Promise.race([entered.promise, stale.then(() => assert.fail("old move was not claimed"))]);

  const next = minutesAfter(TEST_NOW, 7);
  try {
    await app.editSession({ ...input, startsAt: next });
    const replaced = (await readSession(input.sessionId)).pending_reschedule;
    assert.ok(replaced);
    assert.notEqual(replaced.id, old.id);
    assert.deepEqual(replaced.plannedAtByUser, { reader: TEST_NOW });
    assert.deepEqual(replaced.planGenerations, { reader: 0 });
    assert.equal(replaced.leaseOwner, undefined);
  } finally {
    resume.resolve();
    await stale;
  }
  assert.equal(notices.length, 0);
  const latest = (await readSession(input.sessionId)).pending_reschedule;
  assert.ok(latest);
  await service(TEST_NOW, { notify: async notice => { notices.push(notice); } }).dispatchReschedules();
  assert.deepEqual(notices.map(notice => notice.catalogue?.moveId), [latest.id, latest.id, latest.id]);
  const settled = await readSession(input.sessionId);
  assert.equal(settled.starts_at.toISOString(), next);
  assert.equal(settled.pending_reschedule, null);
});

test("after a worker exits after notification commit, a new lease settles without duplicating the catalogue", async () => {
  const env = { ...process.env };
  process.env.STORAGE_BACKEND = "postgresql";
  process.env.APP_ENV = "DEV";
  process.env.DATA_S3_BUCKET = "lg-io-unused";
  try {
    const time = new Date().toISOString();
    const input = await seed("committed-then-exited", time);
    await editProductData(data => {
      const template = data.notificationTemplates?.find(row => row.id === "LIVE_SESSION_RESCHEDULED");
      assert.ok(template);
      template.enabled = true;
      data.users.push(...["host", "reader"].map(id => ({
        id, email: id + "@example.test", nickname: id, locale: "en-GB" as const, status: "active" as const,
        emailVerifiedAt: time, createdAt: time, passwordHash: null, role: "student" as const,
      })));
    });
    await service(time).editSession({ ...input, startsAt: minutesAfter(time, 5) });
    const workerFile = fileURLToPath(new URL("./study-group-meeting-worker.ts", import.meta.url));
    const worker = (mode: string, at: string) => ({ mode, env: { MEETING_NOW: at, MEETING_SESSION: input.sessionId } });
    const [interrupted] = await runWorkers([worker("crash-after-commit", time)], { workerFile });
    assert.equal(workerResult<{ interrupted: boolean }>(interrupted).interrupted, true);
    const claimed = (await readSession(input.sessionId)).pending_reschedule;
    assert.ok(claimed?.leaseOwner);

    const catalogue = () => rows<{ user_id: string; template: string; event_key: string }>(
      "SELECT payload->>'userId' AS user_id, payload->>'templateId' AS template, payload->>'eventKey' AS event_key " +
      "FROM orm_rows WHERE table_name='notifications' AND payload->>'sessionId'=$1 ORDER BY 1, 2", [input.sessionId]);
    const initial = await catalogue();
    assert.equal(initial.length, 1);
    assert.equal(initial[0].user_id, "host");
    assert.equal(initial[0].template, "LIVE_SESSION_REMINDER");
    assert.deepEqual(await rows("SELECT user_id FROM study_group_reminders WHERE session_id=$1", [input.sessionId]), []);

    await runWorkers([worker("resume", time)], { workerFile });
    assert.deepEqual(await catalogue(), initial);
    assert.deepEqual((await readSession(input.sessionId)).pending_reschedule, claimed);
    const leaseExpired = new Date(Date.parse(time) + 45_000).toISOString();
    await runWorkers([worker("resume", leaseExpired), worker("resume", leaseExpired)], { workerFile });
    const settled = await catalogue();
    assert.deepEqual(settled.map(({ user_id, template }) => [user_id, template]), [
      ["host", "LIVE_SESSION_REMINDER"], ["reader", "LIVE_SESSION_REMINDER"], ["reader", "LIVE_SESSION_RESCHEDULED"],
    ]);
    assert.deepEqual(settled[0], initial[0]);
    assert.equal(new Set(settled.map(row => row.event_key)).size, 3);
    assert.equal((await readSession(input.sessionId)).pending_reschedule, null);
    assert.deepEqual(await rows("SELECT user_id FROM study_group_reminders WHERE session_id=$1 ORDER BY user_id", [input.sessionId]),
      [{ user_id: "host" }, { user_id: "reader" }]);
  } finally {
    process.env = env;
  }
});
