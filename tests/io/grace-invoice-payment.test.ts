import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, COURSE_ID, COURSE_PLAN } from "./harness";
import { writeProductData } from "../unit/helpers/my-learning";

test("Pay Now uses only the learner's current unpaid renewal and reconciles an automatic payment", async t => {
  const { restore } = await isolate("lg-grace-invoice-");
  t.after(restore);
  Object.assign(process.env, { STRIPE_SANDBOX: "1", PAYMENT_MODE: "stripe", STRIPE_SECRET_KEY: "sk_test_offline_grace" });
  const store = await import("../../services/productStore");
  const { graceInvoicePayment } = await import("../../services/graceInvoicePayment");
  const stripe = (await import("../../services/stripeClient")).getStripe();
  const data = await store.ensureProductData();
  const start = Math.floor(Date.now() / 1000) - 3600, end = start + 86400;
  const iso = (value: number) => new Date(value * 1000).toISOString();
  const owner = { livemode: false, customer: "cus_grace", currency: "usd" };
  const price = { id: "price_grace", recurring: { interval: "day", interval_count: 1 } };
  const metadata = { app: "learning_guide", environment: "LOCAL", userId: "learner", orderId: "original", planId: COURSE_PLAN, quoteId: "quote" };
  const list = <T>(...items: T[]) => ({ data: items, has_more: false });
  const invoice = { ...owner, id: "in_cycle", object: "invoice", status: "open", amount_paid: 0, amount_remaining: 3900,
    amount_due: 3900, total: 3900, hosted_invoice_url: "https://invoice.stripe.com/i/fixture",
    billing_reason: "subscription_cycle", collection_method: "charge_automatically", status_transitions: { paid_at: start + 60 },
    parent: { subscription_details: { subscription: "sub_grace", metadata } },
    lines: list({ period: { start, end }, pricing: { price_details: { price: price.id } } }) };
  const subscription = { ...owner, id: "sub_grace", metadata, latest_invoice: invoice, status: "past_due",
    items: list({ price, current_period_start: start, current_period_end: end }), cancel_at_period_end: false };
  const order = { userId: "learner", planId: COURSE_PLAN, stripeEnvironment: "LOCAL", paymentMode: "stripe",
    kind: "purchase", amountMinor: 3900, currency: "usd", stripeSubscriptionId: "sub_grace",
    price: { amountMinor: 3900, currency: "usd", termMonths: 6, lookupKey: "grace", stripePriceId: price.id,
      billingPeriod: { interval: "day", intervalCount: 1 } } } as const;
  data.orders = [
    { ...order, id: "original", quoteId: "quote", status: "paid", stripeInvoiceId: "in_first",
      servicePeriodStart: iso(start - 86400), servicePeriodEnd: iso(start), createdAt: iso(start - 86400) },
    { ...order, id: "debt", quoteId: "invoice_in_cycle", status: "failed", stripeInvoiceId: "in_cycle",
      servicePeriodStart: iso(start), servicePeriodEnd: iso(end), createdAt: iso(start) },
  ];
  data.subscriptions = [{ id: "grace", userId: "learner", planId: COURSE_PLAN, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
    state: "grace", source: "purchase", validFrom: iso(start - 86400), validTo: iso(end + 172800), graceEndsAt: iso(end + 172800),
    cancelAtPeriodEnd: false, stripeEnvironment: "LOCAL", stripeGraceInvoiceId: "in_cycle",
    stripeSubscriptionId: "sub_grace", stripeCustomerId: "cus_grace" }];
  data.entitlements = []; data.orderActivities = []; data.stripeEvents = [];
  data.users = [{ id: "learner", email: "grace@example.test", passwordHash: null, nickname: "Learner", locale: "en-GB",
    role: "student", status: "active", emailVerifiedAt: iso(start - 86400), createdAt: iso(start - 86400) }];
  await writeProductData(data);
  const read = t.mock.method(stripe.subscriptions, "retrieve", async () => subscription);
  t.mock.method(stripe.invoices, "retrieve", async () => invoice);
  let status = "requires_payment_method";
  t.mock.method(stripe.invoicePayments, "list", async () => list({ status: invoice.status, amount_paid: invoice.amount_paid,
    currency: "usd", invoice: "in_cycle", payment: { payment_intent: "pi_cycle" } }));
  t.mock.method(stripe.paymentIntents, "retrieve", async () => ({ ...owner, id: "pi_cycle", status, amount_received: invoice.amount_paid,
    latest_charge: { ...owner, payment_intent: "pi_cycle", id: "ch_cycle", paid: true, captured: true, amount: 3900 } }));
  t.mock.method(stripe.refunds, "list", async () => list());
  const pay = () => graceInvoicePayment("learner", "grace");
  await assert.rejects(graceInvoicePayment("other", "grace"), /invalid_request/);
  assert.equal(read.mock.callCount(), 0);
  for (const invalid of [{ id: "in_other" }, { amount_due: 4900 }, { currency: "cny" }, { customer: "cus_other" }, { amount_paid: 100 }]) {
    const previous = { ...invoice };
    Object.assign(invoice, invalid);
    await assert.rejects(pay(), /invalid_request/);
    Object.assign(invoice, previous);
  }
  assert.deepEqual(await pay(), { url: invoice.hosted_invoice_url });
  status = "processing";
  await assert.rejects(pay(), /payment_pending/);
  status = "succeeded";
  Object.assign(invoice, { status: "paid", amount_paid: 3900, amount_remaining: 0 });
  subscription.status = "active";
  assert.deepEqual(await pay(), { settled: true });
  assert.deepEqual(await pay(), { settled: true });
  const result = await store.ensureProductData();
  assert.equal(result.orders.length, 2);
  assert.equal(result.orders.find(item => item.id === "debt")?.status, "paid");
  assert.equal(result.subscriptions[0].state, "active");
  assert.equal(result.subscriptions[0].validTo, iso(end));
});
