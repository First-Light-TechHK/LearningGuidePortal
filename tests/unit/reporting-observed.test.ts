import assert from "node:assert/strict";
import test from "node:test";
import { reportRead } from "@/repositories/reportingRead";
import { courseSummary, reportSelection, visitorSummary } from "@/modules/reporting/analytics";
import { courseNames } from "@/modules/reporting/courseNames";
import { StudentProblem } from "@/contracts/student-management";
import { recordedOrderSummary } from "@/modules/reporting/orders";
import { hktDayKey } from "@/lib/hktDate";
import { GET as orders } from "@/app/api/integration/reporting/orders/route";

const now = new Date("2026-12-08T01:00:00Z");

test("observed reports explain skipped queries without inventing a zero or a database failure", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const selection = { period: 30, coverage: "observed" } as const;
  const unused = async () => { throw new Error("should not query"); };
  for (const [approved, start, reason] of [
    ["false", "2026-12-01", "ANALYTICS_DISABLED"],
    ["true", "2026-11-31", "ANALYTICS_START_INVALID"],
    ["true", "2026-12-08", "ANALYTICS_OUTSIDE_WINDOW"],
  ]) {
    process.env.REPORTING_ANALYTICS_APPROVED = approved;
    process.env.REPORTING_ANALYTICS_START_DATE = start;
    const courses = await courseSummary(selection, unused, now);
    const visitors = await visitorSummary(selection, unused, now);
    assert.equal(courses.coverageReason, reason);
    assert.equal(visitors.coverageReason, reason);
    assert.equal(courses.totalViews, null);
    assert.equal(visitors.uniqueVisitors, null);
    assert.equal(courses.endDate, "2026-12-07");
    assert.equal(courses.daily.length, 30);
  }
});

test("unconfirmed absence, verified zero, query failure and broken aggregates remain distinct", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-01";
  delete process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH;
  const selection = { period: 7, coverage: "observed" } as const;
  const noViews = async () => ({ rows: [{ grouping: 3, views: "0", viewers: "0", courses: "0" }] });
  const empty = await courseSummary(selection, noViews, now, []);
  assert.equal(empty.coverageReason, "ANALYTICS_NO_VERIFIED_DATA");
  assert.equal(empty.totalViews, null);
  await assert.rejects(courseSummary(7, noViews, now, []), { code: "ANALYTICS_COVERAGE_INCOMPLETE" });
  process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-07";
  const verified = await courseSummary(selection, noViews, now, []);
  assert.equal(verified.totalViews, 0);
  assert.equal(verified.coverageReason, undefined);
  const offline = async () => { throw new Error("private DB detail"); };
  await assert.rejects(courseSummary(selection, offline, now, []), { code: "ANALYTICS_QUERY_FAILED" });
  await assert.rejects(visitorSummary(selection, offline, now), { code: "ANALYTICS_QUERY_FAILED" });
  for (const views of [null, "", -1, "abc", 1]) {
    const broken = async () => ({ rows: [{ grouping: 3, views, viewers: 0, courses: 0 }] });
    await assert.rejects(courseSummary(selection, broken, now, []), { code: "ANALYTICS_INVALID_RESULT" });
  }
});

test("window=through-today is opt-in and only valid with a single observed coverage parameter", () => {
  const pick = (query: string) => reportSelection(7, new Request("https://portal.test/?period=7" + query));
  assert.equal(pick(""), 7);
  assert.deepEqual(pick("&coverage=observed"), { period: 7, coverage: "observed" });
  assert.deepEqual(pick("&coverage=observed&window=through-today"), { period: 7, coverage: "observed", window: "through-today" });
  for (const query of [
    "&window=through-today",
    "&window=completed",
    "&coverage=observed&window=completed",
    "&coverage=observed&window=last",
    "&coverage=observed&coverage=observed&window=through-today",
    "&coverage=observed&window=through-today&window=through-today",
  ]) {
    assert.throws(() => pick(query), (error: unknown) =>
      error instanceof StudentProblem && error.code === "validation_failed" && error.field === "window");
  }
});

test("live summaries pass the as-of cutoff, shorten the daily range and fall back to IDs when names fail", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-05";
  process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-07";
  process.env.STORAGE_BACKEND = "local";
  const selection = reportSelection(7, new Request("https://portal.test/?period=7&coverage=observed&window=through-today"));
  const calls: unknown[][] = [];
  const q = async (sql: string, params: unknown[]) => {
    calls.push(params);
    assert.match(sql, /hk_day BETWEEN \$1::date AND \(\$2::date - 1\)/);
    assert.match(sql, /occurred_at <= \$3::timestamptz/);
    assert.match(sql, /\(NOT in_daily OR occurred_at >= \(\$2::date::timestamp AT TIME ZONE 'Asia\/Hong_Kong'\)\)/);
    assert.match(sql, /GROUPING SETS/);
    if (/COUNT\(DISTINCT visitor_id\) AS n\b/.test(sql)) {
      return { rows: [{ grouping: 1, n: "1" }, { grouping: 0, date: "2026-12-05", n: "1" }] };
    }
    return { rows: [
      { grouping: 3, views: "2", viewers: "1", courses: "1" },
      { grouping: 1, date: "2026-12-05", views: "2" },
      { grouping: 2, course_id: "c1", views: "2", viewers: "1" },
    ] };
  };
  const report = await courseSummary(selection, q, now);
  assert.deepEqual(calls, [["2026-12-05", "2026-12-08", "2026-12-08T01:00:00.000Z"]]);
  assert.equal(report.window, "through-today");
  assert.equal(report.asOf, "2026-12-08T01:00:00.000Z");
  assert.equal(report.startDate, "2026-12-05");
  assert.equal(report.endDate, "2026-12-08");
  assert.equal(report.totalViews, 2);
  assert.deepEqual(report.daily, [
    { date: "2026-12-05", views: 2 }, { date: "2026-12-06", views: 0 },
    { date: "2026-12-07", views: 0 }, { date: "2026-12-08", views: null },
  ]);
  assert.equal(report.courseNamesReason, "COURSE_NAMES_UNAVAILABLE");
  assert.deepEqual(report.courses, [{ courseId: "c1", totalViews: 2, uniqueViewers: 1, courseName: "c1" }]);

  const visits = await visitorSummary(selection, q, now);
  assert.deepEqual(calls[1], ["2026-12-05", "2026-12-08", "2026-12-08T01:00:00.000Z"]);
  assert.equal(visits.uniqueVisitors, 1);
  assert.deepEqual(visits.daily.map((d: { visitors: number | null }) => d.visitors), [null, null, null, 1, 0, 0, null]);
});

test("course name lookups keep a bounded budget and degrade to stable IDs", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.STORAGE_BACKEND = "local";
  assert.deepEqual(await courseNames([], 9_000), { titles: new Map() });
  assert.deepEqual(await courseNames(["course-a", "course-b"], 6_500), { titles: new Map(), reason: "COURSE_NAMES_TIMEOUT" });
  const named = await courseNames(["admin-course"], 6_500, [{ id: "portal-slug", adminCourseId: "admin-course", title: "Readable" }]);
  assert.equal(named.reason, undefined);
  assert.equal(named.titles.get("admin-course"), "Readable");
});

test("incomplete periods show observations, confirmed zeros and gaps only to coverage-aware clients", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-05";
  process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-06";
  const legacy = reportSelection(7, new Request("https://portal.test/?period=7"));
  const observed = reportSelection(7, new Request("https://portal.test/?period=7&coverage=observed"));
  const visitRows = async (_sql: string, params: unknown[]) => {
    assert.deepEqual(params, ["2026-12-05", "2026-12-07"]);
    return { rows: [
      { grouping: 1, n: 1 }, { grouping: 0, date: "2026-12-05", n: 1 }, { grouping: 0, date: "2026-12-07", n: 1 },
    ] };
  };
  await assert.rejects(visitorSummary(legacy, visitRows, now), /coverage unavailable/);
  const visits = await visitorSummary(observed, visitRows, now);
  assert.equal(visits.uniqueVisitors, 1);
  assert.equal(visits.coverageStatus, "unverified");
  assert.deepEqual(visits.daily.map(d => d.visitors), [null, null, null, null, 1, 0, 1]);

  const noViews = async () => ({ rows: [{ grouping: 3, views: 0, viewers: 0, courses: 0 }] });
  const incomplete = await courseSummary(observed, noViews, now, []);
  assert.equal(incomplete.totalViews, null);
  assert.deepEqual(incomplete.daily.map(d => d.views), [null, null, null, null, 0, 0, null]);
  process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-07";
  const partial = await courseSummary(observed, noViews, now, []);
  assert.equal(partial.coverageStatus, "partial");
  assert.equal(partial.totalViews, 0);
  assert.deepEqual(partial.daily.map(d => d.views), [null, null, null, null, 0, 0, 0]);
});

test("the order-hkt payment is reported on the same completed Hong Kong day used for filtering", () => {
  const order = { id: "order-hkt", paymentMode: "stripe", amountMinor: 3900, status: "paid", currency: "usd",
    paidAt: "2026-12-31T18:00:00Z" } as const;
  assert.equal(recordedOrderSummary([order], 1, new Date("2027-01-01T15:59:59.999Z")).recordedOrders, 0);
  const report = recordedOrderSummary([order], 1, new Date("2027-01-01T16:00:00Z"));
  assert.equal(report.daily[0].date, "2027-01-01");
  assert.equal(report.daily[0].date, hktDayKey(order.paidAt));
  assert.equal(report.daily[0].recordedOrders, 1);
  assert.equal(report.recordedAmountMinor, 3900);
});

test("paid order records use the Hong Kong payment day and never stand in for live receipts", () => {
  const order = { id: "sale", paymentMode: "stripe", amountMinor: 9900, status: "paid", currency: "usd",
    paidAt: "2026-12-07T15:59:59.999Z" } as const;
  const report = recordedOrderSummary([
    order, order, { ...order, id: "refunded", status: "refunded", amountMinor: 3900, paidAt: "2026-12-06T16:00:00Z" },
    { ...order, id: "today", paidAt: "2026-12-07T16:00:00Z" },
    { ...order, id: "unknown", paidAt: undefined }, { ...order, id: "demo", paymentMode: "demo" },
    { ...order, id: "failed", status: "failed" }, { ...order, id: "zero", amountMinor: 0 },
    { ...order, id: "trial", kind: "trial_activation" },
  ], 1, now);
  assert.equal(report.recordedOrders, 2);
  assert.equal(report.recordedAmountMinor, 13800);
  assert.equal(report.undatedOrders, 1);
  assert.equal(recordedOrderSummary([], 1, now).recordedAmountMinor, 0);
  assert.throws(() => recordedOrderSummary([order, { ...order, id: "overflow", amountMinor: Number.MAX_SAFE_INTEGER }], 1, now), /unsafe/i);
  assert.deepEqual(report.daily, [{ date: "2026-12-07", recordedOrders: 2, paidOrders: null, netCollectedMinor: null }]);
  assert.equal(report.netCollectedMinor, null);
  assert.equal(report.paidOrders, null);
  assert.throws(() => recordedOrderSummary([order, { ...order, amountMinor: 200 }], 1, now), /Conflicting/);
});

test("today counts each original USD payment once from Hong Kong midnight through the query instant", () => {
  const paid = { id: "midnight", paymentMode: "stripe", amountMinor: 500, status: "paid", currency: "USD",
    paidAt: "2026-12-08T00:00:00+08:00" } as const;
  const earlier = { ...paid, id: "yesterday", amountMinor: 800, paidAt: "2026-12-07T15:59:59.999Z" };
  const report = recordedOrderSummary([
    earlier, paid, paid,
    { ...paid, id: "refunded", status: "refunded", amountMinor: 150, paidAt: now.toISOString() },
    { ...paid, id: "later", paidAt: "2026-12-08T09:00:00.001+08:00" },
    { ...paid, id: "unknown", paidAt: undefined },
    { ...paid, id: "foreign", currency: "HKD" },
    { ...paid, id: "demo", paymentMode: "demo" },
    { ...paid, id: "trial", kind: "trial_activation" },
  ], "today", now);
  assert.equal(report.recordedOrders, 2);
  assert.equal(report.recordedAmountMinor, 650);
  assert.equal(report.undatedOrders, 1);
  assert.equal(report.netCollectedMinor, null);
  assert.deepEqual(report.daily, [{ date: "2026-12-08", recordedOrders: 2, paidOrders: null, netCollectedMinor: null }]);
  assert.throws(() => recordedOrderSummary([paid, { ...paid, amountMinor: 10 }], "today", now), /Conflicting/);
  for (const period of [1, 7, 30] as const) {
    const completed = recordedOrderSummary([earlier, paid], period, now);
    assert.equal(completed.daily.length, period);
    assert.equal(completed.endDate, "2026-12-07");
    assert.equal(completed.recordedAmountMinor, 800);
    assert.equal(Object.hasOwn(completed, "window"), false);
    assert.equal(Object.hasOwn(completed, "asOf"), false);
  }
});

test("USD order reports exclude other currencies and reject missing currencies or bad USD amounts", () => {
  const usd = {
    id: "usd", paymentMode: "stripe", amountMinor: 1935, status: "paid", currency: "usd",
    paidAt: "2026-12-07T01:00:00Z",
  } as const;
  const hkd = { ...usd, id: "hkd", currency: "HKD", amountMinor: 15250 };
  const mixed = recordedOrderSummary([usd, hkd, { ...hkd, id: "unknown-hkd", paidAt: undefined }], 1, now);
  assert.equal(mixed.recordedOrders, 1);
  assert.equal(mixed.recordedAmountMinor, 1935);
  assert.equal(mixed.daily[0].recordedOrders, 1);
  assert.equal(mixed.undatedOrders, 0);

  const foreignOnly = recordedOrderSummary([hkd], 1, now);
  assert.deepEqual(foreignOnly, recordedOrderSummary([], 1, now));
  assert.equal(foreignOnly.currency, "USD");

  for (const invalid of ["", "US1", "ZZZ"]) {
    assert.throws(() => recordedOrderSummary([{ ...usd, currency: invalid }], 1, now), /Invalid order/);
  }
  assert.throws(() => recordedOrderSummary([hkd, { ...usd, amountMinor: -1 }], 1, now), /Invalid order/);
  assert.throws(() => recordedOrderSummary([hkd, usd, { ...usd, amountMinor: 100 }], 1, now), /Conflicting/);
});

test("order records require integration auth, a valid period, USD and an explicit test environment", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.PORTAL_STUDENTS_TOKEN = "reporting-unit-test";
  process.env.APP_ENV = "PROD";
  const request = (query: string, token = true) => new Request("https://portal.test/?" + query,
    { headers: token ? { authorization: "Bearer reporting-unit-test" } : {} });
  assert.equal((await orders(request("", false))).status, 401);
  const today = "period=1&window=through-today";
  assert.equal((await orders(request(today, false))).status, 401);
  for (const query of [
    "period=2", "period=1&period=7", "currency=EUR", "currency=USD&currency=USD",
    "window=through-today", "period=7&window=through-today", "period=30&window=through-today",
    "period=1&window=", "period=1&window=unknown", today + "&window=through-today",
    today + "&period=1", today + "&currency=HKD", today + "&coverage=observed",
  ]) {
    assert.equal((await orders(request(query))).status, 400, query);
  }
  assert.equal((await orders(request(today))).status, 503);
  assert.equal((await orders(request("period=7&coverage=observed"))).status, 503);
  assert.equal((await orders(request("period=7"))).status, 503);
});

test("queued counters stop inside the reporting budget even if a connection never arrives", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-01";
  const selection = { period: 7, coverage: "observed" } as const;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // The pool's 10 s connection timeout exceeds BackOffice's 8 s HTTP timeout.
  const stalled = () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error("late connection")), 10_000));
  const reports = [courseSummary(selection, stalled, now), visitorSummary(selection, stalled, now)];
  const outcomes = reports.map(report => report.then(() => "unexpected success", error => error.code));
  t.mock.timers.tick(6_500);
  await new Promise(resolve => setImmediate(resolve));
  for (const outcome of outcomes) {
    assert.equal(await Promise.race([outcome, "still waiting"]), "ANALYTICS_QUERY_TIMEOUT");
  }
  t.mock.timers.tick(3_500);
});

test("cancelled reporting requests never start counter reads", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-01";
  const selection = { period: 7, coverage: "observed" } as const;
  const signal = AbortSignal.abort();
  let queries = 0;
  const read = async () => { queries++; throw new Error("query started"); };
  await assert.rejects(courseSummary(selection, read, now, undefined, signal));
  await assert.rejects(visitorSummary(selection, read, now, signal));
  assert.equal(queries, 0);
});

test("cancelling an in-flight report stops waiting and propagates the caller's reason", async () => {
  const parent = new AbortController();
  const reason = new Error("request disconnected");
  let active: AbortSignal | undefined;
  const pending = reportRead((_query, signal) => {
    active = signal;
    // The underlying read ignores cancellation. The request still must end.
    return new Promise<never>(() => {});
  }, undefined, parent.signal);
  assert.equal(active?.aborted, false);
  parent.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(active?.reason, reason);
});
