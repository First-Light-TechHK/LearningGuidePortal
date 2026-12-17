import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProductSubscription } from "@/contracts/product";
import { decideTrialConversion, isInitialTrialInvoice, type TrialInvoice } from "@/modules/payment/trialConversion";

const now = Date.parse("2026-12-16T03:00:00Z");
const trial: ProductSubscription = {
  id: "local-trial", userId: "buyer", planId: "science", courseId: "science", source: "trial",
  state: "expired", cancelAtPeriodEnd: false, stripeSubscriptionId: "sub_trial", stripeCustomerId: "cus_buyer",
  validFrom: "2026-12-11T01:00:00.000Z", validTo: "2026-12-14T01:00:00.000Z",
};
const invoice: TrialInvoice = {
  subscriptionId: "sub_trial", customerId: "cus_buyer", paymentUserId: "buyer", invoiceId: "in_cycle",
  paymentIntentId: "pi_cycle", livemode: false, billingReason: "subscription_cycle", subscriptionStatus: "active",
  status: "paid", amountMinor: 3900, currency: "usd", paidAt: "2026-12-14T02:00:00.000Z",
  periodStart: trial.validTo, periodEnd: "2027-06-14T01:00:00.000Z",
};
function decide(changes: Partial<TrialInvoice>, local: Partial<ProductSubscription> = {}) {
  return decideTrialConversion({ ...trial, ...local }, { ...invoice, ...changes }, "usd", now);
}

test("trial conversion uses the original service dates even after local trial expiry and delayed delivery", () => {
  for (const state of ["active", "grace", "expired"] as const) {
    const expected = { kind: "convert", periodStart: invoice.periodStart, periodEnd: invoice.periodEnd };
    assert.deepEqual(decide({}, { state }), expected);
    assert.deepEqual(decideTrialConversion({ ...trial, state }, { ...invoice, paymentUserId: undefined }, "usd", now + 3600000), expected);
  }
  assert.equal(decideTrialConversion(trial, invoice, "usd", Date.parse(invoice.periodEnd!)).kind, "ignore");
});

test("a zero trial invoice never bills or revives access even after remote status changes", () => {
  for (const subscriptionStatus of ["trialing", "canceled", "past_due", "active", undefined]) {
    const free = { ...invoice, billingReason: "subscription_create", amountMinor: 0, paymentIntentId: null, subscriptionStatus };
    assert.equal(isInitialTrialInvoice(free), true);
    assert.equal(decide(free).kind, "ignore");
    assert.equal(decide(free, { state: "trial_canceled" }).kind, "ignore");
  }
  assert.equal(isInitialTrialInvoice({ ...invoice, amountMinor: 0 }), false);
  assert.equal(isInitialTrialInvoice({ ...invoice, billingReason: "subscription_create" }), false);
});

test("trial decisions exclude unrelated, cancelled, replaced, stale and non-billable events", () => {
  for (const local of [
    { source: "purchase" }, { state: "trial_canceled" }, { state: "cancel_at_period_end" },
    { cancelAtPeriodEnd: true }, { supersededBy: "next" },
  ] as const) assert.equal(decide({}, local).kind, "ignore", JSON.stringify(local));
  for (const change of [
    { subscriptionStatus: "canceled" }, { subscriptionStatus: "unpaid" }, { subscriptionStatus: "paused" },
    { amountMinor: 0 }, { amountMinor: -1 }, { amountMinor: 0.1 }, { billingReason: "subscription_create" },
    { billingReason: "subscription_update" }, { periodStart: "2026-12-12T01:00:00Z", periodEnd: trial.validTo },
    { subscriptionId: "sub_elsewhere" }, { customerId: "cus_mismatch" }, { paymentUserId: "another-user" },
    { currency: "gbp" }, { status: "void" },
  ]) assert.equal(decide(change).kind, "ignore", JSON.stringify(change));
});

test("unconfirmed trial payments stay retryable without inventing service dates from the latest subscription", () => {
  for (const change of [
    { subscriptionStatus: "past_due" }, { subscriptionStatus: "trialing" }, { subscriptionStatus: undefined },
    { paymentIntentId: null }, { currency: undefined }, { livemode: undefined }, { customerId: undefined },
    { invoiceId: undefined }, { periodStart: undefined }, { periodEnd: "invalid" }, { invoicePeriodVerified: false },
    { periodStart: "2026-12-18T00:00:00Z" }, { paidAt: undefined }, { paidAt: "2026-12-21T00:00:00Z" },
  ]) assert.equal(decide(change).kind, "retry", JSON.stringify(change));
  assert.equal(decide({}, { stripeCustomerId: undefined }).kind, "retry");
});

test("trial invoice and independent receipt must agree when both exist", () => {
  const fact = { live: false, paymentIntentId: "pi_cycle", amountMinor: 3900, currency: "usd", paidAt: invoice.paidAt! };
  assert.equal(decide({ paymentFact: fact }).kind, "convert");
  for (const change of [{ live: true }, { paymentIntentId: "pi_other" }, { amountMinor: 4000 }, { currency: "gbp" },
    { paidAt: "2026-12-14T18:00:00Z" }]) {
    assert.equal(decide({ paymentFact: { ...fact, ...change } }).kind, "ignore", JSON.stringify(change));
  }
});
