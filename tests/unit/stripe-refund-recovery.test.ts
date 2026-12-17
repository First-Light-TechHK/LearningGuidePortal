import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type Stripe from "stripe";
import { writeProductData } from "./helpers/my-learning";

const cwd = process.cwd(), env = { ...process.env };
const start = Math.floor(Date.now() / 1000) - 1800, end = start + 180 * 86400;
const iso = (time: number) => new Date(time * 1000).toISOString();
const userId = "learner", customer = "cus_upgrade", currency = "usd", amount = 3000;
const metadata = { app: "learning_guide", kind: "upgrade_credit", orderId: "upgrade", quoteId: "quote",
  planId: "everything-pc-6", userId, source_order_id: "original", source_subscription_id: "sub_old" };
const price = { id: "price_all" };
const sub = { id: "sub_new", metadata, customer, status: "active", livemode: false, items: { data: [{ price,
  current_period_start: start, current_period_end: end }] } };
const invoice = { id: "in_upgrade", customer, subscription: sub.id, amount_paid: amount, currency, status: "paid",
  livemode: false, billing_reason: "subscription_create", status_transitions: { paid_at: start }, subtotal: 9900, total: amount,
  total_discount_amounts: [{ amount: 6900 }], discounts: [{ source: { coupon: "discount" } }],
  lines: { has_more: false, data: [{ period: { start, end }, pricing: { price_details: { price: price.id } } }] } };
const session = { id: "cs_upgrade", metadata, customer, mode: "subscription", subscription: sub.id, invoice: invoice.id,
  currency, livemode: false, status: "complete", payment_status: "paid", amount_subtotal: 9900, amount_total: amount,
  total_details: { amount_tax: 0, amount_shipping: 0, amount_discount: 6900 },
  discounts: [{ coupon: "discount" }], line_items: { has_more: false, data: [{ quantity: 1, price }] } };
const intent = { id: "pi_upgrade", customer, livemode: false, status: "succeeded", amount_received: amount, currency };
const payment = { invoice: invoice.id, payment: { type: "payment_intent", payment_intent: intent.id },
  status: "paid", status_transitions: { paid_at: start }, amount_paid: amount, currency, livemode: false };
const charge = { id: "ch_upgrade", customer, livemode: false, payment_intent: intent.id, amount, currency };
const refund = { id: "re_upgrade", charge: charge.id, payment_intent: intent.id, amount, currency, status: "succeeded" };

let directory: string, visible: boolean;
let store: typeof import("../../services/productStore");
let webhook: typeof import("../../app/api/payment/webhook/route");
let stripe: Stripe;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-refund-recovery-"));
  process.chdir(directory);
  Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1",
    STRIPE_SECRET_KEY: "sk_test_mock", STRIPE_WEBHOOK_SECRET: "whsec_mock", PORTAL_ORDERS_TOKEN: "" });
  store = await import("../../services/productStore");
  webhook = await import("../../app/api/payment/webhook/route");
  stripe = (await import("../../services/stripeClient")).getStripe();
});
after(async () => {
  process.chdir(cwd);
  process.env = env;
  if (directory && path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
});

function provider() {
  Object.assign(stripe.checkout.sessions, { retrieve: async () => session });
  Object.assign(stripe.subscriptions, { retrieve: async (id: string) => id === sub.id ? sub : { ...sub, id, status: "canceled" },
    cancel: async () => { throw new Error("Unexpected cancellation"); } });
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  Object.assign(stripe.paymentIntents, { retrieve: async (id: string) => id === intent.id ? intent : null });
  Object.assign(stripe.charges, { retrieve: async () => charge });
  Object.assign(stripe.refunds, { retrieve: async () => refund, list: async () => ({ data: [refund], has_more: false }) });
  Object.assign(stripe.invoicePayments, { list: async (params: Stripe.InvoicePaymentListParams) => {
    const match = params.invoice === invoice.id || (params.payment?.type === "payment_intent" && params.payment.payment_intent === intent.id);
    return { data: visible && match ? [payment] : [], has_more: false };
  } });
}

beforeEach(async () => {
  visible = false;
  provider();
  const data = await store.ensureProductData();
  const old = { userId, planId: "european-humanities-pc-6", courseId: "*", scope: "category", scopeId: "European Humanities",
    device: "pc", source: "purchase", validFrom: iso(start - 86400), validTo: iso(end) } as const;
  data.users = [{ id: userId, email: "refund@example.test", passwordHash: null, nickname: "Refund", role: "student",
    locale: "en-GB", status: "active", emailVerifiedAt: old.validFrom, createdAt: old.validFrom }];
  data.orders = [
    { id: metadata.orderId, userId, quoteId: metadata.quoteId, planId: metadata.planId, kind: "upgrade", status: "pending",
      paymentMode: "stripe", amountMinor: amount, currency, sourceSubscriptionId: "s0", createdAt: iso(start),
      stripeCheckoutSessionId: session.id, price: { stripePriceId: price.id, amountMinor: 9900, termMonths: 6, currency, lookupKey: "all" },
      upgradeCredit: { strategy: "new_subscription_credit", customerId: customer, sourceOrderId: metadata.source_order_id,
        sourceStripeSubscriptionId: metadata.source_subscription_id, sourcePriceId: "price_old", sourcePeriodEnd: end,
        couponId: "discount", productId: "prod", listAmountMinor: 9900, creditMinor: 6900, amountDueMinor: amount } },
    { id: metadata.source_order_id, userId, planId: old.planId, quoteId: "q0", kind: "purchase", status: "paid",
      paymentMode: "stripe", amountMinor: 6900, currency, createdAt: old.validFrom, stripeSubscriptionId: metadata.source_subscription_id,
      stripeCheckoutSessionId: "cs_old", servicePeriodStart: old.validFrom, servicePeriodEnd: old.validTo },
  ];
  data.subscriptions = [{ ...old, id: "s0", state: "active", cancelAtPeriodEnd: false, stripeCustomerId: customer,
    stripeSubscriptionId: metadata.source_subscription_id }];
  data.entitlements = [{ ...old, id: "e0", subscriptionId: "s0", state: "active", sourceOrderId: metadata.source_order_id }];
  data.stripeEvents = [];
  data.orderActivities = [];
  await writeProductData(data);
});

async function deliver(id = "evt_refund", type = "refund.updated", object: object = refund) {
  const payload = JSON.stringify({ id, type, object: "event", created: start + 1, livemode: false, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_mock" });
  const result = await webhook.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload,
    headers: { "stripe-signature": signature } }));
  return result.status;
}
const checkout = () => deliver("evt_checkout", "checkout.session.completed", session);
async function payBeforeLinkIsVisible() {
  assert.equal(await checkout(), 200);
  const { orders } = await store.readProductData();
  assert.equal(orders[0].status, "paid");
  assert.ok(!orders[0].stripePaymentIntentId && !orders[0].paymentEvidence);
  visible = true;
}

test("a delayed paid invoice link repairs the original signed upgrade delivery without granting twice", async () => {
  let checkoutReads = 0;
  Object.assign(stripe.checkout.sessions, { retrieve: async () => { checkoutReads++; return session; } });
  await payBeforeLinkIsVisible();
  const { entitlements, subscriptions } = await store.readProductData();
  assert.equal(await checkout(), 200);
  assert.equal(checkoutReads, 2, "one server-side Checkout observation per delivery");
  const data = await store.readProductData();
  assert.equal(data.orders[0].stripePaymentIntentId, intent.id);
  assert.equal(data.orders[0].paymentEvidence?.paymentIntentId, intent.id);
  assert.deepEqual(data.entitlements, entitlements);
  assert.deepEqual(data.subscriptions, subscriptions);
  assert.equal(data.stripeEvents.filter(event => event.id === "evt_checkout").length, 1);
});

test("automatic refund finds its invoice before Checkout replay and revokes once despite duplicate and late events", async () => {
  await payBeforeLinkIsVisible();
  assert.equal(await deliver(), 200);
  assert.equal(await deliver(), 200);
  assert.equal(await deliver("evt_charge", "charge.refunded", charge), 200);
  assert.equal(await checkout(), 200);
  const data = await store.readProductData();
  assert.equal(data.orders[0].status, "refunded");
  assert.equal(data.orders[0].stripePaymentIntentId, intent.id);
  assert.equal(data.orders[0].paymentEvidence?.paymentIntentId, intent.id);
  assert.equal(data.orders[0].refundedAmountMinor, amount);
  assert.equal(data.orderActivities.filter(row => row.action === "refund" && row.result === "succeeded").length, 1);
  assert.equal(data.entitlements.filter(row => row.sourceOrderId === metadata.orderId && row.state === "revoked").length, 1);
  assert.equal(data.entitlements.filter(row => row.state === "active").length, 0);
});

test("refund before any grant remains retryable and is not consumed before settlement", async () => {
  visible = true;
  assert.equal(await deliver(), 500);
  const before = await store.readProductData();
  assert.equal(before.orders[0].status, "pending");
  assert.equal(before.stripeEvents.length, 0);
  assert.equal(before.entitlements[0].state, "active");
  assert.equal(await checkout(), 200);
  assert.equal(await deliver(), 200);
  assert.equal((await store.readProductData()).orders[0].status, "refunded");
});

test("ambiguous invoice, partial page, mode and owner conflicts never attach a link or consume the refund", async () => {
  await payBeforeLinkIsVisible();
  const faults = [
    () => Object.assign(stripe.invoicePayments, { list: async () => ({ data: [payment], has_more: true }) }),
    () => Object.assign(stripe.invoicePayments, { list: async () => ({ data: [payment, payment], has_more: false }) }),
    () => Object.assign(stripe.invoicePayments, { list: async ({ invoice }: Stripe.InvoicePaymentListParams) =>
      ({ data: invoice ? [payment, payment] : [payment], has_more: false }) }),
    () => Object.assign(stripe.invoicePayments, { list: async () => ({ data: [], has_more: false }) }),
    () => Object.assign(stripe.paymentIntents, { retrieve: async () => ({ ...intent, livemode: true }) }),
    () => Object.assign(stripe.subscriptions, { retrieve: async () => ({ ...sub, metadata: { ...metadata, userId: "other" } }) }),
    () => Object.assign(stripe.charges, { retrieve: async () => ({ ...charge, customer: "cus_other" }) }),
    () => Object.assign(stripe.refunds, { list: async () => ({ data: [refund, refund], has_more: false }) }),
  ];
  for (const fault of faults) {
    provider();
    fault();
    assert.notEqual(await deliver(), 200);
    const data = await store.readProductData();
    assert.equal(data.orders[0].status, "paid");
    assert.ok(!data.orders[0].stripePaymentIntentId);
    assert.ok(!data.stripeEvents.some(event => event.id === "evt_refund"));
  }
  provider();
  assert.equal(await deliver(), 200);
});

async function historicalProration() {
  // Convert the persisted fixture to the older in-place upgrade model: the
  // same contract was renewed and its current price and period have changed.
  await payBeforeLinkIsVisible();
  const data = await store.readProductData();
  const order = data.orders[0];
  delete order.upgradeCredit;
  delete order.upgradeCancellation;
  order.stripeCheckoutSessionId = null;
  order.upgradeProration = { subscriptionId: sub.id, customerId: customer, sourcePriceId: "price_old", itemId: "si_plan",
    periodStart: start - 86400, periodEnd: end, prorationDate: start, billingCycleAnchor: start - 86400,
    debitMinor: 9900, creditMinor: 6900, adjustmentsMinor: 0, invoiceTotalMinor: amount, amountDueMinor: amount };
  data.orders[1].stripeSubscriptionId = sub.id;
  data.subscriptions.find(row => row.id === "s0")!.stripeSubscriptionId = sub.id;
  data.stripeEvents = [];
  await writeProductData(data);
  const old = { ...invoice, billing_reason: "subscription_update", amount_due: amount, created: start,
    lines: { has_more: false, data: [9900, -6900].map(value => ({ amount: value, period: { start, end },
      parent: { subscription_item_details: { subscription_item: "si_plan", proration: true } } })) } };
  Object.assign(stripe.invoices, { retrieve: async () => old });
  Object.assign(stripe.subscriptions, { retrieve: async () => ({ ...sub, metadata: { app: metadata.app, userId, orderId: metadata.source_order_id },
    items: { data: [{ price: { id: "price_renewed" }, current_period_start: end, current_period_end: end + 180 * 86400 }] } }) });
  return old;
}

test("legacy prorated invoice replay fills only the missing receipt even after a plan and period change", async () => {
  const priorInvoice = await historicalProration();
  const before = await store.readProductData();
  for (const id of ["evt_old", "evt_old", "evt_delayed"]) assert.equal(await deliver(id, "invoice.paid", priorInvoice), 200);
  const data = await store.readProductData();
  assert.equal(data.orders[0].stripePaymentIntentId, intent.id);
  assert.equal(data.orders[0].paymentEvidence?.paymentIntentId, intent.id);
  assert.deepEqual(data.entitlements, before.entitlements);
  assert.deepEqual(data.subscriptions, before.subscriptions);
});

test("automatic refund verifies an older prorated upgrade against the pinned invoice, not the current plan", async () => {
  const priorInvoice = await historicalProration();
  Object.assign(stripe.invoices, { retrieve: async () => ({ ...priorInvoice, amount_due: amount + 1 }) });
  assert.notEqual(await deliver(), 200);
  assert.equal((await store.readProductData()).stripeEvents.length, 0);
  Object.assign(stripe.invoices, { retrieve: async () => priorInvoice });
  assert.equal(await deliver(), 200);
  assert.equal(await deliver("evt_late_paid", "invoice.paid", priorInvoice), 200);
  const data = await store.readProductData();
  assert.equal(data.orders[0].status, "refunded");
  assert.equal(data.orders[0].stripePaymentIntentId, intent.id);
  assert.equal(data.orders[1].status, "paid");
});

test("legacy Checkout-only orders recover the missing invoice from Stripe and withstand concurrent refund and replay", async () => {
  await payBeforeLinkIsVisible();
  const original = await store.readProductData();
  delete original.orders[0].stripeInvoiceId;
  delete original.orders[0].paidAt;
  delete original.orders[0].stripeLivemode;
  await writeProductData(original);
  const results = await Promise.all([deliver(), deliver("evt_concurrent", "charge.refunded", charge), checkout()]);
  assert.deepEqual(results, [200, 200, 200]);
  const data = await store.readProductData();
  assert.equal(data.orders[0].status, "refunded");
  assert.equal(data.orders[0].stripeInvoiceId, invoice.id);
  assert.equal(data.orders[0].stripePaymentIntentId, intent.id);
  assert.equal(data.orders[0].paidAt, iso(start));
  assert.equal(data.orderActivities.filter(row => row.action === "refund" && row.result === "succeeded").length, 1);
  assert.equal(data.entitlements.length, original.entitlements.length);
});

test("a settled upgrade can repair a delayed link after cancellation or a later plan change without touching the new plan", async () => {
  await payBeforeLinkIsVisible();
  const before = await store.readProductData();
  const reads: string[] = [];
  Object.assign(stripe.subscriptions, { retrieve: async (id: string) => {
    reads.push(id);
    return { ...sub, status: "canceled", items: { data: [{ price: { id: "another_price" } }] } };
  } });
  assert.equal(await deliver("evt_changed", "checkout.session.completed", session), 200);
  const after = await store.readProductData();
  assert.equal(after.orders[0].stripePaymentIntentId, intent.id);
  assert.deepEqual(after.entitlements, before.entitlements);
  assert.deepEqual(after.subscriptions, before.subscriptions);
  assert.deepEqual(reads, [sub.id]);
});

test("full refund notifications retry while the successful refund list is behind the charge", async () => {
  await payBeforeLinkIsVisible();
  Object.assign(stripe.charges, { retrieve: async () => ({ ...charge, refunded: true, amount_refunded: amount }) });
  Object.assign(stripe.refunds, { list: async () => ({ data: [], has_more: false }) });
  assert.equal(await deliver("evt_stale", "charge.refunded", charge), 500);
  const before = await store.readProductData();
  assert.ok(!before.stripeEvents.some(event => event.id === "evt_stale"));
  assert.equal(before.orders[0].status, "paid");
  provider();
  assert.equal(await deliver("evt_stale", "charge.refunded", charge), 200);
  assert.equal((await store.readProductData()).orders[0].status, "refunded");
});

test("a payment already linked to a different order cannot authorise a second upgrade", async () => {
  visible = true;
  const before = await store.readProductData();
  before.orders[1].stripePaymentIntentId = intent.id;
  await writeProductData(before);
  assert.notEqual(await checkout(), 200);
  const after = await store.readProductData();
  assert.equal(after.orders[0].status, "pending");
  assert.ok(!after.orders[0].stripePaymentIntentId);
  assert.equal(after.stripeEvents.length, 0);
  assert.deepEqual(after.entitlements, before.entitlements);
});
