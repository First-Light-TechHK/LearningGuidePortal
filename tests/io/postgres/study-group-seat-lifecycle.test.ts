import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "pg";
import type { LiveKitRoomGateway } from "@/modules/group-study/liveKitGateway";
import { parseLiveKitProjects } from "@/modules/group-study/liveKitProjectRegistry";
import { createStudyGroupService, type StudyGroupDeps } from "@/modules/group-study/service";
import {
  TEST_NOW, closePool, requireDatabaseUrl, resetSchema, runWorkers, seedGroupAndSession, studyGroupRepository,
  truncateStudyGroupTables, workerResult,
} from "./harness";
import { withoutGroupTables } from "./study-group-locks";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const start = Date.parse(TEST_NOW);
const iso = (offset: number) => new Date(start + offset).toISOString();
const projects = parseLiveKitProjects(JSON.stringify([{
  id: "local", url: "wss://media.example.test", state: "active", credentialSecretId: "fixture",
}]));
const repo = studyGroupRepository();

function clock() {
  let offset = 0;
  return { advanceTo: (next: number) => { offset = next; }, now: () => new Date(start + offset) };
}

function fixtureGateway() {
  const calls: Array<{ room: string; identity: string; recovery: boolean }> = [];
  const issue = (recovery: boolean) => async ({ room, identity }: { room: string; identity: string }) => {
    calls.push({ room, identity, recovery });
    return { token: "local-stub-token", expiresAt: iso(600_000), url: "wss://media.example.test" };
  };
  const gateway: LiveKitRoomGateway = {
    ensureRoom: async () => undefined,
    removeParticipant: async () => undefined,
    publishTutorMessage: async () => undefined,
    healthCheck: async () => assert.fail("no health request was expected"),
    issueParticipantToken: issue(false),
    recoverParticipantToken: issue(true),
  };
  return { gateway, calls };
}

function app(now: () => Date, gateway: LiveKitRoomGateway, overrides: Partial<StudyGroupDeps> = {}) {
  return createStudyGroupService({
    now, repository: studyGroupRepository(), hasCourseAccess: async () => true,
    courseSummary: async () => null, accessibleCourses: async () => [], userProfile: async () => null,
    notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, liveKitGateway: gateway, liveKitProjects: projects,
    tokenLogKey: () => Buffer.alloc(32, 7), ...overrides,
  });
}

async function seed(sessionId: string) {
  await seedGroupAndSession(repo, { sessionId, maxParticipants: 2 });
  await repo.update(store => {
    store.sessions[0].liveKitProjectId = "local";
    store.memberships.push(...["reader", "newcomer", "replacement"].map(userId => ({
      id: sessionId + "-" + userId, groupId: "g-" + sessionId, userId, role: "member" as const,
      joinedAt: TEST_NOW, leftAt: null,
    })));
  }, { session: sessionId });
}

async function read<T>(query: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: requireDatabaseUrl() });
  await client.connect();
  try { return await query(client); } finally { await client.end(); }
}

async function room(sessionId: string) {
  return read(async client => {
    const { rows: [session] } = await client.query<{ status: string; occupancy: number; version: string }>(
      "SELECT status, occupancy, xmin::text AS version FROM live_sessions WHERE id=$1", [sessionId]);
    const { rows: seats } = await client.query<{
      id: string; user_id: string; entered_at: Date; last_seen_at: Date; left_at: Date | null; version: string;
    }>("SELECT id,user_id,entered_at,last_seen_at,left_at,xmin::text AS version FROM study_group_presences WHERE session_id=$1 ORDER BY user_id",
      [sessionId]);
    return { session, seats };
  });
}

const tokenCount = () => read(async client => {
  const { rows: [row] } = await client.query<{ count: number }>("SELECT count(*)::int AS count FROM study_group_token_log");
  return row.count;
});

const person = (sessionId: string, actorUserId: string) => ({ sessionId, actorUserId });
const entry = (sessionId: string, actorUserId: string, offset: number) => ({
  ...person(sessionId, actorUserId), requestedAt: iso(offset),
});

test("two devices share a seat, a late heartbeat cannot shorten it, and expiry requires re-entry", async () => {
  const sessionId = "device-room";
  const unrelated = "other-room";
  await seed(sessionId);
  await seed(unrelated);
  const time = clock();
  const { gateway, calls } = fixtureGateway();
  const firstDevice = app(time.now, gateway);
  const secondDevice = app(time.now, gateway);
  await firstDevice.enterSession(entry(sessionId, "host", 0));
  await firstDevice.enterSession(entry(sessionId, "reader", 0));
  await firstDevice.enterSession(entry(unrelated, "reader", 0));
  await firstDevice.issueToken(person(sessionId, "reader"));
  const other = await room(unrelated);
  const originalId = (await room(sessionId)).seats.find(seat => seat.user_id === "reader")?.id;

  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const delayedRepo = studyGroupRepository();
  const delayedDevice = app(time.now, gateway, { repository: {
    ...delayedRepo,
    renewSeat: async input => {
      captured.resolve();
      await release.promise;
      return delayedRepo.renewSeat(input);
    },
  } });
  time.advanceTo(10_000);
  const late = delayedDevice.heartbeat(person(sessionId, "reader"));
  await Promise.race([captured.promise, late.then(() => assert.fail("heartbeat was not captured"))]);
  try {
    time.advanceTo(20_000);
    assert.deepEqual(await secondDevice.enterSession(entry(sessionId, "reader", 20_000)), { occupancy: 2 });
    await secondDevice.issueToken(person(sessionId, "reader"));
  } finally {
    release.resolve();
    assert.deepEqual(await late, { seated: true });
  }
  const switched = await room(sessionId);
  assert.equal(switched.session.occupancy, 2);
  assert.equal(switched.seats.length, 2);
  const readerSeat = switched.seats.find(seat => seat.user_id === "reader");
  assert.equal(readerSeat?.id, originalId);
  assert.equal(readerSeat?.entered_at.toISOString(), iso(0));
  assert.equal(readerSeat?.last_seen_at.toISOString(), iso(20_000));

  time.advanceTo(29_000);
  assert.deepEqual(await firstDevice.heartbeat(person(sessionId, "host")), { seated: true });
  time.advanceTo(50_000);
  assert.deepEqual(await secondDevice.heartbeat(person(sessionId, "reader")), { seated: false, occupancy: 1, state: "live" });
  const expired = await room(sessionId);
  assert.equal(expired.seats.find(seat => seat.user_id === "reader")?.left_at?.toISOString(), iso(50_000));
  assert.equal(expired.session.occupancy, 1);
  await assert.rejects(secondDevice.issueToken({ ...person(sessionId, "reader"), recovery: true }), { code: "forbidden" });

  time.advanceTo(51_000);
  assert.deepEqual(await secondDevice.enterSession(entry(sessionId, "reader", 51_000)), { occupancy: 2 });
  await secondDevice.issueToken({ ...person(sessionId, "reader"), recovery: true });
  const recovered = await room(sessionId);
  const seat = recovered.seats.find(row => row.user_id === "reader");
  assert.equal(seat?.id, originalId);
  assert.equal(seat?.entered_at.toISOString(), iso(51_000));
  assert.equal(seat?.left_at, null);
  assert.equal(recovered.session.occupancy, 2);
  assert.deepEqual(calls, [false, false, true].map(recovery => ({ room: sessionId, identity: "reader", recovery })));
  assert.equal(await tokenCount(), 3);
  assert.deepEqual(await room(unrelated), other);
});

test("a recovery request cannot sign after its seat expires during course verification", async () => {
  const sessionId = "access-race";
  await seed(sessionId);
  const time = clock();
  const { gateway, calls } = fixtureGateway();
  const next = app(time.now, gateway);
  await next.enterSession(entry(sessionId, "host", 0));
  await next.enterSession(entry(sessionId, "reader", 0));

  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const waiting = app(time.now, gateway, {
    hasCourseAccess: async () => { entered.resolve(); await resume.promise; return true; },
  });
  time.advanceTo(10_000);
  const pending = waiting.issueToken({ ...person(sessionId, "reader"), recovery: true });
  await Promise.race([entered.promise, pending.then(() => assert.fail("course check was not reached"))]);
  try {
    time.advanceTo(25_000);
    await next.heartbeat(person(sessionId, "host"));
    time.advanceTo(30_000);
    assert.deepEqual(await next.enterSession(entry(sessionId, "newcomer", 30_000)), { occupancy: 2 });
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending, { code: "forbidden" });
  assert.equal(calls.length, 0, "no provider signing for a lost seat");
  assert.equal(await tokenCount(), 0);
  assert.deepEqual((await room(sessionId)).seats.filter(row => !row.left_at).map(row => row.user_id), ["host", "newcomer"]);
});

test("a token from the expired lease cannot arrive after the same member re-enters", async () => {
  const sessionId = "signing-race";
  await seed(sessionId);
  const time = clock();
  const { gateway, calls } = fixtureGateway();
  const next = app(time.now, gateway);
  await next.enterSession(entry(sessionId, "reader", 0));

  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const firstDevice = app(time.now, {
    ...gateway,
    recoverParticipantToken: async input => {
      reached.resolve();
      await resume.promise;
      return gateway.recoverParticipantToken!(input);
    },
  });
  time.advanceTo(10_000);
  const pending = firstDevice.issueToken({ ...person(sessionId, "reader"), recovery: true });
  await Promise.race([reached.promise, pending.then(() => assert.fail("provider was not reached"))]);
  try {
    time.advanceTo(31_000);
    assert.deepEqual(await next.enterSession(entry(sessionId, "reader", 31_000)), { occupancy: 1 });
    await next.issueToken({ ...person(sessionId, "reader"), recovery: true });
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending, { code: "forbidden" });
  assert.equal(calls.length, 2, "the late provider response was delivered to the application");
  assert.equal(await tokenCount(), 1);
  const recovered = await room(sessionId);
  assert.equal(recovered.session.occupancy, 1);
  assert.equal(recovered.seats[0].entered_at.toISOString(), iso(31_000));
});

test("an older room read cannot evict a replacement admitted in the same millisecond", async () => {
  const sessionId = "provider-order";
  await seed(sessionId);
  const time = clock();
  const { gateway } = fixtureGateway();
  const other = app(time.now, gateway);
  await other.enterSession(entry(sessionId, "host", 0));
  await other.enterSession(entry(sessionId, "reader", 0));
  time.advanceTo(20_000);
  await other.heartbeat(person(sessionId, "host"));
  time.advanceTo(31_000);
  await other.enterSession(entry(sessionId, "newcomer", 31_000));

  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let reads = 0;
  const restoring = app(time.now, {
    ...gateway,
    listParticipants: async () => {
      if (++reads === 1) { reached.resolve(); await resume.promise; }
      return [{ identity: "host" }, { identity: "reader" }];
    },
  });
  time.advanceTo(32_000);
  const pending = restoring.enterSession(entry(sessionId, "reader", 32_000));
  await Promise.race([reached.promise, pending.then(() => assert.fail("provider read was not reached"))]);
  try {
    await other.leaveSession(person(sessionId, "newcomer"));
    await other.enterSession(entry(sessionId, "replacement", 32_000));
  } finally {
    resume.resolve();
  }
  await assert.rejects(pending, { code: "session_full" });
  const protectedRoom = await room(sessionId);
  assert.equal(protectedRoom.session.occupancy, 2);
  assert.deepEqual(protectedRoom.seats.filter(row => !row.left_at).map(row => row.user_id), ["host", "replacement"]);

  time.advanceTo(37_000);
  assert.deepEqual(await restoring.enterSession(entry(sessionId, "reader", 37_000)), { occupancy: 2 });
  assert.equal(reads, 2);
  const restored = await room(sessionId);
  assert.deepEqual(restored.seats.filter(row => !row.left_at).map(row => row.user_id), ["host", "reader"]);
  assert.equal(restored.seats.find(row => row.user_id === "replacement")?.left_at?.toISOString(), iso(37_000));
});

test("a seated recovery token checks only the caller and target room without loading archives", async () => {
  const sessionId = "keyed-token";
  await seed(sessionId);
  const time = clock();
  const { gateway, calls } = fixtureGateway();
  const service = app(time.now, gateway);
  await service.enterSession(entry(sessionId, "reader", 0));
  const archives = "study_group_meetings, study_group_tutor_requests, study_group_outbox, study_group_reminders";
  await assert.rejects(withoutGroupTables(archives, async () => {
    await repo.read({ session: sessionId });
  }), /unrelated relations/);
  await withoutGroupTables(archives, async () => {
    const token = await service.issueToken({ ...person(sessionId, "reader"), recovery: true });
    assert.equal(token.liveKitUrl, "wss://media.example.test");
  });
  assert.deepEqual(calls, [{ room: sessionId, identity: "reader", recovery: true }]);
  assert.equal(await tokenCount(), 1);
});

test("parallel devices on separate processes take only one seat for the same member", async () => {
  const sessionId = "process-devices";
  await seed(sessionId);
  const { gateway } = fixtureGateway();
  await app(clock().now, gateway).enterSession(entry(sessionId, "host", 0));
  const crossProcess = { mode: "service-enter", env: { LG_IO_SESSION: sessionId, LG_IO_USER: "reader" } };
  const results = await runWorkers([crossProcess, crossProcess]);
  assert.deepEqual(results.map(outcome => {
    const { ok, occupancy } = workerResult<{ ok: boolean; occupancy: number }>(outcome);
    return { ok, occupancy };
  }), [{ ok: true, occupancy: 2 }, { ok: true, occupancy: 2 }]);
  const saved = await room(sessionId);
  assert.equal(saved.session.occupancy, 2);
  assert.deepEqual(saved.seats.map(row => [row.user_id, row.left_at]), [["host", null], ["reader", null]]);
});

test("explicit leave and same-millisecond return invalidate the prior device's pending recovery", async () => {
  const sessionId = "same-time-return";
  await seed(sessionId);
  const time = clock();
  const { gateway } = fixtureGateway();
  const next = app(time.now, gateway);
  await next.enterSession(entry(sessionId, "host", 0));
  await next.enterSession(entry(sessionId, "reader", 0));
  const first = (await room(sessionId)).seats.find(seat => seat.user_id === "reader");
  assert.ok(first);

  const signing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const previous = app(time.now, {
    ...gateway,
    recoverParticipantToken: async input => {
      signing.resolve();
      await resume.promise;
      return gateway.recoverParticipantToken!(input);
    },
  });
  const stale = previous.issueToken({ ...person(sessionId, "reader"), recovery: true });
  await Promise.race([signing.promise, stale.then(() => assert.fail("the first recovery did not reach signing"))]);
  try {
    await next.leaveSession(person(sessionId, "reader"));
    const left = await room(sessionId);
    assert.equal(left.session.status, "live");
    assert.equal(left.session.occupancy, 1);
    assert.equal(left.seats.find(seat => seat.user_id === "reader")?.left_at?.toISOString(), iso(0));
    assert.deepEqual(await next.enterSession(entry(sessionId, "reader", 0)), { occupancy: 2 });
    await next.issueToken({ ...person(sessionId, "reader"), recovery: true });
  } finally {
    resume.resolve();
  }
  await assert.rejects(stale, { code: "forbidden" });
  const renewed = await room(sessionId);
  const reader = renewed.seats.find(seat => seat.user_id === "reader");
  assert.ok(reader);
  assert.equal(reader.id, first.id);
  assert.notEqual(reader.entered_at.toISOString(), first.entered_at.toISOString());
  assert.equal(reader.last_seen_at.toISOString(), iso(0));
  assert.equal(reader.left_at, null);
  assert.equal(renewed.session.occupancy, 2);
  assert.equal(await tokenCount(), 1);
  time.advanceTo(25_000);
  await next.heartbeat(person(sessionId, "host"));
  time.advanceTo(30_000);
  assert.deepEqual(await next.heartbeat(person(sessionId, "reader")), { seated: false, occupancy: 1, state: "live" });
  assert.equal((await room(sessionId)).seats.find(seat => seat.user_id === "reader")?.left_at?.toISOString(), iso(30_000));
});
