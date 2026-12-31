import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import { COURSE_PLAN, isolate } from "./harness";
import { writeProductData } from "../unit/helpers/my-learning";

const userId = "historical-user", id = "historical-order", token = randomUUID();
const metadata = { app: "learning_guide", environment: "LOCAL", userId, orderId: id, kind: "purchase",
  planId: COURSE_PLAN, quoteId: "historical-quote" };
const owner = { currency: "cny", livemode: false, customer: "cus_historical" };
const start = Math.floor(Date.now() / 1000) - 120, end = start + 86400;
const iso = (timestamp: number) => new Date(timestamp * 1000).toISOString();
const list = <T>(...data: T[]) => ({ data, has_more: false });
let restore: () => Promise<void>;
let api: typeof import("../../app/api/integration/orders/[id]/resolve-payment/route");
let service: typeof import("../../modules/order-management/backofficeService");
let store: typeof import("../../services/productStore");
const detail = () => service.backofficeOrderDetail(id, 2);
const submit = (revision: string, action = "accept_historical", auth: string = token) =>
  api.POST(new Request("http://localhost/api/integration/orders/" + id + "/resolve-payment", {
    method: "POST", headers: { authorization: "Bearer " + auth }, body: JSON.stringify({ operatorId: "staff-1", revision, action }),
  }), { params: Promise.resolve({ id }) });
let refund = 0, renews = false, localPrice = 26000, foreign = false;
const previousToken = process.env.PORTAL_ORDERS_TOKEN;

beforeEach(async () => {
  ({ restore } = await isolate("lg-history-"));
  Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_offline_historical",
    PORTAL_ORDERS_TOKEN: token });
  api = await import("../../app/api/integration/orders/[id]/resolve-payment/route");
  service = await import("../../modules/order-management/backofficeService");
  store = await import("../../services/productStore");
  const data = await store.ensureProductData();
  data.users = [{ id: userId, email: "history@example.test", passwordHash: null, nickname: "Learner", locale: "en-GB",
    role: "student", status: "active", emailVerifiedAt: iso(start), createdAt: iso(start) }];
  data.subscriptions = []; data.entitlements = []; data.orderActivities = [];
  data.orders = [{ id, userId, quoteId: metadata.quoteId, planId: COURSE_PLAN, currency: "usd", amountMinor: 3900,
    createdAt: iso(start), status: "pending", stripeCheckoutSessionId: "cs_historical", paymentMode: "stripe",
    stripeEnvironment: "LOCAL", kind: "purchase", price: { stripePriceId: "price_historical", amountMinor: 3900,
      termMonths: 6, currency: "usd", lookupKey: "historical", billingPeriod: { interval: "day", intervalCount: 1 } },
    reconciliation: { state: "review", checkedAt: iso(start), retryCount: 1, actualAmountMinor: 26000, actualCurrency: "cny",
      actualInvoiceId: "in_historical", actualPaymentIntentId: "pi_historical", actualSubscriptionId: "sub_historical",
      actualCustomerId: owner.customer, actualPaidAt: iso(start), paymentConfirmed: true, errorCode: "payment_mismatch" } }];
  await writeProductData(data);
  const stripe = (await import("../../services/stripeClient")).getStripe();
  refund = 0; renews = false; localPrice = 26000; foreign = false;
  const price = { id: "price_historical", livemode: false, currency: "usd", unit_amount: 3900, type: "recurring",
    billing_scheme: "per_unit", recurring: { interval: "day", interval_count: 1 } };
  Object.assign(stripe.checkout.sessions, { retrieve: async () => ({ ...owner, id: "cs_historical", mode: "subscription",
    subscription: "sub_historical", invoice: "in_historical", payment_status: "paid", status: "complete", amount_total: 26000,
    line_items: list({ currency: "cny", amount_total: 26000, quantity: 1, price }), client_reference_id: id,
    metadata: foreign ? { ...metadata, userId: "other" } : metadata }) });
  Object.assign(stripe.invoices, { retrieve: async () => ({ ...owner, id: "in_historical", status: "paid", amount_paid: 26000,
    total: 26000, amount_due: 26000, billing_reason: "subscription_create", collection_method: "charge_automatically",
    parent: { subscription_details: { subscription: "sub_historical", metadata } }, status_transitions: { paid_at: start },
    lines: list({ amount: 26000, period: { start, end }, pricing: { price_details: { price: price.id } } }) }) });
  Object.assign(stripe.subscriptions, { retrieve: async () => ({ ...owner, id: "sub_historical", status: "active", metadata,
    cancel_at_period_end: !renews, latest_invoice: "in_historical", items: list({ price, current_period_start: start, current_period_end: end }) }) });
  Object.assign(stripe.prices, { retrieve: async () => ({ ...price, currency_options: { cny: { unit_amount: localPrice } } }) });
  Object.assign(stripe.invoicePayments, { list: async () => list({ currency: "cny", status: "paid", invoice: "in_historical",
    payment: { payment_intent: "pi_historical" }, amount_paid: 26000 }) });
  Object.assign(stripe.paymentIntents, { retrieve: async () => ({ ...owner, id: "pi_historical", status: "succeeded", amount_received: 26000,
    latest_charge: { ...owner, id: "ch_historical", paid: true, captured: true, payment_intent: "pi_historical", amount: 26000 } }) });
  Object.assign(stripe.refunds, { list: async () => refund ? list({ id: "re_historical", charge: "ch_historical", status: "succeeded",
    payment_intent: "pi_historical", currency: "cny", amount: refund }) : list() });
});

afterEach(async () => {
  await restore();
  if (previousToken === undefined) delete process.env.PORTAL_ORDERS_TOKEN;
  else process.env.PORTAL_ORDERS_TOKEN = previousToken;
});

test("G09 confirms an original foreign Price only once and preserves the original term and USD quote", async () => {
  const row = await detail();
  assert.equal(row.orderStatus, "review");
  assert.equal(row.stripeInvoiceId, "in_historical");
  assert.equal(row.paymentDate, iso(start));
  assert.ok(row.reviewRevision && row.canAcceptHistoricalPayment);
  const response = await submit(row.reviewRevision);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).order.orderStatus, "paid");
  assert.equal((await submit(row.reviewRevision)).status, 200);
  const data = await store.readProductData();
  assert.equal(data.orders[0].amountMinor, 3900);
  assert.equal(data.orders[0].reconciliation?.actualAmountMinor, 26000);
  assert.equal(data.subscriptions.length, 1);
  assert.equal(data.subscriptions[0].validTo, iso(end));
  assert.equal(data.subscriptions[0].cancelAtPeriodEnd, true);
  assert.equal(data.entitlements.length, 1);
  assert.equal(data.entitlements[0].sourceOrderId, id);
  assert.equal(data.orderActivities.filter(item => item.action === "accept_historical").length, 1);
  refund = 26000;
  assert.equal((await submit((await detail()).reviewRevision!, "verify_refund")).status, 200);
  assert.equal((await store.readProductData()).entitlements[0].state, "revoked");
});

test("G09 denies invalid token, malformed requests, stale review and wrong customer identity", async () => {
  const revision = (await detail()).reviewRevision!;
  assert.equal((await submit(revision, "accept_historical", "invalid")).status, 401);
  assert.equal((await submit(revision, "force")).status, 400);
  assert.equal((await submit("0".repeat(64))).status, 409);
  foreign = true;
  assert.equal((await submit(revision)).status, 409);
  assert.equal((await store.readProductData()).entitlements.length, 0);
});

test("G09 does not accept a re-priced charge, renewal risk, another subscription, or a refunded payment", async () => {
  const revision = (await detail()).reviewRevision!;
  localPrice = 25999;
  assert.equal((await submit(revision)).status, 409);
  localPrice = 26000; renews = true;
  assert.equal((await submit(revision)).status, 409);
  renews = false; refund = 26000;
  assert.equal((await submit(revision)).status, 409);
  refund = 0;
  await store.editProductData(data => {
    data.subscriptions.push(store.subscriptionForPlan(userId, data.plans.find(plan => plan.id === COURSE_PLAN)!, "purchase", iso(start), iso(end)));
  });
  assert.equal((await submit(revision)).status, 409);
  assert.equal((await store.readProductData()).entitlements.length, 0);
});

test("USD ledger refunds require exact CNY presentment evidence and never authorise manual access", async () => {
  const stripe = (await import("../../services/stripeClient")).getStripe();
  const revision = (await detail()).reviewRevision!;
  const usd = { ...owner, currency:"usd" }, intent = "pi_historical";
  const session = await stripe.checkout.sessions.retrieve("cs_historical");
  const invoice = await stripe.invoices.retrieve("in_historical");
  const sub = await stripe.subscriptions.retrieve("sub_historical");
  let shown = 25999, returned = 3900;
  Object.assign(stripe.checkout.sessions, { retrieve: async () => ({ ...session, ...usd, amount_total:3900,
    line_items:list({ ...session.line_items!.data[0], currency:"usd", amount_total:3900 }),
    presentment_details:{presentment_currency:"cny", presentment_amount:shown} }) });
  Object.assign(stripe.invoices, {retrieve:async()=>({...invoice,...usd, amount_paid:3900,amount_due:3900,total:3900,
    lines:list({...invoice.lines.data[0], amount:3900})})});
  Object.assign(stripe.subscriptions, {retrieve:async()=>({...sub,...usd})});
  Object.assign(stripe.invoicePayments, {list:async()=>list({currency:"usd",status:"paid",invoice:invoice.id,
    payment:{payment_intent:intent},amount_paid:3900})});
  Object.assign(stripe.paymentIntents, {retrieve:async()=>({...usd,id:intent,status:"succeeded",amount_received:3900,
    latest_charge:{...usd,id:"ch_historical",paid:true,captured:true,payment_intent:intent,amount:3900}})});
  Object.assign(stripe.refunds, {list:async()=>list({id:"re_historical",charge:"ch_historical",status:"succeeded",
    payment_intent:intent,currency:"usd",amount:returned})});
  assert.equal((await submit(revision,"verify_refund")).status,409);
  shown = 26000;
  assert.equal((await submit(revision)).status,409);
  returned = 3899;
  assert.equal((await submit(revision,"verify_refund")).status,409);
  returned = 3900;
  assert.equal((await submit(revision,"verify_refund")).status,200);
  assert.equal((await detail()).orderStatus,"refunded");
  assert.equal((await detail()).actualAmountMinor,26000);
  assert.equal((await store.readProductData()).entitlements.length,0);
});

test("T71 verification reads an existing full refund and never grants access or converts the USD quote", async () => {
  const revision = (await detail()).reviewRevision!;
  refund = 1000;
  assert.equal((await submit(revision, "verify_refund")).status, 409);
  refund = 26000;
  assert.equal((await submit(revision, "verify_refund")).status, 200);
  const row = await detail();
  assert.equal(row.orderStatus, "refunded");
  assert.equal(row.currency, "usd");
  assert.equal(row.actualCurrency, "cny");
  assert.equal((await store.readProductData()).entitlements.length, 0);
});
