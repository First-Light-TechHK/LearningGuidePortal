import assert from "node:assert/strict";
import test from "node:test";
import { hongKongDate, reportingWindow } from "@/modules/reporting/window";

test("the last live point is always today, including midnight, leap days and year changes", () => {
  for (const instant of ["2026-12-31T15:59:59.999Z", "2026-12-31T16:00:00Z", "2028-02-29T02:30:00Z"]) {
    for (const period of [1, 7, 30] as const) {
      const r = reportingWindow(period, new Date(instant), "through-today");
      assert.equal(r.dates.length, period);
      assert.equal(r.dates.at(-1), r.todayDate);
      assert.equal(r.endDate, r.todayDate);
      assert.equal(r.startDate, r.dates[0]);
    }
  }
});

test("reporting window closes the previous Hong Kong date exactly at local midnight", () => {
  const midnight = Date.parse("2026-12-31T16:00:00.000Z");
  const before = reportingWindow(1, new Date(midnight - 1));
  assert.equal(before.todayDate, "2026-12-31");
  assert.deepEqual(before.dates, ["2026-12-30"]);
  assert.equal(before.todayStart, Date.parse("2026-12-30T16:00:00.000Z"));
  assert.deepEqual(reportingWindow(1, new Date(midnight)), {
    start: before.todayStart,
    todayStart: midnight,
    timeZone: "Asia/Hong_Kong",
    startDate: "2026-12-31",
    endDate: "2026-12-31",
    todayDate: "2027-01-01",
    dates: ["2026-12-31"],
  });
  assert.equal(hongKongDate(midnight - 1), "2026-12-31");
  assert.equal(hongKongDate(midnight), "2027-01-01");
});

test("reporting windows enumerate completed dates across the leap day", () => {
  const now = new Date("2028-03-01T18:30:00+08:00");
  for (const [period, first] of [[1, "2028-02-29"], [7, "2028-02-23"], [30, "2028-01-31"]] as const) {
    const window = reportingWindow(period, now);
    assert.equal(window.dates.length, period);
    assert.equal(window.dates[0], first);
    assert.equal(window.startDate, first);
    assert.equal(window.dates.at(-1), "2028-02-29");
    assert.equal(window.endDate, "2028-02-29");
    assert.equal(window.todayDate, "2028-03-01");
  }
});
