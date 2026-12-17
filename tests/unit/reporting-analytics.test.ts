import test from "node:test";
import assert from "node:assert/strict";
import { visitorSummary, courseSummary } from "@/modules/reporting/analytics";

test("bounded analytics reconcile daily and course totals while preserving distinct viewers", async () => {
  const old = { ...process.env };
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-01";
  process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-02";
  let calls = 0;
  const q = async (sql: string) => {
    calls++;
    assert.match(sql, /GROUPING SETS/);
    assert.match(sql, /FROM reporting_daily_visitors/);
    assert.match(sql, /FROM reporting_page_events WHERE NOT in_daily/);
    const visits = /COUNT\(DISTINCT visitor_id\) AS n\b/i.test(sql);
    assert.match(sql, visits ? /WHERE course_id IS NULL/ : /WHERE course_id IS NOT NULL/);
    return { rows: visits
      ? [{ grouping: 1, n: "2" }, { grouping: 0, date: "2026-12-02", n: "2" }]
      : [{ grouping: 3, views: "3", viewers: "2", courses: "2" }, { grouping: 1, date: "2026-12-02", views: "3" }, { grouping: 2, course_id: "c1", views: "2", viewers: "2" }, { grouping: 2, course_id: "c2", views: "1", viewers: "1" }] };
  };
  try {
    const now = new Date("2026-12-03T03:00:00Z");
    const courses = await courseSummary(1, q, now, [{ id: "portal-1", adminCourseId: "c1", title: "Course 1" }, { id: "c2", title: "Course 2" }]);
    assert.equal(calls, 1);
    assert.equal(courses.courses[0].courseName, "Course 1");
    assert.equal(courses.totalViews, 3); assert.equal(courses.uniqueViewers, 2); assert.equal(courses.coursesViewed, 2);
    assert.deepEqual(courses.daily, [{ date: "2026-12-02", views: 3 }]);
    const visitors = await visitorSummary(1, q, now);
    assert.equal(calls, 2);
    assert.equal(visitors.uniqueVisitors, 2);
    const archived = await courseSummary(1, q, now, [{ id: "c1", title: "Course 1" }]);
    assert.equal(archived.totalViews, 3);
    assert.equal(archived.courses[1].courseName, "c2");
    process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "9999-99-99";
    await assert.rejects(() => visitorSummary(1, q, now));
    process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-03";
    await assert.rejects(() => visitorSummary(1, q, now));
    delete process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH;
    await assert.rejects(() => visitorSummary(1, q, now));
    process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-02";
    process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-03";
    await assert.rejects(() => visitorSummary(1, q, now));
  } finally { for (const key of ["REPORTING_ANALYTICS_APPROVED", "REPORTING_ANALYTICS_START_DATE", "REPORTING_ANALYTICS_VERIFIED_THROUGH"]) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; } }
});
