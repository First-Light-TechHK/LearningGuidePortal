import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { createStudyGroupService, type StudyGroupDeps } from "@/modules/group-study/service";
import { getPool, schemaIsCurrent } from "@/services/persistence/db";
import { TEST_NOW, closePool, resetSchema, rows, seatUser, seedGroupAndSession, studyGroupRepository } from "./harness";

before(resetSchema);
after(closePool);

const course = { id: "course-1", title: "Course", slug: "course" };
const repository = studyGroupRepository();
const service = (access: NonNullable<StudyGroupDeps["courseAccess"]>, now = TEST_NOW, adapter = repository) => createStudyGroupService({
  repository: adapter, now: () => new Date(now), courseAccess: access,
  courseSummary: async id => id === "removed" ? null : id === "cards" ? { id, title: "Philosophy", slug: id } : course,
  hasCourseAccess: async () => false, courseLessons: async () => [{ id: "lesson", title: "Lesson" }],
  accessibleCourses: async () => [], userProfile: async () => null, notify: async () => undefined,
  listReminders: async () => [], sendMail: async () => undefined, liveKit: { url: "", apiKey: "", apiSecret: "" },
  tokenLogKey: () => null
});

async function withoutRoomHistory(run: () => Promise<void>, outboxOnly = false) {
  const blocked = await getPool().connect();
  await blocked.query("BEGIN");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await blocked.query(outboxOnly ? "LOCK TABLE study_group_outbox IN ACCESS EXCLUSIVE MODE"
      : "LOCK TABLE study_group_tutor_requests, study_group_presences, study_group_reminders IN ACCESS EXCLUSIVE MODE");
    const work = run();
    await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("operation waited on unrelated room data")), 4000);
    })]);
  } finally {
    clearTimeout(timer);
    await blocked.query("ROLLBACK");
    blocked.release();
  }
}

test("joining, retrying and checking roles do not wait on unrelated session history", async () => {
  await seedGroupAndSession(repository, { sessionId: "join", maxParticipants: 2 });
  const input = { groupId: "g-join", actorUserId: "reader" };
  const app = service(async () => ({ course, allowed: true }));
  const retry = service(async () => assert.fail("active members need no new grant"));
  await withoutRoomHistory(async () => {
    const [a, b] = await Promise.all([app.joinGroup(input), app.joinGroup(input)]);
    assert.deepEqual(a, b);
    assert.equal(a.memberCount, 2);
    assert.equal(a.live, true);
    assert.equal(a.role, "member");
    assert.deepEqual(await retry.joinGroup(input), a);
    assert.equal((await retry.joinGroup({ ...input, actorUserId: "host" })).role, "host");
    assert.deepEqual((await app.getGroupLessons(input)).lessons, [{ id: "lesson", title: "Lesson" }]);
    await assert.rejects(app.getGroupTutorStatus(input), { code: "forbidden" });
    await assert.rejects(app.getGroupLessons({ ...input, actorUserId: "visitor" }), { code: "forbidden" });
    const third = await app.joinGroup({ ...input, actorUserId: "third" });
    assert.equal(third.memberCount, 3, "a session's seat limit does not cap membership");
    const cards = await app.listDiscover({ actorUserId: null });
    assert.deepEqual(cards.map(row => [row.id, row.live, row.memberCount]), [["g-join", true, 3]]);
  });
});

test("a former member needs fresh access and rejoins with the original membership id", async () => {
  await seedGroupAndSession(repository, { sessionId: "return", maxParticipants: 2, status: "scheduled" });
  const input = { groupId: "g-return", actorUserId: "returning" };
  const now = new Date(Date.parse(TEST_NOW) + 10_000).toISOString();
  await repository.update(store => { store.memberships.push({ id: "old", groupId: input.groupId,
    userId: input.actorUserId, role: "member", joinedAt: TEST_NOW, leftAt: TEST_NOW }); });
  await assert.rejects(service(async () => ({ course, allowed: false })).joinGroup(input), { code: "course_access_required" });
  await assert.rejects(service(async () => ({ course: null, allowed: false })).joinGroup(input), { code: "course_unavailable" });
  const card = await service(async () => ({ course, allowed: true }), now).joinGroup(input);
  assert.equal(card.live, false);
  assert.equal(card.memberCount, 2);
  const membership = () => rows("SELECT id, role, joined_at, left_at, xmin::text AS stamp FROM study_group_memberships WHERE group_id=$1 AND user_id=$2",
    [input.groupId, input.actorUserId]);
  const before = await membership();
  assert.deepEqual(before.map(r => [r.id, r.role, r.joined_at, r.left_at]), [["old", "member", new Date(now), null]]);
  await service(async () => assert.fail("must not reauthorize active member")).joinGroup(input);
  assert.deepEqual(await membership(), before);
});

test("a cancellation during course verification prevents membership creation", async () => {
  await seedGroupAndSession(repository, { sessionId: "race", maxParticipants: 2 });
  const input = { groupId: "g-race", actorUserId: "late" };
  const app = service(async () => {
    await repository.update(store => { store.groups.find(g => g.id === input.groupId)!.status = "cancelled"; });
    return { course, allowed: true };
  });
  await assert.rejects(app.joinGroup(input), { code: "not_found" });
  assert.deepEqual(await rows("SELECT id FROM study_group_memberships WHERE group_id=$1 AND user_id=$2",
    [input.groupId, input.actorUserId]), []);
});

const allowed = async () => ({ course, allowed: true });

test("cancellation during course verification cannot create a late membership", async () => {
  await seedGroupAndSession(repository, { sessionId: "cancelled", maxParticipants: 2, status: "scheduled" });
  await seedGroupAndSession(repository, { sessionId: "independent", maxParticipants: 2, status: "scheduled" });
  const groupId = "g-cancelled";
  const joined = service(async () => {
    await service(allowed).cancelGroup({ actorUserId: "host", groupId });
    return allowed();
  }).joinGroup({ groupId, actorUserId: "late" });
  await assert.rejects(joined, { code: "not_found" });
  const client = getPool();
  assert.deepEqual((await client.query("SELECT group_id, user_id FROM study_group_memberships WHERE group_id IN ('g-cancelled','g-independent') ORDER BY group_id")).rows, [
    { group_id: groupId, user_id: "host" }, { group_id: "g-independent", user_id: "host" },
  ]);
  assert.deepEqual((await client.query("SELECT id, status FROM live_sessions WHERE id IN ('cancelled','independent') ORDER BY id")).rows, [
    { id: "cancelled", status: "removed" }, { id: "independent", status: "scheduled" },
  ]);
});

test("concurrent joins and an authorized rejoin keep one original membership row", async () => {
  await seedGroupAndSession(repository, { sessionId: "rejoin", maxParticipants: 2, status: "scheduled" });
  const input = { groupId: "g-rejoin", actorUserId: "learner" };
  const [first, repeated] = await Promise.all([service(allowed).joinGroup(input), service(allowed).joinGroup(input)]);
  assert.deepEqual(first, repeated);
  assert.equal(first.memberCount, 2);
  const membership = () => rows("SELECT id, joined_at, left_at, xmin::text AS revision FROM study_group_memberships WHERE group_id=$1 AND user_id=$2",
      [input.groupId, input.actorUserId]);
  const [original] = await membership();
  await service(allowed).leaveGroup(input);
  assert.ok((await membership())[0].left_at);
  await assert.rejects(service(async () => ({ course, allowed: false })).joinGroup(input), { code: "course_access_required" });
  const later = new Date(Date.parse(TEST_NOW) + 1000).toISOString();
  await service(allowed, later).joinGroup(input);
  const current = await membership();
  assert.equal(current.length, 1);
  assert.equal(current[0].id, original.id);
  assert.equal(current[0].left_at, null);
  assert.deepEqual(current[0].joined_at, new Date(later));
  await service(async () => assert.fail("active members do not need a new grant")).joinGroup(input);
  assert.deepEqual(await membership(), current);
});

test("Discover and host cards use group summaries and preserve access, ordering and live counts", async () => {
  const ids = ["alpha", "beta", "former", "inactive", "mine", "unavailable"];
  await repository.update(store => {
    for (const id of ids) {
      const groupId = "card-" + id;
      const createdAt = id === "beta" ? new Date(Date.parse(TEST_NOW) + 1000).toISOString() : TEST_NOW;
      store.groups.push({ id: groupId, title: "Card " + id, about: "Fixture", hostUserId: "host-" + id,
        status: id === "inactive" ? "cancelled" : "active", courseId: id === "unavailable" ? "removed" : "cards",
        createdAt, updatedAt: createdAt });
      store.memberships.push({ id: "owner-" + id, groupId, userId: "host-" + id, role: "host", joinedAt: TEST_NOW, leftAt: null });
      if (id === "former" || id === "mine") store.memberships.push({ id: "member-" + id, groupId, userId: "viewer",
        role: "member", joinedAt: TEST_NOW, leftAt: id === "former" ? TEST_NOW : null });
    }
  });
  const app = service(async () => ({ course, allowed: true }), TEST_NOW,
    { ...repository, read: async () => assert.fail("no aggregate refresh for returning group cards") });
  const results = await app.listDiscover({ actorUserId: "viewer", courseId: "cards", query: " fiXTUre " });
  assert.deepEqual(results.map(r => [r.id, r.memberCount, r.role]), [
    ["card-beta", 1, null], ["card-alpha", 1, null], ["card-former", 1, null]
  ]);
  const publicRows = await app.listDiscover({ actorUserId: null, query: "Card " });
  assert.deepEqual(publicRows.map(r => r.id), ["card-beta", "card-alpha", "card-former", "card-mine"]);
  assert.equal(publicRows.at(-1)?.memberCount, 2);
  const invalidCourse = new URLSearchParams("courseId=cards%00").get("courseId")!;
  assert.deepEqual(await app.listDiscover({ actorUserId: null, courseId: invalidCourse }), []);
  assert.equal((await app.listDiscover({ actorUserId: null, courseId: "cards", query: "philosophy" })).length, 4);
  const created = await app.createGroup({ actorUserId: "author", title: "Original", courseId: course.id });
  assert.equal(created.role, "host");
  assert.equal(created.memberCount, 1);
  await app.joinGroup({ actorUserId: "reader", groupId: created.id });
  const edited = await app.editGroup({ actorUserId: "author", groupId: created.id, title: "Revision" });
  assert.deepEqual(edited, { ...created, title: "Revision", memberCount: 2 });
  await assert.rejects(app.editGroup({ actorUserId: "reader", groupId: created.id, title: "Rejected" }), { code: "forbidden" });
});

test("Discover retains and orders all 101 public cards and moves the joined card to Mine", async () => {
  const courseId = "batch-cards";
  const ids = Array.from({ length: 101 }, (_, i) => "batch-" + i);
  await repository.update(store => {
    for (const [i, id] of ids.entries()) {
      const createdAt = new Date(Date.parse(TEST_NOW) + i * 1000).toISOString();
      store.groups.push({ id, courseId, title: "Batch", about: "Bulk card fixture", hostUserId: "host-" + id,
        status: "active", createdAt, updatedAt: createdAt });
    }
  });
  const app = service(async () => ({ allowed: true, course }));
  const viewer = "batch-reader";
  const publicCards = await app.listDiscover({ actorUserId: null, courseId });
  assert.deepEqual(publicCards.map(row => row.id), ids.toReversed());
  await app.joinGroup({ actorUserId: viewer, groupId: "batch-50" });
  assert.deepEqual((await app.listDiscover({ actorUserId: viewer, courseId })).map(row => row.id),
    ids.toReversed().filter(id => id !== "batch-50"));
  assert.deepEqual((await app.listMine(viewer)).map(row => row.id), ["batch-50"]);
});

test("host changes and learner schedule are independent of room history", async () => {
  const app = service(async () => ({ course, allowed: true }));
  const input = { actorUserId: "card-owner", courseId: course.id, title: "First", about: "Keep this" };
  await seedGroupAndSession(repository, { sessionId: "schedule", maxParticipants: 4 });
  await withoutRoomHistory(async () => {
    const attempts = await Promise.allSettled([app.createGroup(input), app.createGroup(input)]);
    const ok = attempts.find(result => result.status === "fulfilled");
    assert.ok(ok && ok.status === "fulfilled");
    assert.equal(attempts.find(result => result.status === "rejected")?.reason.code, "group_already_exists");
    const groupId = ok.value.id;
    const edit = { actorUserId: input.actorUserId, groupId, title: "Second" };
    assert.deepEqual(await app.editGroup(edit), { ...ok.value, title: edit.title });
    await assert.rejects(app.editGroup({ ...edit, courseId: "another" }), { code: "conflict" });
    await assert.rejects(app.editGroup({ ...edit, actorUserId: "guest" }), { code: "forbidden" });
    await app.joinGroup({ actorUserId: input.actorUserId, groupId: "g-schedule" });
    const plan = await app.learnerSchedule(input.actorUserId);
    assert.deepEqual(plan.groups.map(g => g.id).sort(), [groupId, "g-schedule"].sort());
    assert.deepEqual(plan.memberships.map(m => m.role).sort(), ["host", "member"]);
    assert.deepEqual(plan.sessions, [{ groupId: "g-schedule", startsAt: TEST_NOW, status: "live" }]);
  });
});

test("an older heartbeat arriving late cannot shorten a renewed seat", async () => {
  const sessionId = "lease-order", userId = "host";
  await seedGroupAndSession(repository, { sessionId, maxParticipants: 2 });
  await seatUser(repository, sessionId, userId);
  const at = new Date(Date.parse(TEST_NOW) + 10_000).toISOString();
  const lease = { sessionId, userId, heldSince: new Date(Date.parse(TEST_NOW) - 20_000).toISOString(), startsBy: at };
  assert.equal(await repository.renewSeat({ ...lease, at }), true);
  assert.equal(await repository.renewSeat({ ...lease, at: TEST_NOW }), true);
  // An already-running older instance assigns its captured time verbatim.
  await rows("UPDATE study_group_presences SET last_seen_at=$2 WHERE session_id=$1", [sessionId, TEST_NOW]);
  const [seat] = await rows("SELECT last_seen_at FROM study_group_presences WHERE session_id=$1", [sessionId]);
  assert.deepEqual(seat.last_seen_at, new Date(at));
});

test("group detail, timed reminders and lapsed seats do not touch the delivery archive", async () => {
  const app = service(async () => ({ course, allowed: true }));
  const sessionId = "soon";
  await seedGroupAndSession(repository, { sessionId, maxParticipants: 4, status: "scheduled" });
  await seatUser(repository, sessionId, "host");
  await repository.update(store => {
    store.sessions[0].startsAt = new Date(Date.parse(TEST_NOW) + 600_000).toISOString();
    store.presences[0].enteredAt = new Date(Date.parse(TEST_NOW) - 30_000).toISOString();
  }, { session: sessionId });
  const input = { groupId: "g-soon", actorUserId: "host" };
  await withoutRoomHistory(async () => {
    const visitor = await app.getGroupContent({ ...input, actorUserId: null });
    assert.equal(visitor.sessions, null);
    assert.equal(visitor.memberCount, 1);
    const before = await app.getGroupContent(input);
    assert.equal(before.sessions?.[0].state, "starting_soon");
    await app.dispatchDueRemindersOnRequest();
    await app.dispatchDueReminders();
    assert.deepEqual(await rows("SELECT user_id FROM study_group_reminders WHERE session_id=$1", [sessionId]), [{ user_id: "host" }]);
    assert.deepEqual(await rows("SELECT left_at FROM study_group_presences WHERE session_id=$1", [sessionId]), [{ left_at: new Date(TEST_NOW) }]);
    const plan = { ...input, title: "Next week", startsAt: new Date(Date.parse(TEST_NOW) + 7200_000).toISOString(),
      clientEventId: "37a137df-7b97-4e92-adeb-efe4423e4633", durationSeconds: 1800, maxParticipants: 4, aiTutorEnabled: false };
    const [first, replay] = await Promise.all([app.scheduleSession(plan), app.scheduleSession(plan)]);
    assert.deepEqual(first, replay);
    assert.equal(first.title, plan.title);
    await assert.rejects(app.scheduleSession({ ...plan, actorUserId: "guest" }), { code: "forbidden" });
  }, true);
});

test("a stale writer cannot insert or reactivate a member after cancellation", async () => {
  const sessionId = "cancel-guard", groupId = "g-" + sessionId;
  await seedGroupAndSession(repository, { sessionId, maxParticipants: 2 });
  const app = service(async () => ({ course, allowed: true }));
  const prior = { actorUserId: "former", groupId };
  await app.joinGroup(prior);
  await app.leaveGroup(prior);
  await app.joinGroup({ actorUserId: "retained", groupId });
  await app.cancelGroup({ actorUserId: "host", groupId });
  const blocked = { code: "23514", constraint: "study_group_active_membership" };
  await assert.rejects(rows("INSERT INTO study_group_memberships (id,group_id,user_id,role,joined_at) VALUES ('late',$1,'late','member',$2)", [groupId, TEST_NOW]), blocked);
  await assert.rejects(rows("UPDATE study_group_memberships SET left_at=NULL WHERE group_id=$1 AND user_id='former'", [groupId]), blocked);
  assert.deepEqual(await rows("SELECT user_id,left_at IS NULL AS active FROM study_group_memberships WHERE group_id=$1 ORDER BY user_id", [groupId]), [
    { user_id: "former", active: false }, { user_id: "host", active: true }, { user_id: "retained", active: true }
  ]);
  assert.deepEqual(await app.listMine("retained"), []);
});

test("both rolling-upgrade guards are required, and reapplying 037 repairs them", async () => {
  const ddl = readFileSync("db/migrations/037_study_group_guards.sql", "utf8");
  assert.equal(await schemaIsCurrent(), true);
  for (const command of [
    "DROP TRIGGER study_group_seat_clock ON study_group_presences",
    "ALTER TABLE study_group_memberships DISABLE TRIGGER study_group_member_active"
  ]) {
    await rows(command);
    try {
      assert.equal(await schemaIsCurrent(), false);
    } finally {
      await rows(ddl);
    }
    assert.equal(await schemaIsCurrent(), true);
  }
});
