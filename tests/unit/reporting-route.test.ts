import test from "node:test";
import assert from "node:assert/strict";
import { GET as students } from "@/app/api/integration/reporting/students/route";
import { GET as courseViews } from "@/app/api/integration/reporting/course-views/route";

test("report integration rejects missing token and never substitutes local seed data", async () => {
  const oldToken = process.env.PORTAL_STUDENTS_TOKEN;
  const oldStorage = process.env.STORAGE_BACKEND;
  const oldAnalytics = {
    REPORTING_ANALYTICS_APPROVED: process.env.REPORTING_ANALYTICS_APPROVED,
    REPORTING_ANALYTICS_START_DATE: process.env.REPORTING_ANALYTICS_START_DATE,
    REPORTING_ANALYTICS_VERIFIED_THROUGH: process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH,
  };
  process.env.PORTAL_STUDENTS_TOKEN = "test-reporting-token";
  process.env.STORAGE_BACKEND = "local";
  delete process.env.REPORTING_ANALYTICS_APPROVED;
  delete process.env.REPORTING_ANALYTICS_START_DATE;
  delete process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH;
  try {
    const request = (token?: string, period = "7", extra = "") => new Request(`http://localhost/api/integration/reporting/students?period=${period}${extra}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    assert.equal((await students(request())).status, 401);
    assert.equal((await students(request("test-reporting-token", "2"))).status, 400);
    const unavailable = await students(request("test-reporting-token"));
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), {
      code: "reporting_sources_failed", message: "Registration and visitor data are unavailable.",
    });

    const invalid = await students(request("test-reporting-token", "7", "&window=through-today"));
    assert.equal(invalid.status, 400);
    const problem = await invalid.json();
    assert.equal(problem.code, "validation_failed");
    assert.equal(problem.field, "window");
    const invalidViews = await courseViews(request("test-reporting-token", "7", "&window=through-today"));
    assert.equal(invalidViews.status, 400);
    assert.equal((await invalidViews.json()).field, "window");

    const live = await courseViews(request("test-reporting-token", "7", "&coverage=observed&window=through-today"));
    assert.equal(live.status, 200);
    const report = await live.json();
    assert.equal(report.window, "through-today");
    assert.equal(typeof report.asOf, "string");
    assert.equal(report.coverageReason, "ANALYTICS_DISABLED");
    assert.equal(report.totalViews, null);
  } finally {
    if (oldToken === undefined) delete process.env.PORTAL_STUDENTS_TOKEN; else process.env.PORTAL_STUDENTS_TOKEN = oldToken;
    if (oldStorage === undefined) delete process.env.STORAGE_BACKEND; else process.env.STORAGE_BACKEND = oldStorage;
    for (const [key, value] of Object.entries(oldAnalytics)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
