import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { StripeOrderSettlement, VerifiedStripeEvent } from "../../contracts/payment";

const start = "2026-01-02T00:00:00.000Z";
const end = "2026-07-02T00:00:00.000Z";
const renewalEnd = "2027-01-02T00:00:00.000Z";
const invoiceId = "in_fixture_positive_renewal";

function invoiceSettlement(id: string, amountMinor: number, paidAt: string): StripeOrderSettlement {
  return { kind: "invoice_payment", mode: "test", chargeId: "ch_" + id, paymentIntentId: "pi_" + id, invoiceId: id, amountMinor, currency: "usd", paidAt, invoiceSettledAt: paidAt };
}

test("a positive invoice waits for verified settlement, repairs historical evidence in place and keeps access idempotent", async t => {
  const before = process.cwd();
  const directory = await mkdtemp(path.join(tmpdir(), "lg-settlement-fixture-"));
  process.chdir(directory);
  const original = { ...process.env };
  Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", STRIPE_SANDBOX: "1" });
  t.after(async () => {
    process.chdir(before);
    process.env = original;
    await rm(directory, { recursive: true, force: true });
  });

  const store = await import("../../services/productStore");
  const user = await store.registerUser({ email: "settlement-fixture@example.test", password: "FixturePassword123!" });
  const { quote } = await store.createQuote(user.id, "epicureanism-pc-6");
  await store.editProductData(data => {
    data.quotes.find(item => item.id === quote.id)!.price = {
      stripePriceId: "price_fixture", lookupKey: "epicureanism-fixture", amountMinor: quote.amountMinor,
      currency: "usd", termMonths: 6,
    };
  });
  const { order } = await store.createPendingStripeOrder(user.id, quote.id);
  const subscriptionId = "sub_fixture_paid";
  await store.applyVerifiedStripeEvent({ id: "evt_initial", type: "checkout.session.completed", action: "checkout",
    orderId: order.id, sessionId: "cs_fixture", subscriptionId, trial: false, periodStart: start, periodEnd: end,
    subscriptionStatus: "active", invoiceId: "in_fixture_initial",
    settlement: invoiceSettlement("in_fixture_initial", order.amountMinor, start) });

  const renewal: VerifiedStripeEvent = { id: "evt_positive_renewal", type: "invoice.paid", action: "invoice",
    invoiceId, subscriptionId, amountMinor: 4900, currency: "usd", status: "paid",
    billingReason: "subscription_cycle", subscriptionStatus: "active", periodStart: end, periodEnd: renewalEnd };
  await assert.rejects(store.applyVerifiedStripeEvent(renewal), /settlement/i);
  let data = await store.readProductAggregate();
  assert.ok(!data.stripeEvents.some(event => event.id === renewal.id));
  assert.ok(!data.orders.some(order => order.stripeInvoiceId === invoiceId));
  assert.equal(data.subscriptions.find(item => item.stripeSubscriptionId === subscriptionId)?.validTo, end);

  const settlement = invoiceSettlement(invoiceId, 4900, end);
  assert.equal((await store.applyVerifiedStripeEvent({ ...renewal, settlement })).duplicate, false);
  data = await store.readProductAggregate();
  const confirmed = data.orders.find(item => item.stripeInvoiceId === invoiceId)!;
  assert.equal(confirmed.status, "paid");
  assert.equal(confirmed.paidAt, end);
  assert.deepEqual(confirmed.settlement, settlement);
  assert.equal(data.stripeEvents.filter(item => item.id === renewal.id).length, 1);
  const notifications = data.notificationLog?.length;
  assert.equal((await store.applyVerifiedStripeEvent(renewal)).duplicate, true);
  await assert.rejects(store.applyVerifiedStripeEvent({ ...renewal, id: "evt_conflicting",
    settlement: { ...settlement, paidAt: start } }), /settlement/i);

  // An older refunded row can still bind the original PI even without canonical evidence.
  await store.editProductData(snapshot => {
    const existing = snapshot.orders.find(item => item.id === confirmed.id)!;
    existing.status = "refunded";
    delete existing.settlement;
    delete existing.paidAt;
  });
  const contestedInvoice = "in_contested_historical_pi";
  await assert.rejects(store.applyVerifiedStripeEvent({ ...renewal, id: "evt_contested_historical_pi", invoiceId: contestedInvoice,
    settlement: { ...settlement, invoiceId: contestedInvoice } as StripeOrderSettlement }), /already assigned/i);
  let afterConflict = await store.readProductAggregate();
  assert.ok(!afterConflict.orders.some(item => item.stripeInvoiceId === contestedInvoice));
  assert.ok(!afterConflict.stripeEvents.some(item => item.id === "evt_contested_historical_pi"));
  assert.equal((await store.applyVerifiedStripeEvent({ ...renewal, settlement })).duplicate, true);
  afterConflict = await store.readProductAggregate();
  assert.equal(afterConflict.orders.find(item => item.id === confirmed.id)?.status, "refunded");
  assert.deepEqual(afterConflict.entitlements, data.entitlements);
  assert.deepEqual(afterConflict.notifications, data.notifications);

  // A different legacy row can lack the normalized PI as well as its evidence.
  await store.editProductData(snapshot => {
    const existing = snapshot.orders.find(item => item.id === confirmed.id)!;
    delete existing.settlement;
    delete existing.paidAt;
    delete existing.stripePaymentIntentId;
  });
  assert.equal((await store.applyVerifiedStripeEvent({ ...renewal, settlement })).duplicate, true);
  data = await store.readProductAggregate();
  assert.deepEqual(data.orders.find(item => item.id === confirmed.id)?.settlement, settlement);
  assert.equal(data.orders.find(item => item.id === confirmed.id)?.stripePaymentIntentId, settlement.paymentIntentId);
  const otherInvoice = "in_duplicate_capture";
  await assert.rejects(store.applyVerifiedStripeEvent({ ...renewal, id: "evt_duplicate_capture", invoiceId: otherInvoice,
    settlement: { ...settlement, invoiceId: otherInvoice } as StripeOrderSettlement }), /already assigned/i);
  assert.ok(!(await store.readProductAggregate()).stripeEvents.some(item => item.id === "evt_duplicate_capture"));
  assert.equal(data.orders.filter(item => item.stripeInvoiceId === invoiceId).length, 1);
  assert.equal(data.notificationLog?.length, notifications);
});
