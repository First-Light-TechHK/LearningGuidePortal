import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";

test("Stripe webhook authenticates the original bytes before processing payment events", async t => {
  const secret = () => "whsec_" + randomBytes(32).toString("hex");
  const signingSecret = secret();
  const config = {
    APP_ENV: "SIT",
    STORAGE_BACKEND: "local",
    STRIPE_SANDBOX: "1",
    STRIPE_SECRET_KEY: "sk_test_" + randomBytes(24).toString("hex"),
    STRIPE_WEBHOOK_SECRET: signingSecret,
  };
  for (const [key, value] of Object.entries(config)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const { POST } = await import("@/app/api/payment/webhook/route");
  const { getStripe } = await import("@/services/stripeClient");
  const { webhooks } = getStripe();
  // This event is ignored after verification. No Stripe lookup or order write is needed.
  const payload = (amount: number, live = false) => JSON.stringify({
    id: "evt_signature_control", object: "event", type: "payment_intent.created", livemode: live,
    data: { object: { id: "pi_signature_control", object: "payment_intent", amount, currency: "usd" } },
  }, null, 2);
  const now = Math.floor(Date.now() / 1000);
  const sign = (body: string, key = signingSecret, timestamp = now) =>
    webhooks.generateTestHeaderString({ payload: body, secret: key, timestamp });
  const body = payload(3900);
  const signature = sign(body);
  const live = payload(3900, true);
  const invalid = { ok: false, code: "invalid_signature" };

  for (const [name, raw, header, status, expected] of [
    ["valid test event", body, signature, 200, { ok: true, ignored: true }],
    ["missing signature with a configured endpoint", body, undefined, 400, invalid],
    ["another endpoint's signing secret", body, sign(body, secret()), 400, invalid],
    ["only whitespace changed", body + "\n", signature, 400, invalid],
    ["amount changed after signing", payload(3901), signature, 400, invalid],
    ["correctly signed but expired", body, sign(body, signingSecret, now - 600), 400, invalid],
    ["correctly signed live event in sandbox", live, sign(live), 400, { ok: false, code: "invalid_request" }],
  ] as const) {
    await t.test(name, async () => {
      const response = await POST(new Request("http://localhost/api/payment/webhook", {
        method: "POST", body: raw, headers: header ? { "stripe-signature": header } : undefined,
      }));
      assert.equal(response.status, status);
      assert.deepEqual(await response.json(), expected);
    });
  }
});

test("official signature does not override the deployed Stripe mode, including legacy events", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const secret = "whsec_" + randomBytes(32).toString("hex");
  const { POST } = await import("@/app/api/payment/webhook/route");
  const { getStripe } = await import("@/services/stripeClient");
  for (const [environment, live] of [
    ["PROD", true], ["PRODUCTION", true], ["PPE/PROD", true],
    ["DEV", false], ["SIT", false], ["UAT", false], ["SANDBOX", false],
  ] as const) {
    Object.assign(process.env, { APP_ENV: environment, STORAGE_BACKEND: "local",
      STRIPE_SANDBOX: live || environment === "DEV" ? "0" : "1",
      STRIPE_SECRET_KEY: (live ? "sk_live_" : "sk_test_") + randomBytes(24).toString("hex"),
      STRIPE_WEBHOOK_SECRET: secret });
    const { webhooks } = getStripe();
    for (const [livemode, objectMode, expected] of [
      [live, live, 200], [!live, !live, 400], [live, !live, 400], [undefined, live, 400], [String(live), live, 400],
    ] as const) {
      // Unknown events have no side effects. Even they must pass the mode check before dispatch.
      const body = JSON.stringify({ id: "evt_mode", object: "event", type: "payment_intent.created",
        livemode, data: { object: { id: "pi_mode", livemode: objectMode } } });
      const header = webhooks.generateTestHeaderString({ payload: body, secret });
      const response = await POST(new Request("http://localhost/api/payment/webhook", {
        method: "POST", body, headers: { "stripe-signature": header },
      }));
      assert.equal(response.status, expected, environment + " signed mode " + String(livemode) + "/" + String(objectMode));
      if (expected === 400) assert.equal((await response.json()).code, "invalid_request");
    }
    const { processLegacyStripeEvent } = await import("@/services/stripeLegacyWebhookService");
    await assert.rejects(processLegacyStripeEvent({ type: "checkout.session.completed", livemode: !live,
      data: { object: { payment_status: "unpaid" } } } as unknown as import("stripe").default.Event), /mode mismatch/i);
  }
});

test("a wrong Stripe API key mode is blocked before a request can be sent", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const { getStripe } = await import("@/services/stripeClient");
  for (const [env, sandbox, prefix] of [
    ["PROD", "0", "sk_test_"], ["PPE/PROD", "1", "sk_test_"], ["PROD", "1", "sk_live_"],
    ["DEV", "0", "sk_live_"], ["SIT", "0", "sk_live_"], ["UAT", "1", "sk_live_"],
    ["SANDBOX", "1", "sk_live_"], ["unrecognised", "0", "sk_live_"],
  ] as const) {
    Object.assign(process.env, { APP_ENV: env, STRIPE_SANDBOX: sandbox,
      STRIPE_SECRET_KEY: prefix + randomBytes(24).toString("hex") });
    assert.throws(() => getStripe(), /mode mismatch/i, env);
  }
});

test("active refresh, upgrades, renewal and refunds reject the wrong provider mode before mutating orders", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const { getStripe } = await import("@/services/stripeClient");
  const { reconcileStripeCheckout } = await import("@/services/stripeCheckoutPayment");
  const { reconcileCreditUpgradeCheckout } = await import("@/services/stripeCreditUpgradePayment");
  const { reconcileStripeUpgradeInvoice } = await import("@/services/stripeUpgradePayment");
  const { reconcileStripeRefund } = await import("@/services/stripeRefundPayment");
  const { POST } = await import("@/app/api/payment/webhook/route");
  const secret = "whsec_" + randomBytes(32).toString("hex");
  for (const live of [true, false]) {
    Object.assign(process.env, { APP_ENV: live ? "PROD" : "UAT", STORAGE_BACKEND: "local",
      STRIPE_SANDBOX: live ? "0" : "1", STRIPE_SECRET_KEY: (live ? "sk_live_" : "sk_test_") + randomBytes(24).toString("hex"),
      STRIPE_WEBHOOK_SECRET: secret });
    const stripe = getStripe();
    const command = { id: "check", type: "order.checkout.retrieved" };
    const wrongMode = { id: "foreign", livemode: !live };
    const mismatch = /mode mismatch/i;
    t.mock.method(stripe.checkout.sessions, "retrieve", async () => wrongMode);
    t.mock.method(stripe.charges, "retrieve", async () => wrongMode);
    t.mock.method(stripe.invoices, "retrieve", async () => wrongMode);
    t.mock.method(stripe.subscriptions, "retrieve", async () => wrongMode);

    await assert.rejects(reconcileStripeCheckout(command, wrongMode.id), mismatch);
    await assert.rejects(reconcileCreditUpgradeCheckout(command, wrongMode.id), mismatch);
    await assert.rejects(reconcileStripeUpgradeInvoice(command, wrongMode as import("stripe").default.Invoice), mismatch);
    await assert.rejects(reconcileStripeRefund({
      type: "charge.refunded", livemode: live, data: { object: { id: wrongMode.id, livemode: live } },
    } as unknown as import("stripe").default.Event), mismatch);

    for (const type of ["invoice.paid", "customer.subscription.updated", "customer.subscription.pending_update_applied"]) {
      const body = JSON.stringify({ id: "evt_mode_control", object: "event", type, livemode: live,
        data: { object: { id: wrongMode.id, livemode: live } } });
      const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret });
      const response = await POST(new Request("http://localhost/api/payment/webhook", {
        method: "POST", headers: { "stripe-signature": signature }, body,
      }));
      assert.equal(response.status, 400, type);
      assert.equal((await response.json()).code, "invalid_request", type);
    }
  }
});

test("changing the configured Stripe key cannot reuse a client bound to another mode", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const { getStripe } = await import("@/services/stripeClient");
  const { isProductionEnvironment, stripePaymentMode, runtimeConfiguration } = await import("@/services/runtimeConfig");
  Object.assign(process.env, { APP_ENV: "DEV", PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1",
    STRIPE_SECRET_KEY: "sk_test_" + randomBytes(24).toString("hex") });
  const sandbox = getStripe();
  assert.equal(getStripe(), sandbox);
  Object.assign(process.env, { APP_ENV: "PRODUCTION", STRIPE_SANDBOX: "0" });
  assert.equal(isProductionEnvironment(), true);
  assert.equal(runtimeConfiguration().payment.configured, false);
  assert.throws(() => getStripe(), /mode mismatch/i);
  process.env.STRIPE_SECRET_KEY = "sk_live_" + randomBytes(24).toString("hex");
  const live = getStripe();
  assert.notEqual(live, sandbox);
  assert.equal(getStripe(), live);
  delete process.env.APP_ENV;
  Object.assign(process.env, { NODE_ENV: "production" });
  assert.equal(stripePaymentMode(), null);
  assert.throws(() => getStripe(), /mode mismatch/i);
});

test("the same environment rule covers prices, outstanding invoices and operator refunds", async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  const { getStripe, getSubscriptionPaymentUrl, createFullRefund } = await import("@/services/stripeClient");
  const { validateStripePrice } = await import("@/services/stripePrices");
  const { validateUpgradePrice } = await import("@/services/stripePriceService");
  for (const live of [true, false]) {
    Object.assign(process.env, { APP_ENV: live ? "PROD" : "DEV", STRIPE_SANDBOX: "0",
      STRIPE_SECRET_KEY: (live ? "sk_live_" : "sk_test_") + randomBytes(24).toString("hex") });
    const stripe = getStripe();
    const price = { id: "price_fixture", active: true, livemode: !live, type: "recurring", billing_scheme: "per_unit",
      currency: "usd", unit_amount: 6000, recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } } as import("stripe").default.Price;
    assert.throws(() => validateStripePrice(price, { months: 6 }), /mode mismatch/i);
    assert.throws(() => validateUpgradePrice({ ...price, type: "one_time", recurring: null }, 6));
    const invoice = { status: "open", livemode: !live, hosted_invoice_url: "https://invoice.stripe.com/i/fixture" };
    const sub = { id: "sub_fixture", customer: "cus_fixture", livemode: live, latest_invoice: invoice };
    t.mock.method(stripe.subscriptions, "retrieve", async () => sub);
    await assert.rejects(getSubscriptionPaymentUrl(sub.id, sub.customer), /mode mismatch/i);
    invoice.livemode = live;
    assert.equal(await getSubscriptionPaymentUrl(sub.id, sub.customer), invoice.hosted_invoice_url);
    sub.livemode = !live;
    await assert.rejects(getSubscriptionPaymentUrl(sub.id, sub.customer), /mode mismatch/i);
    t.mock.method(stripe.paymentIntents, "retrieve", async () => ({ id: "pi_fixture", livemode: !live }));
    const refund = t.mock.method(stripe.refunds, "create", async () => ({ id: "re_fixture", status: "succeeded" }));
    await assert.rejects(createFullRefund("pi_fixture"), /mode mismatch/i);
    assert.equal(refund.mock.callCount(), 0);
  }
});
