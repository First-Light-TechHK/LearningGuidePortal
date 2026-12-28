import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Client } from "pg";
import { createStudyGroupService } from "@/modules/group-study/service";
import { TEST_NOW, closePool, requireDatabaseUrl, resetSchema, seedGroupAndSession, studyGroupRepository } from "./harness";

before(resetSchema);
after(closePool);

test("schedule merges within ten seconds, keeps late aliases and skips room archives", async () => {
  const repository = studyGroupRepository();
  await seedGroupAndSession(repository, { sessionId: "older-session", maxParticipants: 2, status: "scheduled" });
  let clock = Date.parse(TEST_NOW);
  const service = createStudyGroupService({
    repository, now: () => new Date(clock), hasCourseAccess: async () => true, courseSummary: async () => null,
    accessibleCourses: async () => [], userProfile: async () => null,
    notify: async () => undefined, listReminders: async () => [], sendMail: async () => undefined,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
  });
  const input = {
    groupId: "g-older-session", actorUserId: "host", title: "Schedule", durationSeconds: 1200, maxParticipants: 2, aiTutorEnabled: false,
    startsAt: new Date(clock + 20 * 60_000).toISOString(),
  };
  const attempt = (n: string) => `10000000-0000-4000-8000-00000000000${n}`;
  const admin = new Client({ connectionString: requireDatabaseUrl() });
  await admin.connect();
  try {
    await admin.query("BEGIN");
    await admin.query("LOCK TABLE study_group_meetings, study_group_tutor_requests, study_group_outbox IN ACCESS EXCLUSIVE MODE");
    const actions = (async () => {
      const first = await service.scheduleSession({ ...input, clientEventId: attempt("1") });
      clock += 9999;
      assert.equal((await service.scheduleSession({ ...input, clientEventId: attempt("2") })).id, first.id);
      clock += 1;
      const separate = await service.scheduleSession({ ...input, clientEventId: attempt("3") });
      assert.notEqual(separate.id, first.id);
      clock += 60_000;
      assert.equal((await service.scheduleSession({ ...input, clientEventId: attempt("2") })).id, first.id);
      return { first, separate };
    })();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const scheduled = await Promise.race([actions, new Promise<never>((_, reject) => {
      timeout = setTimeout(() => reject(new Error("schedule waited on room archives")), 1500);
    })]).finally(async () => {
      clearTimeout(timeout);
      await admin.query("ROLLBACK");
      await actions.catch(() => undefined);
    });
    await service.cancelSession({ actorUserId: "host", sessionId: scheduled.first.id });
    await assert.rejects(service.scheduleSession({ ...input, clientEventId: attempt("2") }), { code: "conflict" });
    const { rows } = await admin.query("SELECT id, status, cardinality(schedule_aliases) AS aliases FROM live_sessions");
    assert.deepEqual(rows.map(row => [row.id, row.status, row.aliases]).sort(), [
      [scheduled.first.id, "removed", 1], [scheduled.separate.id, "scheduled", 0], ["older-session", "scheduled", 0],
    ].sort());
  } finally {
    await admin.end();
  }
});
