import test from "node:test";
import assert from "node:assert/strict";
import { registrationReport } from "@/modules/reporting/registrations";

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
});
