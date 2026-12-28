import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { getPool } from "@/services/persistence/db";
import { createStudyGroupService } from "@/modules/group-study/service";
import { TEST_NOW, closePool, resetSchema, seedGroupAndSession, seedTutorRequest, studyGroupRepository } from "./harness";

before(resetSchema);
after(closePool);

test("Mine preserves the card contract across membership, course and session changes", async () => {
  const repository = studyGroupRepository();
  // Same creation times, different join times. Hidden groups also have live sessions.
  for (const sessionId of ["live", "waiting", "left", "cancelled", "other"]) {
    await seedGroupAndSession(repository, { sessionId, maxParticipants: 4, status: sessionId === "waiting" ? "scheduled" : "live" });
  }
  await seedTutorRequest(repository, { id: "question", sessionId: "live", userId: "other-member" });
  const later = new Date(Date.parse(TEST_NOW) + 5000).toISOString();
  await repository.update(store => {
    store.groups.find(g => g.id === "g-waiting")!.courseId = "withdrawn";
    for (const id of ["live", "waiting", "left", "cancelled"]) {
      store.memberships.push({
        id: "membership-" + id, groupId: "g-" + id, userId: "learner", role: "member",
        joinedAt: id === "waiting" ? later : TEST_NOW, leftAt: id === "left" ? later : null
      });
    }
    store.memberships.push({ id: "former", groupId: "g-live", userId: "former", role: "member", joinedAt: TEST_NOW, leftAt: later });
    for (const status of ["completed", "removed"] as const) {
      store.sessions.push({ ...store.sessions.find(s => s.id === "waiting")!, id: status, status });
    }
    store.sessions.push({ ...store.sessions.find(s => s.id === "live")!, id: "another-live" });
  });
  // Keep the same historical members, joined before the group was cancelled.
  await repository.update(store => {
    store.groups.find(g => g.id === "g-cancelled")!.status = "cancelled";
  });
  const service = createStudyGroupService({
    repository, now: () => new Date(TEST_NOW), hasCourseAccess: async () => false,
    courseSummary: async id => id === "course-1" ? { id, title: "Course", slug: "course" } : null,
    accessibleCourses: async () => [], userProfile: async () => null, notify: async () => undefined,
    listReminders: async () => [], sendMail: async () => undefined, liveKit: { url: "", apiKey: "", apiSecret: "" },
    tokenLogKey: () => null
  });
  const card = {
    title: "Study Group", about: "Repository-level persistence proof.", hostUserId: "host",
    status: "active", createdAt: TEST_NOW, updatedAt: TEST_NOW, role: "member"
  };
  assert.deepEqual(await service.listMine("learner"), [
    { ...card, id: "g-waiting", courseId: "withdrawn", memberCount: 2, live: false, courseAvailable: false, courseTitle: "", courseSlug: "" },
    { ...card, id: "g-live", courseId: "course-1", memberCount: 3, live: true, courseAvailable: true, courseTitle: "Course", courseSlug: "course" }
  ]);
  assert.deepEqual(await service.listMine("former"), []);
  const aggregateDiscover = await service.listDiscover({ actorUserId: "learner" });
  assert.deepEqual(aggregateDiscover.map(row => row.id), ["g-left", "g-other"]);
  const lock = await getPool().connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lists: Promise<unknown> | undefined;
  try {
    await lock.query("BEGIN");
    await lock.query("LOCK TABLE study_group_presences, study_group_meetings, study_group_tutor_requests, study_group_outbox IN ACCESS EXCLUSIVE MODE");
    lists = Promise.all([
      service.listMine("learner"),
      service.listDiscover({ actorUserId: "learner", courseId: "course-1", query: "COURSE" }),
      service.listDiscover({ actorUserId: null, courseId: "course-1" }),
      service.listDiscover({ actorUserId: null, courseId: "course-1\0" }),
    ]).then(([mine, discover, guest, impossible]) => {
      assert.deepEqual(mine.map(row => [row.id, row.memberCount, row.live]), [
        ["g-waiting", 2, false], ["g-live", 3, true],
      ]);
      assert.deepEqual(discover, aggregateDiscover);
      assert.deepEqual(guest.map(row => row.id), ["g-left", "g-live", "g-other"]);
      assert.deepEqual(impossible, []);
    });
    await Promise.race([lists, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("group cards waited on unrelated room history")), 1500);
    })]);
  } finally {
    clearTimeout(timer);
    await lock.query("ROLLBACK");
    lock.release();
    await lists?.catch(() => undefined);
  }
  const hosted = await service.listMine("host");
  assert.equal(hosted.length, 4);
  assert.ok(hosted.every(row => row.role === "host"));
  await repository.update(store => {
    for (const session of store.sessions.filter(s => s.groupId === "g-live")) session.status = "completed";
    store.memberships.find(m => m.id === "membership-waiting")!.leftAt = later;
  });
  const remaining = await service.listMine("learner");
  assert.deepEqual(remaining.map(g => [g.id, g.live]), [["g-live", false]]);
});
