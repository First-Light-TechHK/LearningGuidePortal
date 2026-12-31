import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type Stripe from "stripe";
import { validateStripeBillingPeriod, validateStripePrice } from "../../services/stripePrices";

const originalCwd = process.cwd();
let directory: string;
let store: typeof import("../../services/productStore");
let handler: typeof import("../../app/api/payment/webhook/route");
let client: typeof import("../../services/stripeClient");
let count = 0;
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-stripe-sandbox-"));
  process.chdir(directory);
  Object.assign(process.env, { APP_ENV: "DEV", STORAGE_BACKEND: "local", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: "whsec_fixture", EMAIL_VERIFICATION_REQUIRED: "0" });
  store = await import("../../services/productStore");
  client = await import("../../services/stripeClient");
  handler = await import("../../app/api/payment/webhook/route");
});
after(async () => { process.chdir(originalCwd); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

const price = { id: "price_fixture", active: true, livemode: false, type: "recurring", billing_scheme: "per_unit", unit_amount: 7800, currency: "usd", recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } } as Stripe.Price;
test("Checkout overrides multi-currency and adaptive defaults without changing live merchant settings", async t => {
  const sandbox = process.env.STRIPE_SANDBOX;
  t.after(() => { process.env.STRIPE_SANDBOX = sandbox; });
  const calls = t.mock.method(client.getStripe().checkout.sessions, "create", async (params: Stripe.Checkout.SessionCreateParams) =>
    ({ currency: params.currency, metadata: params.metadata, adaptive_pricing: params.adaptive_pricing }));
  for (const flag of ["1", "0"]) {
    process.env.STRIPE_SANDBOX = flag;
    await client.createUsdCheckoutSession({ mode: "subscription", currency: "cny", adaptive_pricing: { enabled: true },
      metadata: { orderId: "order_fixture", checkoutCurrency: "cny" } }, "fixture-" + flag);
    const params = calls.mock.calls.at(-1)!.arguments[0] as Stripe.Checkout.SessionCreateParams;
    assert.equal(params.currency, "usd");
    assert.deepEqual(params.adaptive_pricing, { enabled: false });
    assert.deepEqual(params.managed_payments, flag === "1" ? { enabled: false } : undefined);
    assert.deepEqual(params.metadata, { orderId: "order_fixture", checkoutCurrency: "usd" });
  }
});

test("Checkout never hands out a link with conflicting currency or localisation evidence", async t => {
  let response: Partial<Stripe.Checkout.Session>;
  t.mock.method(client.getStripe().checkout.sessions, "create", async () => response);
  for (const override of [{ currency: "cny" }, { currency: null }, { metadata: null },
    { adaptive_pricing: { enabled: true } }, { managed_payments: { enabled: true } },
    { presentment_details: { presentment_amount: 26000, presentment_currency: "cny" } }]) {
    response = { metadata: { checkoutCurrency: "usd" }, currency: "usd", url: "https://checkout.stripe.com/fixture", ...override };
    await assert.rejects(client.createUsdCheckoutSession({ mode: "payment" }, "fixture"), { code: "payment_unavailable" });
  }
});

test("annual price validates; accidental monthly, live, amount and currency mismatches fail", () => {
  assert.equal(validateStripePrice(price, { months: 12, amountMinor: 7800 }).id, price.id);
  assert.throws(() => validateStripePrice({ ...price, recurring: { ...price.recurring!, interval: "month" } }, { months: 12 }));
  assert.throws(() => validateStripePrice({ ...price, livemode: true }, { months: 12 }));
  assert.throws(() => validateStripePrice(price, { months: 12, amountMinor: 3900 }));
  assert.throws(() => validateStripePrice({ ...price, currency: "hkd" }, { months: 12 }));
});

test("T01-T08 T26-T27: replacement periods require an explicit internal Stripe sandbox and test Price", () => {
  const original = { ...process.env };
  try {
    for (const [app, storage] of [["DEV", "local"], ["DEV", "postgresql"], ["SIT", "postgresql"], ["UAT", "postgresql"]]) {
      Object.assign(process.env, { APP_ENV: app, STORAGE_BACKEND: storage });
      for (const [interval, interval_count] of [["day", 1], ["day", 6], ["day", 31], ["week", 1], ["week", 4], ["month", 6], ["month", 12], ["year", 1]] as const) {
        const remote = { ...price, recurring: { ...price.recurring!, interval, interval_count } };
        assert.deepEqual(validateStripeBillingPeriod(remote, { months: 6, period: "catalogue" }), { interval, intervalCount: interval_count });
        assert.throws(() => validateStripeBillingPeriod({ ...remote, livemode: true }, { months: 6, period: "catalogue" }));
      }
    }
    const short = { ...price, recurring: { ...price.recurring!, interval: "day" as const, interval_count: 31 } };
    assert.throws(() => validateStripePrice(short, { months: 6 }), "a legacy quote has no proof of a day-based term");
    for (const app of ["SANDBOX", "PROD", "PPE", "", "unknown", "DEV", "SIT", "UAT"]) {
      for (const flag of ["0", "", "true", "1"]) {
        Object.assign(process.env, { APP_ENV: app, STRIPE_SANDBOX: flag });
        if (flag === "1" && ["DEV", "SIT", "UAT"].includes(app)) continue;
        assert.throws(() => validateStripePrice(short, { months: 6, period: "catalogue" }));
        assert.equal(validateStripePrice(price, { months: 12, period: "catalogue" }).id, price.id);
      }
    }
  } finally { process.env = original; }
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
  const payload = JSON.stringify({ id, type, object: "event", livemode: live, data: { object } });
  const signature = client.getStripe().webhooks.generateTestHeaderString({ payload, secret: "whsec_fixture" });
  return handler.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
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
  const invoice = { id: `in_fixture_${count}`, amount_paid: 9900, billing_reason: "subscription_create", parent: { subscription_details: { subscription: f.object.subscription } } };
  try {
    stripe.subscriptions.retrieve = (async () => { throw new Error("Temporary provider failure"); }) as typeof retrieve;
    assert.equal((await event("invoice.paid", invoice, id)).status, 500);
    stripe.subscriptions.retrieve = (async () => ({ status: "active", items: { data: [{ current_period_start: 1800000000, current_period_end: 1815552000 }] } })) as unknown as typeof retrieve;
    assert.equal((await event("invoice.paid", invoice, id)).status, 200);
    assert.equal((await event("invoice.paid", invoice, id)).status, 200);
    const order = await store.getOrderForUser(f.user.id, f.order.id);
    assert.equal(order?.stripeInvoiceId, invoice.id);
    assert.equal(order?.servicePeriodEnd, new Date(1815552000 * 1000).toISOString());
  } finally { stripe.subscriptions.retrieve = retrieve; }
});

test("an invoice without an explicit subscription_create reason cannot claim the initial order", async () => {
  const f = await fixture();
  await event("checkout.session.completed", f.object);
  const stripe = client.getStripe(), retrieve = stripe.subscriptions.retrieve;
  const invoice = { id: `in_unknown_reason_${count}`, amount_paid: 9900, parent: { subscription_details: { subscription: f.object.subscription } } };
  try {
    stripe.subscriptions.retrieve = (async () => ({ status: "active", items: { data: [{ current_period_start: 1800000000, current_period_end: 1815552000 }] } })) as unknown as typeof retrieve;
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
