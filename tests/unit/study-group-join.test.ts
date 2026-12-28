import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { createStudyGroupRepository } from "../../modules/group-study/repository";
import { createStudyGroupService } from "../../modules/group-study/service";

for (const change of ["cancel", "course"] as const) {
  test("a legacy join cannot apply stale course access after a group " + change, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), "sg-join-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const repository = createStudyGroupRepository(dir);
    const now = "2026-09-19T02:00:00.000Z";
    const course = { id: "old", title: "Course", slug: "course" };
    await repository.update(store => {
      store.groups.push({ id: "group", title: "Group", about: "", hostUserId: "host", courseId: course.id,
        createdAt: now, updatedAt: now, status: "active" });
    });
    const service = createStudyGroupService({
      repository, now: () => new Date(now),
      courseAccess: async () => {
        await repository.update(store => {
          if (change === "cancel") store.groups[0].status = "cancelled";
          else store.groups[0].courseId = "another";
        });
        return { course, allowed: true };
      },
      hasCourseAccess: async () => false, courseSummary: async () => course,
      accessibleCourses: async () => [], userProfile: async () => null, notify: async () => undefined,
      listReminders: async () => [], sendMail: async () => undefined,
      liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null
    });
    await assert.rejects(service.joinGroup({ groupId: "group", actorUserId: "late" }), { code: "not_found" });
    assert.deepEqual((await repository.read()).memberships, []);
  });
}
