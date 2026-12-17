import assert from "node:assert/strict";
import test from "node:test";
import { paymentFixture } from "../fixtures/reportingPayment";
import { courseSummary, reportSelection, visitorSummary } from "@/modules/reporting/analytics";
import { recordedOrderSummary } from "../fixtures/reportingPayment";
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

test("paid order records use the Hong Kong payment day and never stand in for live receipts", t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.APP_ENV = "DEV";
  const order = paymentFixture("sale", 9900, "2026-12-07T15:59:59.999Z");
  const report = recordedOrderSummary([
    order, order, { ...paymentFixture("refunded", 3900, "2026-12-06T16:00:00Z"), status: "refunded" },
    { ...order, id: "today", paidAt: "2026-12-07T16:00:00Z" },
    { ...order, id: "unknown", paidAt: undefined }, { ...order, id: "demo", paymentMode: "demo" },
    { ...order, id: "failed", status: "failed" }, { ...order, id: "zero", amountMinor: 0 },
    { ...order, id: "trial", kind: "trial_activation" },
  ], 1, now);
  assert.equal(report.recordedOrders, 2);
  assert.equal(report.recordedAmountMinor, 13800);
  assert.equal(report.undatedOrders, 1);
  assert.equal(recordedOrderSummary([], 1, now).recordedAmountMinor, 0);
  assert.throws(() => recordedOrderSummary([order, paymentFixture("overflow", Number.MAX_SAFE_INTEGER, order.paidAt!)], 1, now), /unsafe/i);
  assert.deepEqual(report.daily, [{ date: "2026-12-07", recordedOrders: 2, paidOrders: null, netCollectedMinor: null }]);
  assert.equal(report.netCollectedMinor, null);
  assert.equal(report.paidOrders, null);
  assert.equal(recordedOrderSummary([order, { ...order, amountMinor: 200 }], 1, now).evidence.invalidOrders, 1);
});

test("USD reports ignore foreign currencies and isolate invalid records", t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.APP_ENV = "DEV";
  const usd = paymentFixture("usd", 1935, "2026-12-07T01:00:00Z");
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
    assert.equal(recordedOrderSummary([{ ...usd, currency: invalid }], 1, now).evidence.invalidOrders, 1);
  }
  assert.equal(recordedOrderSummary([hkd, { ...usd, amountMinor: -1 }], 1, now).evidence.invalidOrders, 1);
  assert.equal(recordedOrderSummary([hkd, usd, { ...usd, amountMinor: 100 }], 1, now).recordedOrders, 0);
});

test("order records require integration auth, a valid period, USD and an explicit test environment", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.PORTAL_STUDENTS_TOKEN = "reporting-unit-test";
  process.env.APP_ENV = "PROD";
  const request = (query: string, token = true) => new Request("https://portal.test/?" + query,
    { headers: token ? { authorization: "Bearer reporting-unit-test" } : {} });
  assert.equal((await orders(request("", false))).status, 401);
  for (const query of ["period=2", "period=1&period=7", "currency=EUR", "currency=USD&currency=USD", "evidence=raw", "evidence=verified&evidence=verified", "window=last", "window=completed&window=through-today"]) {
    assert.equal((await orders(request(query))).status, 400);
  }
  assert.equal((await orders(request("period=7"))).status, 503);
});
