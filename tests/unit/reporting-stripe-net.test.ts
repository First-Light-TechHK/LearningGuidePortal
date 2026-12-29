import assert from "node:assert/strict";
import test from "node:test";
import type Stripe from "stripe";
import type { OrderLink } from "@/repositories/reportingOrderLinks";
import { reconcileNet } from "@/modules/reporting/orderNet";
import { recordedOrderSummary } from "@/modules/reporting/orders";
import { stripeReceipts } from "@/modules/reporting/stripeReceipts";
import { reportingWindow, REPORTING_DAY_MS } from "@/modules/reporting/window";

const now = Date.parse("2026-12-29T07:00:00Z");
const start = Date.parse("2026-12-28T16:00:00Z");
const sale: OrderLink = { id: "one", status: "paid", currency: "usd", amountMinor: 3900, paidAt: new Date(start).toISOString(),
  stripePaymentIntentId: "pi_a", stripeEnvironment: "DEV", paymentMode: "stripe" };
const previous: OrderLink = { ...sale, id: "old", stripePaymentIntentId: "pi_b", amountMinor: 6000,
  paidAt: new Date(start - REPORTING_DAY_MS * 35).toISOString() };
function payment(id: string, amount_received: number) {
  return { id, livemode: false, status: "succeeded", currency: "usd", amount_received, latest_charge: "ch_" + id };
}
function event(type: string, item: object, at = start, previous?: string) {
  return { id: "evt_" + type + at, livemode: false, type, created: at / 1000, data: { object: item,
    previous_attributes: previous ? { status: previous } : {} } };
}
function refund(id: string, amount: number, intent = "pi_b", status = "succeeded") {
  return { id, amount, status, payment_intent: intent, charge: "ch_" + intent, currency: "usd", created: start / 1000 - 30 };
}
const paid = event("payment_intent.succeeded", payment("pi_a", 3900));
const partial = refund("re_1", 4000);
const updated = event("refund.updated", partial, start, "pending");
const list = (data: object[], has_more = false) => ({ data, has_more });
function mock(events: object[], extra: object = {}) {
  return {
    events: { list: async () => list(events) },
    paymentIntents: { retrieve: async (id: string) => { assert.equal(id, "pi_b"); return payment(id, 6000); } },
    ...extra,
  } as unknown as Stripe;
}
async function run(orders: OrderLink[], client: Stripe, period: 1 | 7 | 30 | "today" = "today") {
  const date = new Date(now);
  const gross = recordedOrderSummary(orders, period, date);
  const { start: from, todayStart } = reportingWindow(period === "today" ? 1 : period, date,
    period === "today" ? "through-today" : undefined);
  const signal = new AbortController().signal;
  return reconcileNet(gross, { start: from, end: period === "today" ? now + 1 : todayStart }, "DEV",
    stripeReceipts(client, signal, now), signal, async () => orders);
}

test("a prior order refunded at HK midnight reduces today's net once, even with out-of-order and duplicate events", async () => {
  const result = await run([sale, previous], mock([updated, paid, updated,
    event("refund.created", { ...partial, status: "pending" }, start - 30000),
    event("refund.updated", partial, start + 9000)]));
  assert.equal(result.netSource, "stripe_test");
  assert.equal(result.netCollectedMinor, -100);
  assert.deepEqual(result.daily, [{ date: "2026-12-29", recordedOrders: 1, paidOrders: null, netCollectedMinor: -100 }]);
  assert.equal((await run([previous], mock([updated]))).netCollectedMinor, -4000);
});
test("multiple partial refunds, zero, failed, reversed and other currencies stay distinct", async () => {
  const other = refund("re_2", 900, "pi_a");
  const result = await run([sale], mock([paid, event("refund.created", refund("re_a", 3000, "pi_a")),
    event("refund.created", other), event("refund.created", { ...partial, currency: "hkd" }),
    event("refund.created", refund("re_p", 1, "pi_a", "pending")),
    event("refund.created", refund("re_f", 2, "pi_a")),
    event("refund.failed", refund("re_f", 2, "pi_a", "failed"))]));
  assert.equal(result.netCollectedMinor, 0);
  assert.equal((await run([], mock([]))).netCollectedMinor, 0);
});
test("later refunds do not reduce the original day, completed windows do not include today", async () => {
  const day = start - REPORTING_DAY_MS;
  const earlier = { ...sale, paidAt: new Date(day).toISOString() };
  const dayPaid = event("payment_intent.succeeded", payment("pi_a", 3900), day);
  const client = mock([dayPaid, event("refund.created", refund("re_a", 500, "pi_a"), start)]);
  assert.equal((await run([earlier], client, 1)).netCollectedMinor, 3900);
  const week = await run([earlier, previous], mock([dayPaid, event("refund.updated", partial, day - 1000, "pending")]), 7);
  assert.deepEqual(week.daily.map(d => d.netCollectedMinor), [0, 0, 0, 0, 0, -4000, 3900]);
  assert.equal(week.netCollectedMinor, -100);
});
test("read every page and reject incomplete or contradictory evidence", async () => {
  const events = { list: async ({ starting_after }: { starting_after?: string }) => starting_after ? list([updated]) : list([paid], true) };
  assert.equal((await run([sale, previous], mock([], { events }))).netCollectedMinor, -100);
  await assert.rejects(run([], mock([], { events: { list: async () => list([], true) } })));
  await assert.rejects(run([sale], mock([{ ...paid, livemode: true }])));
  await assert.rejects(run([sale], mock([event("payment_intent.succeeded", payment("pi_a", 3800))])));
  await assert.rejects(run([sale, { ...sale, id: "another" }], mock([paid])));
  await assert.rejects(run([{ ...sale, stripeEnvironment: "SIT" }], mock([paid])));
  await assert.rejects(run([previous], mock([updated, event("refund.updated", { ...partial, amount: 3999 }, start, "pending")])));
  await assert.rejects(run([previous], mock([event("refund.created", refund("over", 6001))])));
  await assert.rejects(run([previous], mock([event("refund.created", { ...partial, charge: "wrong" })])));
});
test("30 completed days use independent refund evidence and never guess an older success date", async () => {
  const withHistory = (data: object[]) => ({ refunds: { list: async () => list(data) } });
  const old = { ...partial, created: (start - 30 * REPORTING_DAY_MS) / 1000 };
  await assert.rejects(run([previous], mock([], withHistory([old])), 30));
  assert.equal((await run([], mock([], withHistory([])), 30)).netCollectedMinor, 0);
  const success = event("refund.updated", old, start - 1000, "pending");
  assert.equal((await run([previous], mock([success], withHistory([old])), 30)).netCollectedMinor, -4000);
});
test("subscription checkout resolves its original invoice and rejects ambiguous invoice payments", async () => {
  const checkout = { sessions: { retrieve: async () => ({ id: "cs_a", livemode: false, payment_status: "paid",
    currency: "usd", amount_total: 3900, invoice: "in_a" }) } };
  const row = { invoice: "in_a", livemode: false, amount_paid: 3900, currency: "usd", status: "paid",
    payment: { payment_intent: "pi_a" } };
  const order = { ...sale, stripePaymentIntentId: undefined, stripeCheckoutSessionId: "cs_a" };
  const client = (rows: object[]) => mock([paid], { checkout, invoicePayments: { list: async () => list(rows) } });
  assert.equal((await run([order], client([row]))).netCollectedMinor, 3900);
  await assert.rejects(run([order], client([row, row])));
});
test("a refund recorded on a new order without Stripe success evidence cannot appear as undiminished net", async () => {
  await assert.rejects(run([{ ...sale, refundedAmountMinor: 200 }], mock([paid])));
  await assert.rejects(run([{ ...sale, status: "refunded" }], mock([paid])));
  const earlier = { ...sale, paidAt: new Date(start - REPORTING_DAY_MS).toISOString(), refundedAmountMinor: 3900 };
  const afterClose = event("refund.created", refund("re_next", 3900, "pi_a"), start);
  assert.equal((await run([earlier], mock([paid, afterClose]), 1)).netCollectedMinor, 3900);
});
test("a previous subscription with only a Checkout ID owns its original invoice refund", async () => {
  const order = { ...previous, stripePaymentIntentId: undefined, stripeCheckoutSessionId: "cs_old" };
  const row = { invoice: "in_b", livemode: false, amount_paid: 6000, currency: "usd", status: "paid",
    payment: { payment_intent: "pi_b" } };
  const session = { id: "cs_old", invoice: "in_b", subscription: "sub_a", livemode: false, payment_status: "paid",
    currency: "usd", amount_total: 6000 };
  const client = mock([updated], {
    invoicePayments: { list: async () => list([row]) },
    invoices: { retrieve: async () => ({ id: "in_b", livemode: false, billing_reason: "subscription_create",
      parent: { subscription_details: { subscription: "sub_a" } } }) },
    checkout: { sessions: { retrieve: async () => session, list: async () => list([session]) } },
  });
  const result = await reconcileNet(recordedOrderSummary([], "today", new Date(now)), { start, end: now + 1 },
    "DEV", stripeReceipts(client, AbortSignal.timeout(3000), now), AbortSignal.timeout(3000),
    async scope => scope.checkoutIds?.includes("cs_old") ? [order] : []);
  assert.equal(result.netCollectedMinor, -4000);
});
