import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { createStudyGroupService } from "@/modules/group-study/service";
import type { StudyGroupRepository } from "@/modules/group-study/repository";
import { getPool } from "@/services/persistence/db";
import { TEST_NOW, closePool, resetSchema, rows, seatUser, seedGroupAndSession, studyGroupRepository, truncateStudyGroupTables } from "./harness";

before(resetSchema);
beforeEach(truncateStudyGroupTables);
after(closePool);

const repo = studyGroupRepository();

function app(repository: StudyGroupRepository = repo) {
  return createStudyGroupService({
    repository, now: () => new Date(TEST_NOW),
    courseSummary: async () => null, accessibleCourses: async () => [], hasCourseAccess: async () => true,
    userProfile: async () => null, notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
    liveKitGateway: {
      ensureRoom: async () => undefined, removeParticipant: async () => undefined,
      issueParticipantToken: async () => assert.fail("token not needed"), publishTutorMessage: async () => undefined,
      healthCheck: async () => assert.fail("health check not needed"),
      verifyWebhook: async ({ rawBody }) => JSON.parse(rawBody),
    },
  });
}

function event(eventId: string, eventType: string, room: string, createdAt = TEST_NOW) {
  return {
    rawBody: JSON.stringify({
      eventId, eventType, room, createdAt, participantIdentity: "host", participantSid: "fixture-connection", projectId: "fixture",
    }),
    authHeader: null,
  };
}

const receipt = (id: string) => rows(
  "SELECT status, failure_class, processed_at, xmin::text AS version FROM study_group_webhook_receipts WHERE receipt_id=$1", [id]);

test("a late retry of the same received callback cannot write the already settled receipt", async () => {
  await seedGroupAndSession(repo, { sessionId: "callback-race", maxParticipants: 2 });
  await seatUser(repo, "callback-race", "host");
  const beforeRoom = await repo.read({ session: "callback-race" });
  const input = event("racing-duplicate", "participant_left", "callback-race");
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const delayed = app({
    ...repo,
    markWebhookProcessed: async mark => {
      reached.resolve();
      await resume.promise;
      return repo.markWebhookProcessed(mark);
    },
  });
  const original = delayed.handleLiveKitWebhook(input);
  await Promise.race([reached.promise, original.then(() => assert.fail("original callback did not reach settlement"))]);
  let settled: Awaited<ReturnType<typeof receipt>> | undefined;
  try {
    assert.deepEqual(await app().handleLiveKitWebhook(input), { status: "ignored" });
    settled = await receipt("racing-duplicate");
    assert.equal(settled.length, 1);
    assert.equal(settled[0].status, "ignored");
  } finally {
    resume.resolve();
    await original;
  }
  assert.deepEqual(await receipt("racing-duplicate"), settled, "second completion must leave the physical row version intact");
  assert.deepEqual(await repo.read({ session: "callback-race" }), beforeRoom);
  assert.deepEqual(await app().handleLiveKitWebhook(input), { status: "duplicate" });
});

test("stale sweep cannot downgrade a receipt that settled while it waited for the row", async () => {
  await rows(
    "INSERT INTO study_group_webhook_receipts (receipt_id, event_type, received_at, payload) VALUES ($1,$2,$3,'{}'::jsonb)",
    ["stale-race", "room_finished", TEST_NOW]);
  const writer = await getPool().connect();
  let committed = false;
  let observing = true;
  let sweep: Promise<number> | undefined;
  let blocked: Promise<void> | undefined;
  try {
    await writer.query("BEGIN");
    const { rows: [owner] } = await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    await writer.query("UPDATE study_group_webhook_receipts SET status='ignored',processed_at=NOW() WHERE receipt_id='stale-race'");
    sweep = repo.abandonStaleWebhookReceipts({ olderThanSeconds: 300, limit: 4 });
    blocked = (async () => {
      while (observing) {
        const matches = await rows(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))", [owner.pid]);
        if (matches.length) return;
        if (observing) await pause(25);
      }
    })();
    await Promise.race([blocked, sweep]);
    observing = false;
    await blocked;
    await writer.query("COMMIT");
    committed = true;
    assert.equal(await sweep, 0);
    const [settled] = await receipt("stale-race");
    assert.equal(settled.status, "ignored");
    assert.equal(settled.failure_class, null);
  } finally {
    observing = false;
    await blocked?.catch(() => undefined);
    if (!committed) await writer.query("ROLLBACK");
    writer.release();
    await sweep?.catch(() => undefined);
  }
});

test("late provider connection events cannot reopen a room already cancelled by the host", async () => {
  const sessionId = "cancelled-callback";
  await seedGroupAndSession(repo, { sessionId, maxParticipants: 2 });
  await seatUser(repo, sessionId, "host");
  await app().cancelGroup({ groupId: "g-" + sessionId, actorUserId: "host" });
  const beforeRoom = await repo.read({ session: sessionId });
  assert.equal(beforeRoom.sessions[0].status, "completed");
  assert.equal(beforeRoom.presences[0].leftAt, TEST_NOW);
  const service = app();
  assert.deepEqual(await service.handleLiveKitWebhook(event("late-end", "room_finished", sessionId)), { status: "ignored" });
  assert.deepEqual(await service.handleLiveKitWebhook(
    event("old-join", "participant_joined", sessionId, new Date(Date.parse(TEST_NOW) - 60_000).toISOString())), { status: "ignored" });
  assert.equal((await receipt("old-join"))[0].status, "ignored");
  assert.deepEqual(await repo.read({ session: sessionId }), beforeRoom);
});
