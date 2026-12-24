import test from "node:test";
import assert from "node:assert/strict";
import { InvalidRegistrationData, registrationReport } from "@/modules/reporting/registrations";

test("counts pending and active accounts in completed Hong Kong days and excludes staff and merged identities", () => {
  const report = registrationReport([
    { id: "a", role: "student", status: "pending", createdAt: "2026-12-01T16:00:00Z" },
    { id: "b", role: "student", status: "active", createdAt: "2026-12-02T15:59:59Z" },
    { id: "c", role: "student", status: "active", createdAt: "2026-12-02T16:00:00Z" },
    { id: "old", role: "student", status: "active", createdAt: "2026-11-01T00:00:00Z" },
    { id: "staff", role: "operator", status: "active", createdAt: "2026-12-02T00:00:00Z" },
    { id: "merged", role: "student", status: "disabled", mergedIntoUserId: "a", createdAt: "2026-12-02T00:00:00Z" }
  ], 1, new Date("2026-12-03T03:00:00Z"));
  assert.equal(report.startDate, "2026-12-02");
  assert.equal(report.endDate, "2026-12-02");
  assert.equal(report.newRegistrations, 2);
  assert.equal(report.todayDate, "2026-12-03");
  assert.equal(report.todayRegistrations, 1);
  assert.equal(report.totalRegisteredStudents, 3);
  assert.deepEqual(report.daily, [{ date: "2026-12-02", visitors: null, registrations: 2, paying: null }]);
  assert.equal(report.uniqueVisitors, null);
  assert.equal(report.newPayingStudents, null);
});

test("seven completed days include year boundary and do not include today", () => {
  const report = registrationReport([], 7, new Date("2027-01-02T00:00:00Z"));
  assert.equal(report.startDate, "2026-12-26");
  assert.equal(report.endDate, "2027-01-01");
  assert.equal(report.daily.length, 7);
  assert.equal(report.todayDate, "2027-01-02");
  assert.equal(report.todayRegistrations, 0);
});

test("Hong Kong midnight starts a new count without changing the completed window", () => {
  const student = (id: string, createdAt: string) => ({ id, status: "active", createdAt });
  const users = [
    student("yesterday", "2026-12-03T15:59:59.999Z"),
    student("midnight", "2026-12-03T16:00:00.000Z"),
    student("midnight", "2026-12-03T16:00:00.000Z"),
    student("now", "2026-12-03T16:00:01.000Z"),
    student("future", "2026-12-03T16:00:01.001Z"),
    { ...student("staff", "2026-12-03T16:00:00.000Z"), role: "operator" },
    { ...student("merged", "2026-12-03T16:00:00.000Z"), mergedIntoUserId: "midnight" },
  ];
  const beforeMidnight = registrationReport(users, 1, new Date("2026-12-03T15:59:59.999Z"));
  assert.equal(beforeMidnight.todayDate, "2026-12-03");
  assert.equal(beforeMidnight.todayRegistrations, 1);
  const atMidnight = registrationReport(users, 1, new Date("2026-12-03T16:00:00.000Z"));
  assert.equal(atMidnight.todayDate, "2026-12-04");
  assert.equal(atMidnight.todayRegistrations, 1);
  const now = new Date("2026-12-03T16:00:01.000Z");
  for (const period of [1, 7, 30] as const) {
    const report = registrationReport(users, period, now);
    assert.equal(report.todayRegistrations, 2);
    assert.equal(report.newRegistrations, 1);
    assert.equal(report.totalRegisteredStudents, 1);
    assert.deepEqual(report.daily, registrationReport(users, period, new Date("2026-12-03T16:00:00.000Z")).daily);
  }
});

test("through-today windows include today once in the daily series and totals", () => {
  const student = (id: string, createdAt: string) => ({ id, status: "active", createdAt });
  const now = new Date("2026-12-04T03:00:00.000Z");
  const users = [
    student("previous", "2026-12-03T15:59:59.999Z"),
    student("midnight", "2026-12-03T16:00:00.000Z"),
    student("now", "2026-12-04T03:00:00.000Z"),
    student("future", "2026-12-04T03:00:00.001Z"),
  ];
  const live = registrationReport(users, 1, now, "through-today");
  assert.equal(live.startDate, "2026-12-04");
  assert.equal(live.endDate, "2026-12-04");
  assert.equal(live.todayDate, "2026-12-04");
  assert.equal(live.todayRegistrations, 2);
  assert.equal(live.newRegistrations, 2);
  assert.equal(live.totalRegisteredStudents, 3);
  assert.deepEqual(live.daily, [{ date: "2026-12-04", visitors: null, registrations: 2, paying: null }]);

  // The completed default keeps today out of the window and the totals.
  const completed = registrationReport(users, 1, now);
  assert.equal(completed.startDate, "2026-12-03");
  assert.equal(completed.endDate, "2026-12-03");
  assert.equal(completed.todayRegistrations, 2);
  assert.equal(completed.newRegistrations, 1);
  assert.equal(completed.totalRegisteredStudents, 1);
  assert.deepEqual(completed.daily, [{ date: "2026-12-03", visitors: null, registrations: 1, paying: null }]);
});

test("invalid registration timestamps are distinguishable from source failures", () => {
  assert.throws(
    () => registrationReport([{ id: "bad", status: "active", createdAt: "not-a-date" }], 1, new Date("2026-12-04T03:00:00.000Z")),
    (error: unknown) => error instanceof InvalidRegistrationData,
  );
});
