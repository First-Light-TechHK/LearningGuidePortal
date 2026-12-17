import assert from "node:assert/strict";
import { test } from "node:test";
import { projectStudyEvent } from "@/modules/study/progress";
import { defaultData } from "@/services/productDefaults";
import { validateStudyTarget } from "@/modules/study/progress";

const input = {
  courseId: "course", userId: "learner", lessonId: "lesson", contentId: "video1",
  learningMode: "video", seconds: 33, event: "video_progress", clientEventId: "unique-one",
} as const;
const change = {
  input, timestamp: "2026-12-12T01:00:00.000Z", recordId: "record", eventId: "event",
  events: [], lessonSeconds: 120, courseSeconds: 540,
};

test("projection is replayable and retains the other mode's position across upgrades", () => {
  const { event, record } = projectStudyEvent(change);
  const previous = { ...record, knowledgePositions: { text: { lessonId: "lesson", contentId: "p7" } } };
  const next = { ...change, previous, timestamp: "2026-12-12T01:00:04.200Z", events: [
    event, { ...event, event: "open" as const, createdAt: "2026-12-12T01:00:04Z" },
    { ...event, lessonId: "elsewhere", createdAt: "2026-12-12T01:00:04Z" },
  ] };
  const pristine = structuredClone(next);
  const applied = projectStudyEvent(next);
  assert.deepEqual(projectStudyEvent(next), applied);
  assert.deepEqual(next, pristine);
  assert.equal(applied.event.seconds, 4);
  assert.equal(applied.record.totalSeconds, 37);
  assert.deepEqual(applied.record.knowledgePositions, {
    text: { lessonId: "lesson", contentId: "p7" }, video: { lessonId: "lesson", contentId: "video1" },
  });
});

test("invalid or future historical timestamps cannot poison accumulated time", () => {
  const { event, record } = projectStudyEvent(change);
  for (const createdAt of ["bad-date", "2026-12-13T00:00:00Z"]) {
    const next = projectStudyEvent({ ...change, previous: record, events: [{ ...event, createdAt }] });
    assert.equal(next.event.seconds, 0);
    assert.equal(next.record.totalSeconds, record.totalSeconds);
  }
});

test("explicit completion is capped once across both study modes", () => {
  const completed = { ...change, input: { ...input, event: "complete" as const, seconds: 999 } };
  const first = projectStudyEvent(completed);
  assert.equal(first.event.seconds, change.lessonSeconds);
  const second = projectStudyEvent({ ...completed, input: { ...completed.input, learningMode: "text" },
    previous: first.record, events: [first.event, { ...first.event, event: "text_progress" }] });
  assert.equal(second.event.seconds, 0);
  assert.equal(second.record.totalSeconds, change.lessonSeconds);
});

test("preview never authorises completion and cannot be projected as a paid visit", () => {
  const course = defaultData().courses[0];
  const lesson = course.sections[0].lessons[0];
  const target = { courseId: course.id, userId: "learner", lessonId: lesson.id,
    clientEventId: "preview", seconds: 0, event: "open" as const };
  assert.equal(validateStudyTarget(course, target, "preview"), null);
  assert.throws(() => validateStudyTarget(course, { ...target, event: "complete" }, "preview"), /cannot be completed/);
});
