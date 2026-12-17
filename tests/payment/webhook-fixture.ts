import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ProductOrder } from "@/contracts/product";
import { COURSE_ID, PLAN_ID, writeProductData } from "../unit/helpers/my-learning";

export const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
export const day = 86400;
const token = () => randomBytes(24).toString("hex");

// Keep every notification on the real HTTP handler, event store and grant path.
// Only the provider and a pre-existing local snapshot are synthetic.
export async function checkoutFixture(t: TestContext) {
  const cwd = process.cwd(), env = process.env;
  const root = await mkdtemp(join(tmpdir(), "lg-webhook-ordering-"));
  let networkAttempts = 0;
  const blocked = () => {
    networkAttempts++;
    throw new Error("Unexpected network access in offline Stripe tests");
  };
  t.after(async () => {
    process.chdir(cwd);
    process.env = env;
    await rm(root, { recursive: true, force: true });
    assert.equal(networkAttempts, 0, "unexpected network access, including caught failures");
  });
  t.mock.method(Socket.prototype, "connect", blocked);
  t.mock.method(globalThis, "fetch", blocked);
  t.mock.method(http, "request", blocked);
  t.mock.method(https, "request", blocked);
  const secret = "whsec_" + token();
  process.env = { PATH: env.PATH, HOME: root, NODE_ENV: "test", APP_ENV: "SIT", STORAGE_BACKEND: "local",
    PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_WEBHOOK_SECRET: secret, STRIPE_SECRET_KEY: "sk_test_" + token() };
  process.chdir(root);

  const store = await import("@/services/productStore");
  const { POST } = await import("@/app/api/payment/webhook/route");
  const stripe = (await import("@/services/stripeClient")).getStripe();
  const { defaultData } = await import("@/services/productDefaults");
  const { dataMigrations } = await import("@/db/data-migrations/index");
  const now = Math.floor(Date.now() / 1000), current = now - day, start = now - 170 * day, end = current + 183 * day;
  const userId = "student", customer = "cus_checkout", subscriptionId = "sub_checkout";
  const order: ProductOrder = {
    id: "order_checkout", quoteId: "quote_checkout", userId, planId: PLAN_ID, kind: "purchase",
    amountMinor: 4900, currency: "usd", status: "pending", paymentMode: "stripe", createdAt: iso(start),
    stripeCheckoutSessionId: "cs_checkout",
    price: { stripePriceId: "price_a", lookupKey: "lookup_a", termMonths: 6, amountMinor: 4900, currency: "usd" },
  };
  const data = defaultData();
  data.dataMigrations = dataMigrations.map(m => m.id);
  data.users = [{ id: userId, status: "active", email: "student@example.test", nickname: "QA", locale: "en-GB",
    emailVerifiedAt: iso(start), passwordHash: null, role: "student", createdAt: iso(start) }];
  data.orders = [order];
  const metadata = { app: "learning_guide", userId, planId: PLAN_ID, quoteId: order.quoteId, orderId: order.id };
  const subscription = {
    id: subscriptionId, customer, metadata, livemode: false, status: "active", cancel_at_period_end: false,
    items: { data: [{ price: { id: "price_a" }, current_period_start: start, current_period_end: current }] },
  };
  const session = {
    id: order.stripeCheckoutSessionId!, metadata, customer, subscription, livemode: false, invoice: "in_first",
    mode: "subscription", status: "complete", payment_status: "paid", currency: "usd", amount_total: 4900,
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_a" } }] },
  };
  const invoice = (id: string, start: number, end: number, reason: string, amount = 4900) => ({
    id, subscription: subscriptionId, customer, livemode: false, currency: "usd", status: "paid", billing_reason: reason,
    amount_paid: amount, amount_due: amount, status_transitions: { paid_at: start },
    payment_intent: amount ? "pi_" + id : null,
    lines: { has_more: false, data: [{ period: { start, end }, pricing: { price_details: { price: "price_a" } } }] },
  });
  const first = invoice(session.invoice, start, current, "subscription_create");
  const renewal = invoice("in_renewal", current, end, "subscription_cycle");
  const invoices = [first, renewal];
  const provider = { listAvailable: true, listRequests: 0, paymentsVisible: true };
  t.mock.method(stripe.invoices, "retrieve", async (id: string) => {
    const row = invoices.find(item => item.id === id);
    assert.ok(row, id);
    return row;
  });
  t.mock.method(stripe.subscriptions, "retrieve", async (id: string) => {
    if (id === "sub_previous") return { ...subscription, id, status: "canceled" };
    assert.equal(id, subscriptionId);
    return subscription;
  });
  t.mock.method(stripe.checkout.sessions, "list", async () => {
    provider.listRequests++;
    if (!provider.listAvailable) throw new Error("Checkout listing temporarily unavailable");
    return { data: [session], has_more: false };
  });
  t.mock.method(stripe.checkout.sessions, "retrieve", async (id: string) => {
    assert.equal(id, session.id);
    return session;
  });
  t.mock.method(stripe.invoicePayments, "list", async ({ invoice }: { invoice: string }) => {
    const row = invoices.find(item => item.id === invoice);
    assert.ok(row, invoice);
    if (!row.amount_paid || !provider.paymentsVisible) return { data: [], has_more: false };
    return { data: [{ id: "inpay_" + invoice, invoice, status: "paid", livemode: false,
      currency: row.currency, amount_paid: row.amount_paid, status_transitions: row.status_transitions,
      payment: { type: "payment_intent", payment_intent: "pi_" + invoice } }], has_more: false };
  });
  t.mock.method(stripe.paymentIntents, "retrieve", async (id: string) => {
    const row = invoices.find(item => "pi_" + item.id === id);
    assert.ok(row, id);
    return { id, currency: row.currency, customer: row.customer, amount_received: row.amount_paid, status: "succeeded", livemode: false };
  });

  async function deliver(id: string, type: string, object: object, created = now, expected: 200 | 400 | 500 = 200) {
    const payload = JSON.stringify({ id, object: "event", type, created, livemode: false, data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    const response = await POST(new Request("http://localhost/api/payment/webhook", {
      method: "POST", headers: { "stripe-signature": signature }, body: payload,
    }));
    const body = await response.json();
    assert.equal(response.status, expected, id + " " + type + " " + (body.code ?? response.status));
    assert.equal(body.ok, expected === 200, id);
    if (expected === 400) assert.equal(body.code, "invalid_request", id);
    if (expected === 500) assert.equal(body.code, "payment_sync_failed", id);
  }

  return { start, current, end, now, data, order, store, customer, metadata, subscription, session,
    provider, first, renewal, invoices, invoice, stripe, deliver, seed: () => writeProductData(data),
    access: () => store.checkEntitlement(userId, COURSE_ID) };
}

export async function upgradeFixture(t: TestContext) {
  const fixture = await checkoutFixture(t);
  const { order, customer, metadata, session, current, end, start, first, data, invoice, stripe, subscription } = fixture;
  const oldPlan = "european-humanities-pc-6";
  const common = { userId: order.userId, planId: oldPlan, courseId: "*", scope: "category", scopeId: "European Humanities",
    device: "pc", source: "purchase", validFrom: iso(start), validTo: iso(end) } as const;
  data.subscriptions = [{ ...common, id: "previous", stripeCustomerId: customer, stripeSubscriptionId: "sub_previous",
    state: "active", cancelAtPeriodEnd: false }];
  data.entitlements = [{ ...common, id: "grant_previous", subscriptionId: "previous", sourceOrderId: "order_previous", state: "active" }];
  data.orders.push({ ...order, id: "order_previous", quoteId: "quote_previous", amountMinor: 6900, status: "paid",
    planId: oldPlan, servicePeriodStart: common.validFrom, servicePeriodEnd: common.validTo,
    price: { ...order.price!, stripePriceId: "price_previous", amountMinor: 6900 },
    stripeSubscriptionId: "sub_previous", stripeCheckoutSessionId: "cs_previous" });
  Object.assign(order, { kind: "upgrade", sourceSubscriptionId: "previous", planId: "everything-pc-6",
    createdAt: iso(current), amountMinor: 3000, price: { ...order.price!, amountMinor: 9900 },
    upgradeCredit: { strategy: "new_subscription_credit", customerId: customer, sourceOrderId: "order_previous",
      sourceStripeSubscriptionId: "sub_previous", sourcePriceId: "price_previous", sourcePeriodEnd: end,
      couponId: "coupon_credit", productId: "prod_all", listAmountMinor: 9900, creditMinor: 6900, amountDueMinor: 3000 },
  } satisfies Partial<ProductOrder>);
  Object.assign(metadata, { kind: "upgrade_credit", planId: order.planId, source_order_id: "order_previous", source_subscription_id: "sub_previous" });
  Object.assign(session, { amount_total: 3000, amount_subtotal: 9900, total_details: { amount_shipping: 0, amount_tax: 0, amount_discount: 6900 },
    discounts: [{ coupon: "coupon_credit" }] });
  Object.assign(subscription.items.data[0], { current_period_start: current, current_period_end: end });
  Object.assign(first, invoice(first.id, current, end, "subscription_create", 3000), {
    subtotal: 9900, total: 3000, total_discount_amounts: [{ amount: 6900 }], discounts: [{ source: { coupon: "coupon_credit" } }],
  });
  const charge = { id: "ch_upgrade", currency: "usd", amount: 3000, livemode: false, payment_intent: "pi_in_first" };
  t.mock.method(stripe.charges, "retrieve", async (id: string) => {
    assert.equal(id, charge.id);
    return charge;
  });
  t.mock.method(stripe.refunds, "list", async () => ({
    has_more: false, data: [{ id: "re_upgrade", charge: charge.id, amount: 3000, currency: "usd", status: "succeeded" }],
  }));
  return { ...fixture, charge };
}
