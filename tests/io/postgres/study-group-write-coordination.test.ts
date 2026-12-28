import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "pg";
import { createStudyGroupService, type StudyGroupNotifyInput } from "@/modules/group-study/service";
import {
  TEST_NOW, closePool, requireDatabaseUrl, resetSchema, rows, seatUser,
  seedGroupAndSession, studyGroupRepository, truncateStudyGroupTables,
} from "./harness";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const iso = (ms: number) => new Date(Date.parse(TEST_NOW) + ms).toISOString();
const repo = studyGroupRepository();
const groupA = { groupId: "g-a", actorUserId: "host" };
const groupB = { groupId: "g-b", actorUserId: "host" };

function app(at = TEST_NOW, notify: (notice: StudyGroupNotifyInput) => Promise<void> = async () => undefined) {
  return createStudyGroupService({
    repository: studyGroupRepository(), now: () => new Date(at),
    courseSummary: async id => ({ id, title: "Study", slug: "study" }),
    accessibleCourses: async () => [], hasCourseAccess: async () => true, userProfile: async () => null,
    notify, listReminders: async () => [], sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
  });
}

async function blockedBy(observe: Client, owners: number[], excluded: number[] = []) {
  const { rows: [blocked] } = await observe.query<{ pid: number }>(
    "SELECT pid FROM pg_stat_activity WHERE datname=current_database()" +
    " AND NOT (pid=ANY($2::int[])) AND pg_blocking_pids(pid) && $1::int[] ORDER BY pid LIMIT 1",
    [owners, excluded]);
  return blocked?.pid;
}

// A real backend wait is the negative oracle. Holding a row, rather than
// expecting a wall-clock speed, makes the result independent of T7 I/O.
async function first<T>(observe: Client, work: Promise<T>, owners: number[], excluded: number[] = []) {
  let running = true;
  const poll = (async () => {
    while (running) {
      const pid = await blockedBy(observe, owners, excluded);
      if (pid) return { pid } as const;
      if (running) await pause(20);
    }
    return undefined;
  })();
  try {
    const result = await Promise.race([work.then(value => ({ value })), poll]);
    assert.ok(result);
    return result;
  } finally {
    running = false;
    await poll;
  }
}

async function guard<T>(run: (hold: Client, observe: Client, owner: number) => Promise<T>) {
  const options = { connectionString: requireDatabaseUrl() };
  const hold = new Client(options);
  const observe = new Client(options);
  await hold.connect();
  await observe.connect();
  try {
    await hold.query("BEGIN");
    const { rows: [locker] } = await hold.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    return await run(hold, observe, locker.pid);
  } finally {
    await hold.query("ROLLBACK");
    await hold.end();
    await observe.end();
  }
}

async function parallelWhileAIsBlocked(run: () => Promise<void>) {
  await guard(async (hold, observe, owner) => {
    await hold.query("SELECT id FROM study_groups WHERE id=$1 FOR NO KEY UPDATE", [groupA.groupId]);
    const a = app().editGroup({ ...groupA, title: "A changed" });
    let b: Promise<void> | undefined;
    try {
      const entered = await first(observe, a, [owner]);
      assert.ok("pid" in entered, "a normal group A change must be waiting on the held row");
      b = run();
      const finished = await first(observe, b, [owner, entered.pid], [entered.pid]);
      assert.ok("value" in finished, "group B is blocked by a waiting write in group A");
      assert.deepEqual(await rows("SELECT title FROM study_groups WHERE id=$1", [groupA.groupId]), [{ title: "Study Group" }]);
    } finally {
      await hold.query("ROLLBACK");
      await Promise.allSettled([a, b]);
    }
    assert.equal((await a).title, "A changed");
  });
}

async function seed(live = true) {
  for (const sessionId of ["a", "b"]) {
    await seedGroupAndSession(repo, { sessionId, maxParticipants: 2, status: live ? "live" : "scheduled" });
    if (sessionId === "b") await repo.update(store => { store.groups[0].courseId = "course-2"; }, { group: groupB.groupId });
    if (!live) await repo.update(store => { store.sessions[0].startsAt = iso(300_000); }, { session: sessionId });
  }
}

test("R8 M18 membership in B commits while A's group edit is blocked", { timeout: 12000 }, async () => {
  await seed();
  await parallelWhileAIsBlocked(async () => {
    const joined = await app().joinGroup({ groupId: groupB.groupId, actorUserId: "reader" });
    assert.equal(joined.memberCount, 2);
    assert.deepEqual(await rows("SELECT group_id,left_at FROM study_group_memberships WHERE user_id='reader'"),
      [{ group_id: groupB.groupId, left_at: null }]);
  });
});

test("R8 M19 scheduling in B commits while A's group edit is blocked", { timeout: 12000 }, async () => {
  await seed();
  await parallelWhileAIsBlocked(async () => {
    const startsAt = iso(600_000);
    const session = await app().scheduleSession({
      ...groupB, title: "Room B only", startsAt, durationSeconds: 1800, maxParticipants: 2, aiTutorEnabled: false,
    });
    assert.deepEqual(await rows("SELECT group_id,starts_at FROM live_sessions WHERE id=$1", [session.id]),
      [{ group_id: groupB.groupId, starts_at: new Date(startsAt) }]);
  });
});

test("R8 M20 B renews its seat while A's group edit is blocked", { timeout: 12000 }, async () => {
  await seed();
  await seatUser(repo, "a", "host");
  await seatUser(repo, "b", "host");
  await parallelWhileAIsBlocked(async () => {
    assert.deepEqual(await app(iso(12_000)).heartbeat({ sessionId: "b", actorUserId: "host" }), { seated: true });
    assert.deepEqual(await rows("SELECT session_id,last_seen_at FROM study_group_presences ORDER BY session_id"),
      [{ session_id: "a", last_seen_at: null }, { session_id: "b", last_seen_at: new Date(iso(12_000)) }]);
  });
});

test("R8 M19 reminder tick does B first and retries busy A without duplicates", { timeout: 12000 }, async () => {
  await seed(false);
  const delivered: string[] = [];
  const service = app(TEST_NOW, async notice => { if (notice.sessionId) delivered.push(notice.sessionId); });
  await parallelWhileAIsBlocked(async () => {
    await service.dispatchDueReminders();
    assert.deepEqual(delivered, ["b"]);
    assert.deepEqual(await rows("SELECT session_id FROM study_group_reminders"), [{ session_id: "b" }]);
  });
  await service.dispatchDueReminders();
  await service.dispatchDueReminders();
  assert.deepEqual(delivered, ["b", "a"]);
});

test("R8 M20 seat sweep closes B on time and revisits busy A", { timeout: 12000 }, async () => {
  await seed();
  await seatUser(repo, "a", "host");
  await seatUser(repo, "b", "host");
  const service = app(iso(40_000));
  await parallelWhileAIsBlocked(async () => {
    assert.deepEqual(await service.sweepPresence(), { seatsClosed: 1, sessionsEnded: 0 });
    assert.deepEqual(await rows("SELECT session_id,left_at FROM study_group_presences ORDER BY session_id"),
      [{ session_id: "a", left_at: null }, { session_id: "b", left_at: new Date(iso(30_000)) }]);
  });
  assert.deepEqual(await service.sweepPresence(), { seatsClosed: 1, sessionsEnded: 0 });
  assert.deepEqual(await service.sweepPresence(), { seatsClosed: 0, sessionsEnded: 0 });
});

test("R8 legacy exclusive write fence still waits out a normal group action", { timeout: 12000 }, async () => {
  await seed();
  await guard(async (hold, observe, owner) => {
    await hold.query("SELECT pg_advisory_xact_lock(719302, 1)");
    const pending = app().joinGroup({ groupId: groupB.groupId, actorUserId: "reader" });
    try {
      assert.ok("pid" in await first(observe, pending, [owner]));
      assert.deepEqual(await rows("SELECT id FROM study_group_memberships WHERE user_id='reader'"), []);
    } finally {
      await hold.query("ROLLBACK");
      await pending;
    }
    assert.equal((await pending).memberCount, 2);
  });
});

test("R8 M18/M20 cancellation and a session renewal contend on the same group", { timeout: 12000 }, async () => {
  await seed();
  await seatUser(repo, "a", "host");
  await guard(async (hold, observe, owner) => {
    await hold.query("SELECT id FROM study_groups WHERE id=$1 FOR NO KEY UPDATE", [groupA.groupId]);
    const cancellation = app().cancelGroup(groupA);
    let heartbeat;
    try {
      const queued = await first(observe, cancellation, [owner]);
      assert.ok("pid" in queued);
      heartbeat = app(iso(12_000)).heartbeat({ sessionId: "a", actorUserId: "host" });
      assert.ok("pid" in await first(observe, heartbeat, [owner, queued.pid], [queued.pid]));
      assert.deepEqual(await rows("SELECT status,occupancy FROM live_sessions WHERE id='a'"), [{ status: "live", occupancy: 1 }]);
    } finally {
      await hold.query("ROLLBACK");
      await Promise.allSettled([cancellation, heartbeat]);
    }
    await cancellation;
    assert.ok(heartbeat);
    await assert.rejects(heartbeat, { code: "not_found" });
    assert.deepEqual(await rows("SELECT status,occupancy FROM live_sessions WHERE id='a'"), [{ status: "completed", occupancy: 0 }]);
  });
});
