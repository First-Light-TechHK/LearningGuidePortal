import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type Stripe from "stripe";
import { PLAN_ID, writeProductData } from "./helpers/my-learning";

const cwd = process.cwd(), env = { ...process.env };
const paid = Math.floor(Date.now() / 1000) - 300, paidAt = new Date(paid * 1000).toISOString();
const expected = {
  invoiceId: "in_evidence", subscriptionId: "sub_evidence", customerId: "cus_evidence",
  amountMinor: 3900, currency: "usd", live: false, orderId: "order-proof", userId: "user-proof",
};
const intent = { id: "pi_evidence", status: "succeeded", currency: "usd", amount_received: 3900, customer: expected.customerId, livemode: false };
const invoicePayment = { id: "inpay_proof", invoice: expected.invoiceId, payment: { type: "payment_intent", payment_intent: intent.id },
  amount_paid: 3900, status: "paid", currency: "usd", livemode: false, status_transitions: { paid_at: paid } };
const line = { pricing: { price_details: { price: "price_proof" } }, period: { start: paid, end: paid + 180 * 86400 } };
const invoice = { id: expected.invoiceId, subscription: expected.subscriptionId, customer: expected.customerId,
  livemode: false, status: "paid", amount_paid: 3900, currency: "usd", status_transitions: { paid_at: paid },
  lines: { data: [line], has_more: false }, billing_reason: "subscription_create" };
const subscription = { id: expected.subscriptionId, customer: expected.customerId, livemode: false, status: "active",
  metadata: { app: "learning_guide", userId: expected.userId, orderId: expected.orderId }, items: { data: [{ price: { id: "price_proof" }, current_period_start: paid, current_period_end: line.period.end }] } };
const session = { id: "cs_test_evidence", metadata: { app: "learning_guide", orderId: expected.orderId, userId: expected.userId,
  planId: PLAN_ID, quoteId: "quote-proof" }, subscription, invoice: invoice.id, status: "complete", mode: "subscription",
  payment_status: "paid", amount_total: 3900, currency: "usd", livemode: false, customer: expected.customerId,
  line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_proof" } }] } };

let directory: string;
let store: typeof import("../../services/productStore");
let webhook: typeof import("../../app/api/payment/webhook/route");
let stripe: Stripe;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-invoice-proof-"));
  process.chdir(directory);
  Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1",
    STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "whsec_fixture" });
  store = await import("../../services/productStore");
  webhook = await import("../../app/api/payment/webhook/route");
  stripe = (await import("../../services/stripeClient")).getStripe();
  Object.assign(stripe.checkout.sessions, { retrieve: async () => session, list: async () => ({ data: [session] }) });
  Object.assign(stripe.subscriptions, { retrieve: async () => subscription });
  Object.assign(stripe.invoicePayments, { list: async () => ({ data: [invoicePayment], has_more: false }) });
  Object.assign(stripe.paymentIntents, { retrieve: async () => intent });
});
after(async () => {
  process.chdir(cwd);
  process.env = env;
  if (directory && path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
});

async function seed() {
  const data = await store.ensureProductData();
  data.users = [{ id: expected.userId, email: "learner-proof@example.test", passwordHash: null, nickname: "Proof",
    locale: "en-GB", role: "student", status: "active", emailVerifiedAt: paidAt, createdAt: paidAt }];
  data.orders = [{ id: expected.orderId, userId: expected.userId, planId: PLAN_ID, quoteId: session.metadata.quoteId,
    paymentMode: "stripe", kind: "purchase", status: "pending", amountMinor: 3900, currency: "usd",
    price: { stripePriceId: "price_proof", amountMinor: 3900, currency: "usd", lookupKey: "proof", termMonths: 6 },
    stripeCheckoutSessionId: session.id, createdAt: paidAt }];
  data.subscriptions = [];
  data.entitlements = [];
  data.stripeEvents = [];
  await writeProductData(data);
}

async function deliver(id: string, type: string, object: object) {
  const payload = JSON.stringify({ id, type, created: paid + 30, object: "event", livemode: false, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: "whsec_fixture" });
  return webhook.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
}

test("a signed checkout replay repairs an undated purchase once without granting twice", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => ({ ...invoice, status_transitions: { paid_at: null } }) });
  const { reconcileStripeCheckout } = await import("../../services/stripeCheckoutPayment");
  await reconcileStripeCheckout({ id: "order-review:fixture", type: "order.checkout.retrieved" }, session.id);
  const undated = (await store.readProductData()).orders[0];
  assert.equal(undated.status, "paid");
  assert.equal(undated.paidAt, undefined);
  assert.equal(undated.paymentEvidence, undefined);
  assert.equal(undated.stripeLivemode, false, "the verified session mode survives an unavailable receipt");
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  for (let n = 0; n < 2; n++) assert.equal((await deliver("evt_proof", "checkout.session.completed", session)).status, 200);
  const after = await store.readProductData();
  assert.equal(after.orders[0].paidAt, paidAt);
  assert.equal(after.orders[0].paymentEvidence?.paymentIntentId, intent.id);
  assert.equal(after.orders[0].paymentEvidence?.live, false);
  const { projectOrder } = await import("../../services/reportOrderProjection");
  const { recordedOrderSummary } = await import("../../modules/reporting/orders");
  const summary = recordedOrderSummary([projectOrder(after.orders[0])], 1, new Date(paid * 1000), "through-today");
  // A local JSON snapshot alone cannot substitute for the receipt ledger.
  assert.equal(summary.recordedOrders, 0);
  assert.equal(summary.recordedAmountMinor, 0);
  assert.equal(summary.evidence.unverifiedOrders, 1);
  assert.equal(after.subscriptions.length, 1);
  assert.equal(after.entitlements.length, 1);
  assert.equal(after.stripeEvents.filter(row => row.id === "evt_proof").length, 1);
});

test("a legacy purchase without kind merges its first invoice even across distinct signed deliveries", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  assert.equal((await deliver("evt_legacy_first", "checkout.session.completed", session)).status, 200);
  const data = await store.readProductData();
  const sale = data.orders[0];
  delete sale.kind;
  delete sale.price;
  delete sale.stripeInvoiceId;
  delete sale.paymentEvidence;
  delete sale.stripeLivemode;
  sale.stripePaymentIntentId = intent.id;
  await writeProductData(data);
  const legacyInvoice = { ...invoice, payment_intent: intent.id };
  for (const id of ["evt_legacy_1", "evt_legacy_1", "evt_legacy_2"]) {
    assert.equal((await deliver(id, "invoice.paid", legacyInvoice)).status, 200);
  }
  const saved = await store.readProductData();
  assert.equal(saved.orders.length, 1);
  assert.equal(saved.orders[0].id, sale.id);
  assert.equal(saved.orders[0].stripeInvoiceId, invoice.id);
  assert.equal(saved.orders[0].stripeLivemode, false);
  assert.equal(saved.orders[0].stripePaymentIntentId, intent.id);
  assert.equal(saved.orders[0].amountMinor, intent.amount_received);
  assert.equal(saved.entitlements.length, 1);
});

test("signed invoice renewal attaches its own payment and cannot double-credit a replay", async () => {
  await seed();
  const renewal = { ...invoice, id: "in_renewal", billing_reason: "subscription_cycle",
    status_transitions: { paid_at: paid + 60 }, lines: { data: [{ ...line, period: { start: line.period.end, end: line.period.end + 86400 } }], has_more: false } };
  const renewalPayment = { ...invoicePayment, invoice: renewal.id, payment: { type: "payment_intent", payment_intent: "pi_renewal" } };
  Object.assign(stripe.invoices, { retrieve: async (id: string) => id === renewal.id ? renewal : invoice });
  Object.assign(stripe.invoicePayments, { list: async ({ invoice: id }: { invoice: string }) =>
    ({ data: [id === renewal.id ? renewalPayment : invoicePayment], has_more: false }) });
  Object.assign(stripe.paymentIntents, { retrieve: async (id: string) => ({ ...intent, id }) });
  assert.equal((await deliver("evt_initial", "checkout.session.completed", session)).status, 200);
  for (let n = 0; n < 2; n++) assert.equal((await deliver("evt_renew", "invoice.paid", renewal)).status, 200);
  const data = await store.readProductData();
  assert.equal(data.orders.length, 2);
  assert.equal(data.orders.find(row => row.id === expected.orderId)?.paymentEvidence?.paymentIntentId, intent.id);
  const result = data.orders.find(row => row.stripeInvoiceId === renewal.id);
  assert.equal(result?.stripeLivemode, false);
  assert.equal(result?.paymentEvidence?.paymentIntentId, "pi_renewal");
  assert.equal(result?.paidAt, new Date((paid + 60) * 1000).toISOString());
  assert.equal(data.subscriptions.length, 1);
  const original = stripe.subscriptions.retrieve;
  try {
    for (const [index, userId] of ["wrong-owner", undefined].entries()) {
      const unbound = { ...renewal, id: "in_unbound" + index };
      Object.assign(stripe.subscriptions, { retrieve: async () => ({ ...subscription, metadata: { ...subscription.metadata, userId } }) });
      Object.assign(stripe.invoices, { retrieve: async (id: string) => id === unbound.id ? unbound : invoice });
      Object.assign(stripe.invoicePayments, { list: async () => ({ has_more: false,
        data: [{ ...invoicePayment, invoice: unbound.id, payment: { type: "payment_intent", payment_intent: "pi_unbound" + index } }] }) });
      const id = "evt_unbound" + index;
      const response = await deliver(id, "invoice.paid", unbound);
      const saved = await store.readProductData();
      const unverified = saved.orders.find(row => row.stripeInvoiceId === unbound.id);
      if (userId) {
        assert.equal(response.status, 400);
        assert.equal(unverified, undefined);
        assert.ok(!saved.stripeEvents.some(row => row.id === id));
        assert.deepEqual(saved.entitlements, data.entitlements);
        continue;
      }
      assert.equal(response.status, 200);
      assert.ok(unverified);
      assert.equal(unverified.paymentEvidence, undefined);
    }
  } finally {
    Object.assign(stripe.subscriptions, { retrieve: original });
    Object.assign(stripe.invoicePayments, { list: async () => ({ data: [invoicePayment], has_more: false }) });
  }
});

test("a late lookup failure leaves already granted access intact, and the same signed event can repair it", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  Object.assign(stripe.invoicePayments, { list: async () => { throw new Error("offline fixture"); } });
  assert.equal((await deliver("evt_retry", "checkout.session.completed", session)).status, 200);
  const pending = await store.readProductData();
  assert.equal(pending.entitlements.length, 1);
  assert.equal(pending.orders[0].paymentEvidence, undefined);
  Object.assign(stripe.invoicePayments, { list: async () => ({ data: [invoicePayment], has_more: false }) });
  assert.equal((await deliver("evt_retry", "checkout.session.completed", session)).status, 200);
  const resolved = await store.readProductData();
  assert.equal(resolved.entitlements.length, 1);
  assert.equal(resolved.orders[0].paymentEvidence?.paymentIntentId, intent.id);
});

test("rejects unbound, conflicting, incomplete or non-Stripe collections even for paid invoices", async () => {
  const { readStripeInvoiceFact } = await import("../../services/stripeInvoicePayment");
  const read = (change = {}, row = {}, pi = {}, has_more = false) => readStripeInvoiceFact(stripe, { ...invoice, ...change } as unknown as Stripe.Invoice,
    expected, { data: [{ ...invoicePayment, payment: { type: "payment_intent", payment_intent: { ...intent, ...pi } }, ...row } as unknown as Stripe.InvoicePayment], has_more });
  assert.deepEqual(await read(), { amountMinor: 3900, currency: "usd", paidAt, live: false, paymentIntentId: intent.id });
  for (const change of [{ id: "in_other" }, { customer: "cus_other" }, { subscription: "sub_other" },
    { metadata: { userId: "other" } }, { status_transitions: { paid_at: null } }, { amount_paid: 3899 }, { livemode: true }]) {
    assert.equal(await read(change), undefined);
  }
  for (const row of [{ invoice: "in_other" }, { status: "open" }, { payment: { type: "payment_record" } },
    { amount_paid: 3899 }, { livemode: true }, { currency: "eur" }]) assert.equal(await read({}, row), undefined);
  for (const pi of [{ id: "ch_bad" }, { status: "processing" }, { amount_received: 100 }, { currency: "eur" },
    { customer: "cus_other" }, { metadata: { orderId: "other" } }, { livemode: true }]) assert.equal(await read({}, {}, pi), undefined);
  assert.equal(await read({}, {}, {}, true), undefined);
  assert.equal(await readStripeInvoiceFact(stripe, invoice as unknown as Stripe.Invoice, expected, { data: [], has_more: false }), undefined);
});

test("a checkout event timestamp alone is never accepted as a Stripe proof, even with a successful intent", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => ({ ...invoice, status_transitions: { paid_at: null } }) });
  assert.equal((await deliver("evt_missing_time", "checkout.session.completed", session)).status, 200);
  const data = await store.readProductData();
  assert.equal(data.orders[0].status, "paid");
  assert.equal(data.orders[0].paymentEvidence, undefined);
  assert.equal(data.entitlements.length, 1);
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  assert.equal((await deliver("evt_later_invoice", "invoice.paid", invoice)).status, 200);
  const later = await store.readProductData();
  assert.equal(later.orders[0].paidAt, data.orders[0].paidAt);
  assert.equal(later.orders[0].paymentEvidence, undefined);
});

test("an old order linked to a different intent cannot be rebound by replay", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  const { reconcileStripeCheckout } = await import("../../services/stripeCheckoutPayment");
  await reconcileStripeCheckout({ id: "order-review:fixture", type: "order.checkout.retrieved" }, session.id);
  const legacy = await store.readProductData();
  legacy.orders[0].paymentEvidence = undefined;
  legacy.orders[0].paidAt = undefined;
  legacy.orders[0].stripePaymentIntentId = "pi_unrelated";
  await writeProductData(legacy);
  assert.equal((await deliver("evt_conflict", "checkout.session.completed", session)).status, 200);
  const result = await store.readProductData();
  assert.equal(result.orders[0].paymentEvidence, undefined);
  assert.equal(result.orders[0].paidAt, undefined);
  assert.equal(result.orders[0].stripePaymentIntentId, "pi_unrelated");
  assert.equal(result.entitlements.length, 1);
});

test("a stuck auxiliary read has a total deadline and cannot grant evidence after the deadline", { timeout: 6000 }, async () => {
  const { readStripeInvoiceFact } = await import("../../services/stripeInvoicePayment");
  let resume!: () => void;
  let intentReads = 0;
  const reader = {
    invoicePayments: { list: () => new Promise(resolve => {
      resume = () => resolve({ data: [invoicePayment], has_more: false });
    }) },
    paymentIntents: { retrieve: () => { intentReads++; return intent; } },
  };
  const result = await readStripeInvoiceFact(reader as unknown as Stripe, invoice as unknown as Stripe.Invoice, expected);
  assert.equal(result, undefined);
  resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(intentReads, 0);
});

test("historical readback needs Stripe ownership and a unique, unchanged target; it never replays fulfilment", async () => {
  const { checkHistoricalPayment, applyHistoricalPayment } = await import("../../services/stripeReportingReconciliation");
  const { checkedPayment } = await import("../../services/paymentEvidence");
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  assert.equal((await deliver("evt_old", "checkout.session.completed", session)).status, 200);
  const old = await store.readProductData();
  const order = old.orders[0];
  delete order.paymentEvidence;
  delete order.paidAt;
  old.subscriptions.push({ ...old.subscriptions[0], id: "previous-period", state: "expired" });
  delete order.stripePaymentIntentId;
  delete order.stripeInvoiceId;
  const before = structuredClone(old);
  const update = await checkHistoricalPayment(stripe, old, order, false);
  assert.deepEqual(old, before);
  if (typeof update === "string") assert.fail(update);
  assert.equal(await checkHistoricalPayment(stripe, old, order, true), "ownership_conflict");
  assert.equal(await checkHistoricalPayment(stripe, old, { ...order, id: "other" }, false), "ownership_conflict");
  assert.equal(await checkHistoricalPayment(stripe, old, { ...order, paidAt: new Date((paid + 3) * 1000).toISOString() }, false), "time_conflict");
  const originalSession = stripe.checkout.sessions.retrieve;
  const originalSubscription = stripe.subscriptions.retrieve;
  try {
    Object.assign(stripe.checkout.sessions, { retrieve: async () => ({ ...session, payment_intent: "pi_other" }) });
    assert.equal(typeof await checkHistoricalPayment(stripe, old, order, false), "string");
    Object.assign(stripe.checkout.sessions, { retrieve: originalSession });
    Object.assign(stripe.subscriptions, { retrieve: async () => ({ ...subscription, metadata: { ...subscription.metadata, orderId: "other" } }) });
    assert.equal(await checkHistoricalPayment(stripe, old, order, false), "ownership_conflict");
  } finally {
    Object.assign(stripe.checkout.sessions, { retrieve: originalSession });
    Object.assign(stripe.subscriptions, { retrieve: originalSubscription });
  }
  const differentProof = { version: 1, live: false, paymentIntentId: "pi_other", mac: "0".repeat(64) } as const;
  assert.equal(typeof await checkHistoricalPayment(stripe, old, { ...order, stripePaymentIntentId: null, paymentEvidence: differentProof }, false), "string");
  const disputed = structuredClone(old);
  disputed.subscriptions[1].userId = "other-owner";
  assert.equal(applyHistoricalPayment(disputed, update), false);
  assert.equal(await checkHistoricalPayment(stripe, disputed, order, false), "missing_link");
  const changed = structuredClone(old);
  changed.orders[0].amountMinor++;
  assert.equal(applyHistoricalPayment(changed, update), false);
  const reassigned = structuredClone(old);
  reassigned.subscriptions[0].id = "replacement";
  assert.equal(applyHistoricalPayment(reassigned, update), false);
  const duplicate = structuredClone(old);
  duplicate.orders.push({ ...order, id: "other", stripePaymentIntentId: intent.id });
  assert.equal(applyHistoricalPayment(duplicate, update), false);
  assert.equal(applyHistoricalPayment(old, update), true);
  assert.equal(applyHistoricalPayment(old, update), false);
  assert.ok(checkedPayment(order));
  assert.equal(order.stripeInvoiceId, invoice.id);
  assert.equal(order.stripePaymentIntentId, intent.id);
  assert.equal(order.paidAt, paidAt);
  delete order.stripeInvoiceId;
  delete order.stripePaymentIntentId;
  delete order.paymentEvidence;
  delete order.paidAt;
  assert.deepEqual(old, before);
});

test("an upgrade receipt cannot outlive the proration snapshot checked against Stripe", async () => {
  const { checkHistoricalPayment, applyHistoricalPayment } = await import("../../services/stripeReportingReconciliation");
  const order = {
    id: expected.orderId, userId: expected.userId, planId: PLAN_ID, quoteId: "upgrade",
    paymentMode: "stripe", kind: "upgrade", status: "paid", amountMinor: 3900, currency: "usd",
    createdAt: paidAt, stripeInvoiceId: invoice.id, stripeSubscriptionId: subscription.id,
    upgradeProration: {
      subscriptionId: subscription.id, customerId: expected.customerId, itemId: "si_proof",
      sourcePriceId: "price_proof", prorationDate: paid, periodStart: paid, periodEnd: line.period.end,
      billingCycleAnchor: paid, debitMinor: 3900, creditMinor: 0, adjustmentsMinor: 0,
      invoiceTotalMinor: 3900, amountDueMinor: 3900,
    },
  } as const;
  const data = { orders: [order], subscriptions: [{
    id: "previous", stripeSubscriptionId: subscription.id, stripeCustomerId: expected.customerId,
    userId: expected.userId, planId: PLAN_ID, courseId: "*", state: "active", source: "purchase",
    validFrom: paidAt, validTo: new Date(line.period.end * 1000).toISOString(), cancelAtPeriodEnd: false,
  } as const] };
  const billed = { ...invoice, billing_reason: "subscription_update", amount_due: 3900, total: 3900,
    lines: { has_more: false, data: [{ ...line, amount: 3900,
      parent: { subscription_item_details: { proration: true, subscription_item: "si_proof" } } }] } };
  const provider = {
    subscriptions: { retrieve: async () => subscription }, invoices: { retrieve: async () => billed },
    invoicePayments: { list: async () => ({ has_more: false, data: [invoicePayment] }) },
    paymentIntents: { retrieve: async () => intent },
  } as unknown as Stripe;
  const update = await checkHistoricalPayment(provider, data, order, false);
  if (typeof update === "string") assert.fail(update);
  const changed = { ...data, orders: [{ ...order, upgradeProration: { ...order.upgradeProration, itemId: "si_changed" } }] };
  assert.equal(await checkHistoricalPayment(provider, changed, changed.orders[0], false), "ownership_conflict");
  const before = structuredClone(changed);
  assert.equal(applyHistoricalPayment(changed, update), false);
  assert.deepEqual(changed, before);
  assert.equal(applyHistoricalPayment(data, update), true);
});

test("a Stripe payment allocated on a different Hong Kong day is not credited automatically", async () => {
  const { readStripeInvoiceFact } = await import("../../services/stripeInvoicePayment");
  const mismatched = { ...invoicePayment, status_transitions: { paid_at: paid - 86400 } } as unknown as Stripe.InvoicePayment;
  assert.equal(await readStripeInvoiceFact(stripe, invoice as unknown as Stripe.Invoice, expected,
    { data: [mismatched], has_more: false }), undefined);
});

test("invoice.paid and out-of-order replays cannot replace the first purchase's original intent", async () => {
  const { projectOrder } = await import("../../services/reportOrderProjection");
  const { recordedOrderSummary } = await import("../../modules/reporting/orders");
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  assert.equal((await deliver("evt_initial_seed", "checkout.session.completed", session)).status, 200);
  const original = await store.readProductData();
  const old = original.orders[0];
  delete old.paymentEvidence;
  delete old.stripeInvoiceId;
  delete old.paidAt;
  old.stripePaymentIntentId = "pi_unrelated";
  original.entitlements = [];
  await writeProductData(original);
  for (const id of ["evt_first_invoice", "evt_first_invoice", "evt_late_checkout", "evt_reordered_invoice"]) {
    const checkout = id === "evt_late_checkout";
    const response = await deliver(id, checkout ? "checkout.session.completed" : "invoice.paid", checkout ? session : invoice);
    assert.equal(response.status, 200);
    const data = await store.readProductData();
    assert.deepEqual(data.orders, original.orders);
    assert.deepEqual(data.subscriptions, original.subscriptions);
    assert.deepEqual(data.entitlements, []);
    const report = recordedOrderSummary(data.orders.map(projectOrder), 1, new Date(paid * 1000), "through-today");
    assert.equal(report.recordedAmountMinor, 0);
    assert.equal(report.recordedOrders, 0);
  }
});

test("initial invoice matching checks settled facts before changing access or assigning invoice IDs", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  assert.equal((await deliver("evt_seed_conflicts", "checkout.session.completed", session)).status, 200);
  const original = await store.readProductData();
  delete original.orders[0].paymentEvidence;
  original.entitlements = [];
  const fields = [{ amountMinor: 1 }, { paidAt: new Date((paid + 1000) * 1000).toISOString() },
    { paymentUserId: "wrong-user" }, { customerId: "wrong-customer" }, { currency: "eur" }];
  for (const [i, change] of fields.entries()) {
    await writeProductData(original);
    const apply = () => store.applyVerifiedStripeEvent({
      id: "evt_invoice_mismatch_" + i, type: "invoice.paid", action: "invoice", status: "paid",
      subscriptionId: subscription.id, invoiceId: invoice.id, paymentIntentId: intent.id, paidAt,
      billingReason: "subscription_create", amountMinor: 3900, currency: "usd",
      periodStart: paidAt, periodEnd: new Date(line.period.end * 1000).toISOString(),
      customerId: subscription.customer, paymentUserId: expected.userId, ...change,
    });
    if (change.customerId || change.paymentUserId) await assert.rejects(apply, /mismatch/);
    else await apply();
    const result = await store.readProductData();
    assert.deepEqual(result.orders, original.orders);
    assert.deepEqual(result.subscriptions, original.subscriptions);
    assert.deepEqual(result.entitlements, []);
  }
});

test("a failed cycle invoice may be paid by a different intent without claiming the initial purchase", async () => {
  await seed();
  Object.assign(stripe.invoices, { retrieve: async () => invoice });
  assert.equal((await deliver("evt_seed_retry", "checkout.session.completed", session)).status, 200);
  const initial = (await store.readProductData()).orders[0];
  const cycle = {
    action: "invoice" as const, subscriptionId: subscription.id, invoiceId: "in_cycle_retry",
    billingReason: "subscription_cycle", currency: "usd", amountDueMinor: 3900,
    periodStart: new Date(line.period.end * 1000).toISOString(), periodEnd: new Date((line.period.end + 86400) * 1000).toISOString(),
    customerId: subscription.customer, paymentUserId: expected.userId,
  };
  await store.applyVerifiedStripeEvent({ ...cycle, type: "invoice.payment_failed", id: "evt_failed_cycle",
    status: "open", paymentIntentId: "pi_declined", amountMinor: 0 });
  const failed = (await store.readProductData()).orders.find(row => row.stripeInvoiceId === cycle.invoiceId);
  assert.equal(failed?.status, "failed");
  for (const id of ["evt_paid_cycle", "evt_paid_cycle", "evt_cycle_again"]) {
    await store.applyVerifiedStripeEvent({ ...cycle, type: "invoice.paid", id, status: "paid",
      paymentIntentId: "pi_retried", paidAt, amountMinor: 3900 });
  }
  const data = await store.readProductData();
  assert.equal(data.orders.length, 2);
  assert.deepEqual(data.orders.find(row => row.id === initial.id), initial);
  const retried = data.orders.find(row => row.id === failed?.id);
  assert.equal(retried?.status, "paid");
  assert.equal(retried?.stripePaymentIntentId, "pi_retried");
  assert.equal(data.entitlements.length, 1);
  assert.equal(data.subscriptions.length, 1);
});
