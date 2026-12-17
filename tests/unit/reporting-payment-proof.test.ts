import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { paymentFixture, recordedOrderSummary } from "../fixtures/reportingPayment";
import { checkedPayment } from "@/services/paymentEvidence";

const now = new Date("2026-12-08T01:00:00Z");
const paidAt = "2026-12-07T16:00:00Z";
const previous = { ...process.env };
afterEach(() => { process.env = { ...previous }; });
beforeEach(() => {
  process.env.APP_ENV = "DEV";
});

test("DEV and production select disjoint sources even when the other mode has valid proof", () => {
  for (const env of ["DEV", "SIT", "UAT", "SANDBOX", "PROD", "PPE/PROD", "PRODUCTION"]) {
    process.env.APP_ENV = env;
    const test = paymentFixture("test", 3900, paidAt);
    const live = paymentFixture("live", 9900, paidAt, true);
    const fake = { ...test, id: "fake", paymentEvidence: undefined, livemode: true };
    const result = recordedOrderSummary([test, test, live, fake, { ...fake, id: "demo", paymentMode: "demo" },
      { ...fake, id: "missing", paidAt: undefined }, { ...fake, id: "unpaid", status: "pending" },
      paymentFixture("future", 9300, "2026-12-08T01:00:00.001Z")], 1, now, "through-today");
    const production = ["PROD", "PPE/PROD", "PRODUCTION"].includes(env);
    assert.equal(result.recordedAmountMinor, production ? 9900 : 3900);
    assert.equal(result.recordedOrders, 1);
    assert.equal(result.undatedOrders, 1);
    assert.deepEqual(result.evidence, { mode: production ? "live" : "test",
      demoOrders: 1, otherModeOrders: 1, unverifiedOrders: 1, invalidOrders: 0, undatedDemoOrders: 0 });
    assert.equal(result.netCollectedMinor, null);
    assert.equal(recordedOrderSummary([test, live], 1, now).recordedOrders, 0);
  }
});

test("an order flag, copied proof or edited amount/date/mode cannot create a payment", () => {
  const sale = paymentFixture("a", 3900, paidAt);
  assert.ok(checkedPayment(sale));
  assert.ok(checkedPayment({ ...sale, status: "refunded" }));
  for (const patch of [{ id: "b" }, { stripeLivemode: true }, { userId: "someone" }, { amountMinor: 4900 }, { paidAt: now.toISOString() },
    { paymentEvidence: { ...sale.paymentEvidence!, live: true } }, { stripePaymentIntentId: "pi_different" },
    { paymentEvidence: { ...sale.paymentEvidence!, mac: "0".repeat(64) } }, { paymentEvidence: undefined }]) {
    assert.equal(checkedPayment({ ...sale, ...patch }), undefined);
  }
  process.env.APP_ENV = "PROD";
  assert.equal(checkedPayment(sale), undefined);
  process.env.APP_ENV = "DEV";
  const reimported = JSON.parse(JSON.stringify(sale));
  assert.equal(checkedPayment(reimported), undefined);
  const summary = recordedOrderSummary([reimported], 1, now, "through-today");
  assert.equal(summary.evidence.unverifiedOrders, 1);
  assert.equal(summary.recordedOrders, 0);
});

test("conflicting provider identity is isolated, including outside the selected period", () => {
  const a = paymentFixture("a", 3900, paidAt);
  const b = paymentFixture("b", 3900, "2026-11-01T00:00:00Z", false, "pi_a");
  const c = paymentFixture("c", 9900, now.toISOString());
  for (const rows of [[a,b,c], [c,b,a]]) {
    const result = recordedOrderSummary(rows, 1, now, "through-today");
    assert.equal(result.evidence.invalidOrders, 2);
    assert.equal(result.recordedOrders, 1);
    assert.equal(result.recordedAmountMinor, 9900);
  }
});

test("conflicting order and provider identities quarantine every copy in any sequence", () => {
  const a = paymentFixture("same", 3900, paidAt, false, "pi_1");
  const b = paymentFixture("same", 3900, paidAt, false, "pi_2");
  const c = paymentFixture("third", 3900, paidAt, false, "pi_2");
  for (const rows of [[a,b,c], [a,c,b], [b,a,c], [b,c,a], [c,a,b], [c,b,a]]) {
    const report = recordedOrderSummary(rows, 1, now, "through-today");
    assert.equal(report.recordedOrders, 0);
    assert.equal(report.evidence.invalidOrders, 2);
  }
});
