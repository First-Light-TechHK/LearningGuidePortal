import assert from "node:assert/strict";
import test from "node:test";
import { createStudyGroupListRequest, studyGroupListResult } from "../../components/portal/useStudyGroupList";
import type { StudyGroupResponse } from "../../components/portal/studyGroupClient";

function ok(value: string): StudyGroupResponse<string[]> {
  return { ok: true, code: "ok", message: "", data: [value] };
}

function failure(code: string): StudyGroupResponse<string[]> {
  return { ok: false, code, message: "", data: [] };
}

test("Mine and Discover apply while Courses and Reminders are pending", async () => {
  const mine = createStudyGroupListRequest();
  const discover = createStudyGroupListRequest();
  const courses = createStudyGroupListRequest();
  const reminders = createStudyGroupListRequest();
  const slowCourses = Promise.withResolvers<StudyGroupResponse<string[]>>();
  const slowReminders = Promise.withResolvers<StudyGroupResponse<string[]>>();
  const applied: string[] = [];
  const show = ({ data }: StudyGroupResponse<string[]>) => { applied.push(...data); };
  const coursesLoad = courses(() => slowCourses.promise, show);
  const remindersLoad = reminders(() => slowReminders.promise, show);

  await mine(async () => ok("mine"), show);
  await discover(async () => ok("discover"), show);
  assert.deepEqual(applied, ["mine", "discover"]);

  await courses(async () => assert.fail("a poll must skip a busy view"), show, true);
  slowReminders.resolve(ok("reminders"));
  await remindersLoad;
  slowCourses.resolve(ok("courses"));
  await coursesLoad;
  assert.deepEqual(applied, ["mine", "discover", "reminders", "courses"]);
});

test("search and write refreshes can supersede a slow read of their own view", async () => {
  const mine = createStudyGroupListRequest();
  const discover = createStudyGroupListRequest();
  const oldMine = Promise.withResolvers<StudyGroupResponse<string[]>>();
  const oldSearch = Promise.withResolvers<StudyGroupResponse<string[]>>();
  const applied: string[] = [];
  const show = ({ data }: StudyGroupResponse<string[]>) => { applied.push(...data); };
  const minePoll = mine(() => oldMine.promise, show, true);
  const discoverPoll = discover(() => oldSearch.promise, show, true);

  await discover(async () => ok("current query"), show);
  await mine(async () => ok("joined"), show);
  oldMine.resolve(ok("before join"));
  oldSearch.resolve(ok("previous query"));
  await Promise.all([minePoll, discoverPoll]);

  assert.deepEqual(applied, ["current query", "joined"]);
});

test("resource results preserve loaded data on network errors and retire denied access only on success", () => {
  const initial = { data: null, source: null, error: null };
  const loaded = studyGroupListResult(initial, ok("current"), "mine", false);
  assert.deepEqual(studyGroupListResult(initial, failure("network"), "courses", false), {
    data: null, source: null, error: "network"
  });
  assert.strictEqual(studyGroupListResult(loaded, failure("network"), "mine", true), loaded);
  assert.deepEqual(studyGroupListResult(loaded, failure("network"), "mine", false), { ...loaded, error: "network" });
  assert.deepEqual(studyGroupListResult(loaded, failure("network"), "new search", true), { ...loaded, error: "network" });
  assert.deepEqual(studyGroupListResult(loaded, failure("forbidden"), "mine", true), {
    data: null, source: "mine", error: "forbidden"
  });
  const denied = studyGroupListResult(loaded, failure("unauthenticated"), "mine", true);
  assert.equal(denied.data, null);
  assert.strictEqual(studyGroupListResult(denied, failure("network"), "mine", true), denied);
  assert.strictEqual(studyGroupListResult(denied, failure("forbidden"), "mine", true), denied);
  assert.deepEqual(studyGroupListResult(denied, ok("new session"), "mine", false), {
    data: ["new session"], source: "mine", error: null
  });
});
