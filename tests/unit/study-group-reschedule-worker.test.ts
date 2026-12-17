import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createStudyGroupRepository } from "../../modules/group-study/repository";
import { coalescedWake } from "../../modules/group-study/rescheduleWorker";
import { createStudyGroupService } from "../../modules/group-study/service";

test("moving a session to 30 seconds from now wakes delivery after commit without waiting for the next tick", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "lg-move-wake-"));
  const now = new Date("2026-12-16T05:00:30Z");
  const repository = createStudyGroupRepository(dir);
  const observed: string[] = [];
  const saved = Promise.withResolvers<void>();
  let wakes = 0;
  const service = createStudyGroupService({
    repository, now: () => now,
    wakeReschedules: () => { wakes++; },
    hasCourseAccess: async () => true,
    courseSummary: async id => ({ id, title: "History", slug: "history" }),
    accessibleCourses: async () => [],
    userProfile: async id => ({ id, displayName: id, email: null, locale: "en-GB" }),
    notify: async input => {
      if (input.catalogue?.deferReminderEmail) {
        observed.push(input.catalogue.templateId);
        await saved.promise;
      }
    },
    sendMail: async () => undefined,
    listReminders: async () => [],
    liveKit: { apiKey: "", apiSecret: "", url: "" }, tokenLogKey: () => null,
  });
  try {
    const group = await service.createGroup({ actorUserId: "host", title: "Morning", courseId: "history", about: "History seminar" });
    const owner = { actorUserId: "host", groupId: group.id };
    const session = await service.scheduleSession({ ...owner, title: "Seminar", startsAt: "2026-12-16T06:00:00Z", durationSeconds: 1800, maxParticipants: 4 });
    const change = { ...owner, sessionId: session.id, startsAt: "2026-12-16T05:01:00.000Z" };
    assert.equal((await service.editSession(change)).startsAt, change.startsAt);
    assert.deepEqual(observed, []);
    assert.equal(wakes, 1, "do not wait for the sweep to notice a committed move");
    await service.editSession(change);
    assert.equal(wakes, 1);
    assert.deepEqual(await repository.listPendingReschedules({ now: now.toISOString(), limit: 1 }), [session.id]);
    saved.resolve();
    await service.dispatchReschedules();
    assert.deepEqual(observed, ["LIVE_SESSION_REMINDER"]);
  } finally {
    saved.resolve();
    await rm(dir, { recursive: true, force: true });
  }
});

test("bursts coalesce, and a move committed during dispatch gets another turn", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let count = 0;
  let failed = 0;
  const wake = coalescedWake(async () => {
    count++;
    if (count === 1) {
      started.resolve();
      await release.promise;
      throw new Error("interrupted scan");
    }
    if (count === 3) finished.resolve();
    return count === 2;
  }, () => { failed++; });
  for (let i = 0; i < 100; i++) wake();
  assert.equal(count, 0);
  await started.promise;
  for (let i = 0; i < 100; i++) wake();
  release.resolve();
  await finished.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(count, 3);
  assert.equal(failed, 1);
});
