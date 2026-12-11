import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type Stripe from "stripe";
import { testCapturedPayment } from "../fixtures/stripe-settlement";
import { validateStripePrice } from "../../services/stripePrices";

const originalCwd = process.cwd();
let directory: string;
let store: typeof import("../../services/productStore");
let handler: typeof import("../../app/api/payment/webhook/route");
let client: typeof import("../../services/stripeClient");
let count = 0;
const sessions = new Map<string, Stripe.Checkout.Session>();
const invoices = new Map<string, Stripe.Invoice>();
const charges = new Map<string, ReturnType<typeof testCapturedPayment>>();
const paidSeconds = 1797595800;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-stripe-sandbox-"));
  process.chdir(directory);
  Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "whsec_fixture", EMAIL_VERIFICATION_REQUIRED: "0" });
  store = await import("../../services/productStore");
  client = await import("../../services/stripeClient");
  handler = await import("../../app/api/payment/webhook/route");
  const stripe = client.getStripe();
  stripe.checkout.sessions.retrieve = (async (id: string) => sessions.get(id)) as typeof stripe.checkout.sessions.retrieve;
  stripe.invoices.retrieve = (async (id: string) => invoices.get(id)) as typeof stripe.invoices.retrieve;
  stripe.paymentIntents.retrieve = (async (id: string) => charges.get(id)) as unknown as typeof stripe.paymentIntents.retrieve;
});
after(async () => { process.chdir(originalCwd); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const price = { id: "price_fixture", active: true, livemode: false, type: "recurring", billing_scheme: "per_unit", unit_amount: 7800, currency: "usd", recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } } as Stripe.Price;
test("annual price validates; accidental monthly, live, amount and currency mismatches fail", () => {
  assert.equal(validateStripePrice(price, { months: 12, amountMinor: 7800 }).id, price.id);
  assert.throws(() => validateStripePrice({ ...price, recurring: { ...price.recurring!, interval: "month" } }, { months: 12 }));
  assert.throws(() => validateStripePrice({ ...price, livemode: true }, { months: 12 }));
  assert.throws(() => validateStripePrice(price, { months: 12, amountMinor: 3900 }));
  assert.throws(() => validateStripePrice({ ...price, currency: "hkd" }, { months: 12 }));
});

async function fixture() {
  const user = await store.registerUser({ email: `stripe${++count}@example.test`, password: "TestPass123!" });
  const { quote, plan } = await store.createQuote(user.id, "everything-pc-6");
  // Model an order persisted by the remote version before Price snapshots existed.
  const { order } = await store.createPendingDemoOrder(user.id, quote.id);
  const file = path.join(directory, "data", "knowledge_system", "learning_guide", "product.json");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.orders.find((item: { id: string }) => item.id === order.id).paymentMode = "stripe";
  await writeFile(file, JSON.stringify(data));
  const sessionId = `cs_test_fixture_${count}`;
  await store.attachStripeCheckoutSession(user.id, order.id, sessionId);
  return { user, order, object: { id: sessionId, payment_status: "paid", amount_total: order.amountMinor, currency: order.currency, subscription: `sub_fixture_${count}`, metadata: { userId: user.id, orderId: order.id, quoteId: quote.id, planId: plan.id } } };
}

async function event(type: string, object: object, id = `evt_fixture_${++count}`, live = false) {
  if (type.startsWith("checkout.session.")) {
    const session = object as Stripe.Checkout.Session;
    const customer = "cus_" + session.id;
    const invoiceId = "in_initial_" + session.id;
    const intentId = "pi_" + invoiceId;
    const paid = session.payment_status === "paid";
    sessions.set(session.id, { ...session, livemode: false, mode: "subscription", status: "complete",
      invoice: invoiceId, customer, payment_intent: intentId });
    if (paid) seedInvoice({ id: invoiceId, subscription: session.subscription, customer,
      billing_reason: "subscription_create", amount_paid: session.amount_total, payment_intent: intentId });
  } else if (type === "invoice.paid") {
    seedInvoice(object as Record<string, unknown>);
  }
  const payload = JSON.stringify({ id, type, object: "event", livemode: live, data: { object } });
  const signature = client.getStripe().webhooks.generateTestHeaderString({ payload, secret: "whsec_fixture" });
  return handler.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
}

function seedInvoice(object: Record<string, unknown>) {
  const id = String(object.id);
  const subscription = String(object.subscription || (object.parent as { subscription_details?: { subscription?: string } } | undefined)?.subscription_details?.subscription);
  const related = [...sessions.values()].find(session => session.subscription === subscription);
  const customer = String(object.customer || related?.customer || "cus_fixture");
  const intentId = String(object.payment_intent || "pi_" + id);
  invoices.set(id, { currency: "usd", livemode: false, status: "paid", status_transitions: { paid_at: paidSeconds },
    ...object, id, customer, payment_intent: intentId, parent: { subscription_details: { subscription } } } as unknown as Stripe.Invoice);
  charges.set(intentId, testCapturedPayment(intentId, customer, Number(object.amount_paid), paidSeconds));
}

test("unpaid completion grants nothing; subsequent paid event grants access once", async () => {
  const f = await fixture();
  assert.equal((await event("checkout.session.completed", { ...f.object, payment_status: "unpaid" })).status, 200);
  assert.equal((await store.checkEntitlement(f.user.id, "epicureanism")).allowed, false);
  const id = `evt_paid_${count}`;
  assert.equal((await event("checkout.session.async_payment_succeeded", f.object, id)).status, 200);
  assert.equal((await store.checkEntitlement(f.user.id, "epicureanism")).allowed, true);
  assert.equal((await event("checkout.session.async_payment_succeeded", f.object, id)).status, 200);
  const overview = await store.getLearningOverview(f.user.id);
  assert.equal(overview.entitlements.length, 1);
});

for (const [type, expected] of [["checkout.session.expired", "canceled"], ["checkout.session.async_payment_failed", "failed"]]) {
  test(`${type} updates the order without granting course access`, async () => {
    const f = await fixture();
    assert.equal((await event(type, f.object)).status, 200);
    assert.equal((await store.getOrderForUser(f.user.id, f.order.id))?.status, expected);
    assert.equal((await store.checkEntitlement(f.user.id, "epicureanism")).allowed, false);
  });
}

test("late failure cannot remove a successful purchase", async () => {
  const f = await fixture();
  await event("checkout.session.completed", f.object);
  await event("checkout.session.expired", f.object);
  assert.equal((await store.getOrderForUser(f.user.id, f.order.id))?.status, "paid");
  assert.equal((await store.checkEntitlement(f.user.id, "epicureanism")).allowed, true);
});

test("amount mismatch, bad signatures and live events cannot grant access", async () => {
  const f = await fixture();
  const retryId = `evt_retry_${count}`;
  assert.equal((await event("checkout.session.completed", { ...f.object, amount_total: 1 }, retryId)).status, 400);
  assert.equal((await event("checkout.session.completed", f.object, `evt_live_${count}`, true)).status, 400);
  assert.equal((await handler.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: "{}", headers: { "stripe-signature": "invalid" } }))).status, 400);
  assert.equal((await store.checkEntitlement(f.user.id, "epicureanism")).allowed, false);
  assert.equal((await event("checkout.session.completed", f.object, retryId)).status, 200);
});

test("invoice processing retries after a provider failure and accepts current Stripe subscription fields", async () => {
  const f = await fixture();
  await event("checkout.session.completed", f.object);
  const stripe = client.getStripe();
  const retrieve = stripe.subscriptions.retrieve;
  const id = `evt_invoice_${count}`;
  const invoice = { id: "in_initial_" + f.object.id, amount_paid: f.order.amountMinor, billing_reason: "subscription_create", parent: { subscription_details: { subscription: f.object.subscription } } };
  try {
    stripe.subscriptions.retrieve = (async () => { throw new Error("Temporary provider failure"); }) as typeof retrieve;
    assert.equal((await event("invoice.paid", invoice, id)).status, 500);
    stripe.subscriptions.retrieve = (async () => ({ id: f.object.subscription, customer: "cus_" + f.object.id, status: "active", items: { data: [{ current_period_start: 1800000000, current_period_end: 1815552000 }] } })) as unknown as typeof retrieve;
    assert.equal((await event("invoice.paid", invoice, id)).status, 200);
    assert.equal((await event("invoice.paid", invoice, id)).status, 200);
    const order = await store.getOrderForUser(f.user.id, f.order.id);
    assert.equal(order?.stripeInvoiceId, invoice.id);
    assert.equal(order?.settlement?.kind, "invoice_payment");
  } finally { stripe.subscriptions.retrieve = retrieve; }
});

test("a renewal without paid_at retries, while known out-of-band invoices require review", async () => {
  const f = await fixture();
  assert.equal((await event("checkout.session.completed", f.object)).status, 200);
  const stripe = client.getStripe();
  const retrieve = stripe.subscriptions.retrieve;
  stripe.subscriptions.retrieve = (async () => ({ id: f.object.subscription, customer: "cus_" + f.object.id,
    status: "active", items: { data: [{ current_period_start: 1800000000, current_period_end: 1815552000 }] } })) as unknown as typeof retrieve;
  const invoice = { id: "in_retry_" + f.object.id, amount_paid: 4900, billing_reason: "subscription_cycle", subscription: f.object.subscription };
  const id = "evt_retry_settlement_" + f.object.id;
  try {
    assert.equal((await event("invoice.paid", { ...invoice, status_transitions: { paid_at: null } }, id)).status, 500);
    assert.equal((await store.readProductData()).stripeEvents.some(item => item.id === id), false);
    assert.equal((await store.readProductData()).orders.some(item => item.stripeInvoiceId === invoice.id), false);
    assert.equal((await event("invoice.paid", invoice, id)).status, 200);
    assert.equal((await event("invoice.paid", invoice, id)).status, 200);
    const persisted = await store.readProductData();
    assert.equal(persisted.orders.filter(item => item.stripeInvoiceId === invoice.id).length, 1);
    const outOfBandId = id + "_outside";
    const outside = await event("invoice.paid", { ...invoice, id: invoice.id + "_outside", paid_out_of_band: true, status_transitions: { paid_at: null } }, outOfBandId);
    assert.equal(outside.status, 202);
    assert.deepEqual(await outside.json(), { ok: true, reviewRequired: true, reason: "out_of_band" });
    assert.equal((await store.readProductData()).stripeEvents.some(item => item.id === outOfBandId), false);
  } finally { stripe.subscriptions.retrieve = retrieve; }
});

test("an invoice without an explicit subscription_create reason cannot claim the initial order", async () => {
  const f = await fixture();
  await event("checkout.session.completed", f.object);
  const stripe = client.getStripe(), retrieve = stripe.subscriptions.retrieve;
  const invoice = { id: `in_unknown_reason_${count}`, amount_paid: 9900, parent: { subscription_details: { subscription: f.object.subscription } } };
  try {
    stripe.subscriptions.retrieve = (async () => ({ id: f.object.subscription, customer: "cus_" + f.object.id, status: "active", items: { data: [{ current_period_start: 1800000000, current_period_end: 1815552000 }] } })) as unknown as typeof retrieve;
    assert.equal((await event("invoice.paid", invoice)).status, 200);
    const file = path.join(directory, "data", "knowledge_system", "learning_guide", "product.json");
    const data = JSON.parse(await readFile(file, "utf8"));
    const userOrders = data.orders.filter((order: { userId: string }) => order.userId === f.user.id);
    assert.equal(userOrders.length, 2);
    assert.notEqual(userOrders.find((order: { id: string }) => order.id === f.order.id)?.stripeInvoiceId, invoice.id);
    assert.equal(userOrders.find((order: { stripeInvoiceId?: string }) => order.stripeInvoiceId === invoice.id)?.status, "paid");
    assert.equal((await event("invoice.paid", invoice)).status, 200);
    const replayed = JSON.parse(await readFile(file, "utf8"));
    assert.equal(replayed.orders.filter((order: { userId: string }) => order.userId === f.user.id).length, 2);
  } finally { stripe.subscriptions.retrieve = retrieve; }
});

test("official payment rejects test and unknown modes, and the sandbox rejects live events", async () => {
  const saved = { ...process.env };
  const f = await fixture();
  const signing = client.getStripe().webhooks;
  const signed = (livemode: boolean | undefined) => {
    const payload = JSON.stringify({ id: "evt_mode_boundary", type: "unhandled", livemode, data: { object: { id: "object_mode_boundary" } } });
    const signature = signing.generateTestHeaderString({ payload, secret: "whsec_fixture" });
    return handler.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
  };
  try {
    assert.equal((await signed(true)).status, 400);
    assert.equal((await signed(undefined)).status, 400);
    for (const environment of ["SIT", "UAT", "SANDBOX"]) {
      process.env.APP_ENV = environment;
      assert.equal((await signed(false)).status, 200);
      assert.equal((await signed(true)).status, 400);
      await assert.rejects(store.completeDemoCheckout("user_fake", "quote_fake"), /payment_unavailable/);
      process.env.STRIPE_SANDBOX = "0";
      assert.equal((await signed(false)).status, 400);
      process.env.STRIPE_SANDBOX = "1";
    }
    process.env.APP_ENV = "PROD";
    process.env.STRIPE_SANDBOX = "0";
    assert.throws(() => client.getStripe(), /mode mismatch/i);
    assert.equal((await signed(false)).status, 400);
    process.env.STRIPE_SECRET_KEY = "sk_live_fixture_no_network";
    assert.equal((await signed(false)).status, 400);
    assert.equal((await signed(undefined)).status, 400);
    assert.equal((await signed(true)).status, 200);
    const id = "evt_forged_livemode_checkout";
    assert.equal((await event("checkout.session.completed", f.object, id, true)).status, 400);
    const data = await store.readProductData();
    assert.equal(data.orders.find(order => order.id === f.order.id)?.status, "pending");
    assert.equal(data.entitlements.some(item => item.userId === f.user.id), false);
    assert.equal(data.stripeEvents.some(item => item.id === id), false);
    await assert.rejects(store.completeDemoCheckout("user_fake", "quote_fake"), /payment_unavailable/);
    await assert.rejects(store.completeDemoOrder("user_fake", "order_fake"), /payment_unavailable/);
    await assert.rejects(store.completeDemoTrialOrder("user_fake", "order_fake"), /payment_unavailable/);
    const demoRoute = await import("../../app/api/purchase/demo/confirm/route");
    assert.equal((await demoRoute.POST(new Request("http://localhost/api/purchase/demo/confirm", { method: "POST" }))).status, 503);
    process.env.APP_ENV = "PRODD";
    assert.equal((await signed(true)).status, 400);
    assert.equal((await demoRoute.POST(new Request("http://localhost/api/purchase/demo/confirm", { method: "POST" }))).status, 503);
  } finally { process.env = saved; }
});

test("payment allocation owns the Hong Kong reporting date, including an external non-card charge", async () => {
  const { invoiceOrderSettlement } = await import("../../services/stripeOrderSettlement");
  const stripe = client.getStripe();
  const original = stripe.invoicePayments.list;
  const settlementSeconds = Date.parse("2026-12-10T16:01:00Z") / 1000;
  const receivedSeconds = Date.parse("2026-12-10T15:59:00Z") / 1000;
  const subscriptionId = "sub_verified_noncard", customerId = "cus_verified_noncard", invoiceId = "in_verified_noncard";
  const intentId = "pi_verified_noncard", amountMinor = 4900;
  const invoice = { id: invoiceId, livemode: false, status: "paid", currency: "usd", amount_paid: amountMinor,
    customer: customerId, parent: { subscription_details: { subscription: subscriptionId } },
    status_transitions: { paid_at: settlementSeconds } } as unknown as Stripe.Invoice;
  const payment = { id: "inpay_verified_noncard", invoice: invoiceId, livemode: false, status: "paid", currency: "usd", amount_paid: amountMinor,
    status_transitions: { paid_at: receivedSeconds }, payment: { type: "payment_intent", payment_intent: intentId } };
  const captured = testCapturedPayment(intentId, customerId, amountMinor, receivedSeconds);
  captured.latest_charge.payment_method_details.type = "us_bank_account";
  charges.set(intentId, captured);
  try {
    stripe.invoicePayments.list = (async () => ({ data: [payment], has_more: false })) as unknown as typeof original;
    const fact = await invoiceOrderSettlement(invoice, { subscriptionId, customerId, invoiceId, amountMinor, currency: "usd" });
    assert.equal(fact?.kind, "invoice_payment");
    assert.equal(fact?.paidAt, "2026-12-10T15:59:00.000Z");
    assert.equal(fact?.invoiceSettledAt, "2026-12-10T16:01:00.000Z");
    const { recordedOrderSummary } = await import("../../modules/reporting/orders");
    const summary = recordedOrderSummary([{ id: "order_verified_noncard", status: "paid", paymentMode: "stripe", amountMinor,
      currency: "usd", paidAt: fact?.paidAt }], 7, new Date("2026-12-16T00:00:00Z"));
    assert.equal(summary.daily.find(day => day.date === "2026-12-10")?.recordedOrders, 1);
    assert.equal(summary.daily.find(day => day.date === "2026-12-11")?.recordedOrders, 0);
  } finally { stripe.invoicePayments.list = original; }
});

test("a legacy USD charge may book in HKD but the balance record must belong to its exact charge", async () => {
  const { checkoutChargeSettlement } = await import("../../services/stripeOrderSettlement");
  const intent = "pi_fixture_fx", customer = "cus_fixture_fx";
  const captured = testCapturedPayment(intent, customer, 4900, paidSeconds);
  Object.assign(captured.latest_charge.balance_transaction, { currency: "hkd", amount: 38220, exchange_rate: 7.8 });
  charges.set(intent, captured);
  const session = { mode: "payment", status: "complete", payment_status: "paid", livemode: false,
    currency: "usd", amount_total: 4900, payment_intent: intent, customer } as Stripe.Checkout.Session;
  const fact = await checkoutChargeSettlement(session);
  assert.equal(fact.currency, "usd");
  assert.equal(fact.amountMinor, 4900);
  captured.latest_charge.balance_transaction.source = "ch_other";
  await assert.rejects(checkoutChargeSettlement(session), /settlement record/);
});
