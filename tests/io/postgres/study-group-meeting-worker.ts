import assert from "node:assert/strict";
import { existsSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createStudyGroupService } from "@/modules/group-study/service";
import { studyGroupNotify } from "@/modules/group-study/runtime";
import { withdrawStudyGroupReminders } from "@/services/productStore";
import { closePool, studyGroupRepository } from "./harness";

async function main() {
  const { LG_IO_BARRIER_DIR, LG_IO_ROLE, LG_IO_MODE, MEETING_NOW, MEETING_SESSION } = process.env;
  assert.ok(LG_IO_BARRIER_DIR && LG_IO_ROLE && MEETING_NOW && MEETING_SESSION);
  const interrupt = LG_IO_MODE === "crash-after-commit";
  writeFileSync(path.join(LG_IO_BARRIER_DIR, LG_IO_ROLE + ".ready"), String(process.pid));
  while (!existsSync(path.join(LG_IO_BARRIER_DIR, "go"))) await pause(5);

  const service = createStudyGroupService({
    repository: studyGroupRepository(), now: () => new Date(MEETING_NOW),
    hasCourseAccess: async () => true, courseSummary: async () => null, accessibleCourses: async () => [],
    userProfile: async () => null, listReminders: async () => [], sendMail: async () => assert.fail("no mail in the move worker"),
    sessionLink: sessionId => "/portal/study-groups/sessions/" + sessionId,
    liveKit: { url: "", apiKey: "", apiSecret: "" }, tokenLogKey: () => null,
    accountActive: userId => interrupt && userId !== "host" ? new Promise<boolean>(() => undefined) : Promise.resolve(true),
    withdrawReminders: async input => { await withdrawStudyGroupReminders(input); },
    notify: async input => {
      await studyGroupNotify(input);
      if (interrupt) {
        writeSync(1, "LG_IO_RESULT " + JSON.stringify({ interrupted: true }) + "\n");
        // Simulate an abrupt local worker exit after the notification write.
        process.exit(0);
      }
    },
  });
  try {
    await service.dispatchReschedules([MEETING_SESSION]);
  } finally {
    await closePool();
  }
  assert.equal(interrupt, false, "notification transaction did not commit before exit");
  writeSync(1, "LG_IO_RESULT " + JSON.stringify({ interrupted: false }) + "\n");
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
