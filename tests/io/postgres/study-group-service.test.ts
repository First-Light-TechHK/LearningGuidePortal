// Service-level PostgreSQL proofs (Phase C slice C, design §4.1): the four
// release-gate guarantees exercised through real service instances built from
// tests/io/postgres/workers.ts service modes, two per race, each holding its
// own pool — so only PostgreSQL, the advisory-lock serialization and the
// durable claim/settle/outbox statements can arbitrate.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, test } from "node:test";
import { createStudyGroupService } from "@/modules/group-study/service";
import {
  TEST_NOW,
  closePool,
  countScalar,
  requireDatabaseUrl,
  resetSchema,
  rows,
  runWorkers,
  seatUser,
  seedGroupAndSession,
  seedTutorRequest,
  studyGroupRepository,
  truncateStudyGroupTables,
  workerResult
} from "./harness";

before(async () => {
  requireDatabaseUrl();
  await resetSchema();
});

after(async () => {
  await closePool();
});

beforeEach(async () => {
  await truncateStudyGroupTables();
});

type EnterResult = { role: string; ok: boolean; code: string | null; occupancy?: number };
type DrainResult = { role: string; tutorCalls: number; published: string[]; delivered: string | null };
type StartResult = { role: string; ok: boolean; state?: string; code?: string | null; ensureRoomCalls: string[]; incidents: Array<{ projectId: string | null }> };
type ReminderResult = { role: string; notifications: number; mails: number };

test("one transaction records the moved time and pending notices, reclaimed by one process after restart", async () => {
  const repository = studyGroupRepository();
  const sessionId = "move";
  await seedGroupAndSession(repository, { sessionId, maxParticipants: 4, status: "scheduled" });
  await repository.update((store) => {
    store.memberships.push({ id: "planner", groupId: "g-move", userId: "planner", role: "member", joinedAt: TEST_NOW, leftAt: null });
    store.intents.push({ id: "intent", sessionId, userId: "planner", plannedAt: TEST_NOW, cancelledAt: null });
  });
  const startsAt = new Date(Date.parse(TEST_NOW) + 5 * 60_000).toISOString();
  const service = createStudyGroupService({
    repository,
    now: () => new Date(TEST_NOW),
    hasCourseAccess: async () => true,
    courseSummary: async () => null,
    accessibleCourses: async () => [],
    userProfile: async () => null,
    notify: async () => assert.fail("the request cannot send notifications"),
    listReminders: async () => [],
    sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" },
    tokenLogKey: () => null,
  });
  const move = () => service.editSession({ actorUserId: "host", groupId: "g-move", sessionId, startsAt });
  // An outbox write failure must roll back the new time too. This also
  // checks an existing scheduled row is not treated as pending by default.
  assert.equal((await repository.read()).sessions[0].pendingReschedule, undefined);
  await rows("ALTER TABLE live_sessions ADD CONSTRAINT reject_move CHECK (pending_reschedule IS NULL)");
  try {
    await assert.rejects(move, { code: "23514" });
    assert.equal((await repository.read()).sessions[0].startsAt, TEST_NOW);
  } finally {
    await rows("ALTER TABLE live_sessions DROP CONSTRAINT reject_move");
  }
  await Promise.all([move(), move()]);
  const saved = (await repository.read({ session: sessionId })).sessions[0];
  assert.equal(saved.startsAt, startsAt);
  assert.deepEqual(saved.pendingReschedule?.planned, ["planner"]);
  assert.equal(await countScalar("SELECT count(*) FROM study_group_reminders"), 0);
  await repository.update((store) => {
    const pending = store.sessions[0].pendingReschedule!;
    pending.leaseOwner = "departed";
    pending.availableAt = new Date(Date.parse(TEST_NOW) + 10_000).toISOString();
  }, { session: sessionId });
  await service.dispatchReschedules();
  assert.equal((await repository.read()).sessions[0].pendingReschedule?.leaseOwner, "departed");
  await repository.update((store) => { store.sessions[0].pendingReschedule!.availableAt = TEST_NOW; }, { session: sessionId });
  const results = (await runWorkers([{ mode: "service-reschedules" }, { mode: "service-reschedules" }]))
    .map((outcome) => workerResult<ReminderResult>(outcome));
  assert.equal(results.reduce((sum, result) => sum + result.notifications, 0), 3, "two reminders plus the member's move");
  assert.equal(results.reduce((sum, result) => sum + result.mails, 0), 2);
  await move();
  assert.equal((await repository.read()).sessions[0].pendingReschedule, undefined);
  assert.equal(await countScalar("SELECT count(*) FROM study_group_reminders"), 2);
});

test("a late withdrawal cannot roll back the PostgreSQL product snapshot or recreate a stale notification", async () => {
  const env = { ...process.env };
  try {
    process.env.STORAGE_BACKEND = "postgresql";
    process.env.DATA_S3_BUCKET = "lg-io-unused";
    process.env.APP_ENV = "DEV";
    delete process.env.SMTP_HOST;
    const { ensureSchema } = await import("../../../services/persistence/db");
    await ensureSchema();
    await rows(readFileSync("db/migrations/009_product_payment_keys.sql", "utf8"));
    const { editProductData, readProductData, withdrawStudyGroupReminders } = await import("../../../services/productStore");
    const { emitCatalogueNotification } = await import("../../../services/notifications/service");
    const sessionId = randomUUID();
    const userId = randomUUID();
    const first = new Date(Date.now() - 5_000).toISOString();
    const second = new Date().toISOString();
    const startsAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await editProductData((data) => {
      data.users.push({ id: userId, email: `${userId}@example.test`, nickname: "Planner", locale: "en-GB", status: "active", emailVerifiedAt: second, createdAt: first, passwordHash: null, role: "student" });
    });
    const withdraw = (id: string, sentBefore: string) => withdrawStudyGroupReminders({ sessionIds: [sessionId], sentBefore, move: { id, startsAt } });
    const notify = (moveId: string) => emitCatalogueNotification({
      templateId: "LIVE_SESSION_REMINDER", userId, sessionId, moveId, deferReminderEmail: true,
      eventKey: `live-session-reminder:${sessionId}:${userId}:${moveId}`,
      params: { session_title: "Seminar", group_name: "Study", session_date: startsAt, session_time: startsAt, session_link: "/portal/study-groups/sessions/" + sessionId },
    });
    await withdraw("new", second);
    assert.equal((await notify("new")).created, false, "a move alone does not prove attendance");
    const repository = studyGroupRepository();
    await seedGroupAndSession(repository, { sessionId, maxParticipants: 4, status: "scheduled" });
    await repository.update(store => {
      store.sessions[0].startsAt = startsAt;
      store.memberships.push({ id: "planner", groupId: "g-" + sessionId, userId, role: "member", joinedAt: first, leftAt: null });
      store.intents.push({ id: "intent", sessionId, userId, plannedAt: first, cancelledAt: null, planGeneration: 0 });
    }, { session: sessionId });
    assert.equal((await notify("new")).created, true);
    await withdraw("old", first);
    assert.equal((await notify("old")).created, false);
    const snapshot = await readProductData();
    assert.equal(snapshot.studyGroupMoves?.[sessionId]?.id, "new");
    assert.equal(snapshot.notifications.filter((item) => item.sessionId === sessionId).length, 1);
    const independent = await rows<{ move: string; current: string; frozen: string }>(
      `SELECT f.content::jsonb->'studyGroupMoves'->$1::text->>'id' AS move, d.payload->$1::text->>'id' AS current, n.payload->'params'->>'session_time' AS frozen
       FROM app_files f JOIN orm_rows n ON n.table_name = 'notifications' AND n.payload->>'sessionId' = $1
       JOIN orm_rows d ON d.table_name='doc:studyGroupMoves' AND d.id='studyGroupMoves'
       WHERE f.path = 'learning_guide/product.json'`, [sessionId]);
    assert.deepEqual(independent, [{ move: "new", current: "new", frozen: startsAt }]);
    await withdrawStudyGroupReminders({ sessionIds: [sessionId], userId });
    await withdraw("new", second);
    assert.equal((await readProductData()).notifications.some((row) => row.sessionId === sessionId), false);
    assert.deepEqual((await readProductData()).studyGroupMoves?.[sessionId]?.withdrawnFor, [userId]);
  } finally {
    process.env = env;
  }
});

test("eight processes racing to create for one host and course write one group and one membership", async () => {
  const env = { LG_IO_USER: "race-host", LG_IO_COURSE: "race-course" };
  const results = (await runWorkers(Array.from({ length: 8 }, () => ({ mode: "service-create-group", env }))))
    .map((outcome) => workerResult<{ ok: boolean; groupId?: string; code?: string }>(outcome));
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => result.code === "group_already_exists").length, 7);
  assert.equal(await countScalar("SELECT count(*) FROM study_groups"), 1);
  assert.equal(await countScalar("SELECT count(*) FROM study_group_memberships"), 1);
});

test("concurrent keyed schedules and a late retry share one durable PostgreSQL session", async () => {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId: "schedule-replay", maxParticipants: 4, status: "scheduled" });
  let clock = Date.parse(TEST_NOW);
  const service = () => createStudyGroupService({
    repository: studyGroupRepository(),
    now: () => new Date(clock),
    hasCourseAccess: async () => true,
    courseSummary: async () => null,
    accessibleCourses: async () => [],
    userProfile: async () => null,
    notify: async () => undefined,
    listReminders: async () => [],
    sendMail: async () => undefined,
    liveKit: { url: "wss://livekit.example.test", apiKey: "fixture", apiSecret: "fixture-local-only-not-a-secret" },
    tokenLogKey: () => Buffer.alloc(32, 7),
  });
  const input = {
    actorUserId: "host", groupId: "g-schedule-replay", title: "New meeting",
    clientEventId: "37a137df-7b97-4e92-adeb-efe4423e4633",
    startsAt: new Date(clock + 5 * 60_000).toISOString(), durationSeconds: 1800, maxParticipants: 4, aiTutorEnabled: false,
  };
  const id = (await service().scheduleSession(input)).id;
  const secondary = { ...input, clientEventId: "acd1c819-a720-463e-a5b4-b864a98d040f" };
  const concurrent = await Promise.all([input, secondary, secondary, input].map((request) => service().scheduleSession(request)));
  assert.deepEqual([...new Set(concurrent.map((session) => session.id))], [id]);
  assert.equal(concurrent.some((session) => "scheduleAliases" in session), false);
  const [stored] = await rows<{ schedule_aliases: string[] }>("SELECT schedule_aliases FROM live_sessions WHERE id = $1", [id]);
  assert.equal(stored.schedule_aliases.length, 1);
  assert.notEqual(stored.schedule_aliases[0], secondary.clientEventId);
  clock += 16_000;
  assert.equal((await service().scheduleSession(input)).id, id);
  assert.equal((await service().scheduleSession(secondary)).id, id);
  await assert.rejects(() => service().scheduleSession({ ...secondary, title: "Changed" }), { code: "conflict" });
  await service().cancelSession({ actorUserId: "host", sessionId: id });
  await assert.rejects(() => service().scheduleSession(input), { code: "conflict" });
  await assert.rejects(() => service().scheduleSession(secondary), { code: "conflict" });
  assert.equal(await countScalar("SELECT count(*) FROM live_sessions WHERE title = 'New meeting' AND status = 'removed'"), 1);
  assert.equal(await countScalar("SELECT count(*) FROM live_sessions WHERE title = 'New meeting'"), 1);
});

test("two service instances racing near capacity seat exactly one and the loser is session_full", async () => {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId: "s-enter-race", maxParticipants: 2, status: "live" });
  await seatUser(repository, "s-enter-race", "u-1");
  await repository.update((store) => {
    for (const userId of ["u-2", "u-3"]) {
      store.memberships.push({ id: `m-${userId}`, groupId: "g-s-enter-race", userId, role: "member", joinedAt: TEST_NOW, leftAt: null });
    }
  });
  const results = (await runWorkers([
    { mode: "service-enter", env: { LG_IO_SESSION: "s-enter-race", LG_IO_USER: "u-2" } },
    { mode: "service-enter", env: { LG_IO_SESSION: "s-enter-race", LG_IO_USER: "u-3" } }
  ])).map((outcome) => workerResult<EnterResult>(outcome));

  assert.equal(results.filter((result) => result.ok).length, 1, "exactly one service instance seats");
  assert.equal(results.filter((result) => result.code === "session_full").length, 1, "the loser is session_full");
  assert.equal(results.find((result) => result.ok)?.occupancy, 2, "the grant reports the derived occupancy");
  const winner = results[0].ok ? "u-2" : "u-3";
  const seated = await rows<{ user_id: string }>(
    "SELECT user_id FROM study_group_presences WHERE session_id = 's-enter-race' AND entered_at IS NOT NULL AND left_at IS NULL ORDER BY user_id"
  );
  assert.deepEqual(seated.map((row) => row.user_id), ["u-1", winner].sort());
  assert.equal(await countScalar("SELECT occupancy FROM live_sessions WHERE id = 's-enter-race'"), 2);
});

test("two service drains racing one queued question call the model once and publish once", async () => {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId: "s-drain-race", maxParticipants: 2, status: "live" });
  await seedTutorRequest(repository, { id: "r-race", sessionId: "s-drain-race", text: "What ended in 1933?" });
  const results = (await runWorkers([
    { mode: "service-drain-tutor", env: { LG_IO_SESSION: "s-drain-race" } },
    { mode: "service-drain-tutor", env: { LG_IO_SESSION: "s-drain-race" } }
  ])).map((outcome) => workerResult<DrainResult>(outcome));

  const tutorCalls = results.reduce((total, result) => total + result.tutorCalls, 0);
  assert.equal(tutorCalls, 1, "exactly one worker may run the model call");
  assert.deepEqual(results.flatMap((result) => result.published), ["The republic ended in 1933."], "exactly one publish across both drains");
  assert.equal(results.filter((result) => result.delivered !== null).length, 1, "exactly one worker delivered the reply");
  assert.equal(await countScalar("SELECT count(*) FROM study_group_outbox WHERE session_id = 's-drain-race'"), 1, "exactly one outbox row");
  const outbox = await rows<{ status: string; attempts: number; payload: { text: string; messageId: string; room: string } }>(
    "SELECT status, attempts, payload FROM study_group_outbox WHERE session_id = 's-drain-race'"
  );
  assert.equal(outbox[0].status, "delivered");
  assert.equal(outbox[0].attempts, 1);
  assert.equal(outbox[0].payload.messageId, "r-race");
  assert.equal(outbox[0].payload.room, "s-drain-race");
  assert.equal(outbox[0].payload.text, "The republic ended in 1933.");
  assert.equal(await countScalar("SELECT count(*) FROM study_group_tutor_requests WHERE id = 'r-race' AND status = 'answered'"), 1);
});

test("two service starts racing keep one durable project assignment that a retry reuses", async () => {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId: "s-start-race", maxParticipants: 2, status: "scheduled" });

  // Ambiguous provider failure: both racing starts must pin the same durable
  // assignment instead of advancing to the standby project.
  const raced = (await runWorkers([
    { mode: "service-start", env: { LG_IO_SESSION: "s-start-race", LG_IO_ENSURE_FAIL: "1" } },
    { mode: "service-start", env: { LG_IO_SESSION: "s-start-race", LG_IO_ENSURE_FAIL: "1" } }
  ])).map((outcome) => workerResult<StartResult>(outcome));
  assert.equal(raced.every((result) => !result.ok && result.code === "livekit_temporarily_unavailable"), true, "an ambiguous failure keeps the start temporarily unavailable");
  const assigned = (await rows<{ livekit_project_id: string | null }>("SELECT livekit_project_id FROM live_sessions WHERE id = 's-start-race'"))[0].livekit_project_id;
  assert.ok(assigned, "the durable assignment is written before any provider attempt");
  for (const result of raced) {
    assert.deepEqual(result.ensureRoomCalls, [assigned], "every ensureRoom call references the one stored project");
    assert.equal(result.incidents.length >= 1 && result.incidents.every((incident) => incident.projectId === assigned), true);
  }
  assert.equal(await countScalar("SELECT count(*) FROM study_group_meetings WHERE session_id = 's-start-race'"), 0);
  assert.equal(await countScalar("SELECT count(*) FROM live_sessions WHERE id = 's-start-race' AND status = 'scheduled'"), 1);

  // The retry provisions the SAME project and goes live; the assignment never moves.
  const retried = workerResult<StartResult>((await runWorkers([
    { mode: "service-start", env: { LG_IO_SESSION: "s-start-race" } }
  ]))[0]);
  assert.equal(retried.ok, true);
  assert.equal(retried.state, "live");
  assert.deepEqual(retried.ensureRoomCalls, [assigned], "the retry reuses the pinned project");
  const stored = (await rows<{ livekit_project_id: string | null }>("SELECT livekit_project_id FROM live_sessions WHERE id = 's-start-race'"))[0].livekit_project_id;
  assert.equal(stored, assigned);
  assert.equal(await countScalar("SELECT count(*) FROM study_group_meetings WHERE session_id = 's-start-race'"), 1);
});

test("two service reminder ticks send one notify/mail pair per due audience member", async () => {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId: "s-remind-race", maxParticipants: 2, status: "scheduled" });
  await repository.update((store) => {
    const session = store.sessions.find((item) => item.id === "s-remind-race");
    if (!session) throw new Error("session missing");
    session.startsAt = "2026-10-11T02:05:00.000Z"; // T-5: inside the 10-minute reminder window
    store.memberships.push({ id: "m-remind-u-1", groupId: "g-s-remind-race", userId: "u-1", role: "member", joinedAt: TEST_NOW, leftAt: null });
    store.intents.push({ id: "i-remind-u-1", sessionId: "s-remind-race", userId: "u-1", plannedAt: TEST_NOW, cancelledAt: null });
  });
  const results = (await runWorkers([
    { mode: "service-reminders" },
    { mode: "service-reminders" }
  ])).map((outcome) => workerResult<ReminderResult>(outcome));

  assert.equal(results.reduce((total, result) => total + result.notifications, 0), 2, "one notification per audience member");
  assert.equal(results.reduce((total, result) => total + result.mails, 0), 2, "one email per audience member");
  assert.equal(await countScalar("SELECT count(*) FROM study_group_reminders WHERE session_id = 's-remind-race'"), 2, "one reminder row per audience member");
  assert.equal(await countScalar("SELECT count(DISTINCT user_id) FROM study_group_reminders WHERE session_id = 's-remind-race'"), 2);
});
