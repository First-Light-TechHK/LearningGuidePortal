import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { stop } from "esbuild";
import type Stripe from "stripe";
import type { ProductEntitlement, ProductOrder, ProductSubscription } from "../../services/productStore";
import { COURSE_ID, PLAN_ID, writeProductData } from "./helpers/my-learning";

const token = "fixture-backoffice-order-credential";
const signingSecret = "whsec_backoffice_orders_fixture";
const originalCwd = process.cwd();
const environment = { ...process.env };
const date = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
let directory: string;
let store: typeof import("../../services/productStore");
let list: typeof import("../../app/api/integration/orders/route");
let action: typeof import("../../app/api/integration/orders/[id]/confirm-refund/route");
let preview: typeof import("../../app/api/integration/orders/[id]/refund-preview/route");
let detail: typeof import("../../app/api/integration/orders/[id]/route");
let receipt: typeof import("../../app/api/integration/orders/[id]/receipt/route");
let webhook: typeof import("../../app/api/payment/webhook/route");
let stripe: Stripe;

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-backoffice-orders-"));
  process.chdir(directory);
  Object.assign(process.env, {
    APP_ENV: "DEV", STORAGE_BACKEND: "local", PORTAL_ORDERS_TOKEN: token,
    PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture", STRIPE_WEBHOOK_SECRET: signingSecret,
  });
  store = await import("../../services/productStore");
  list = await import("../../app/api/integration/orders/route");
  action = await import("../../app/api/integration/orders/[id]/confirm-refund/route");
  preview = await import("../../app/api/integration/orders/[id]/refund-preview/route");
  detail = await import("../../app/api/integration/orders/[id]/route");
  receipt = await import("../../app/api/integration/orders/[id]/receipt/route");
  webhook = await import("../../app/api/payment/webhook/route");
  stripe = (await import("../../services/stripeClient")).getStripe();
});

after(async () => {
  if (process.platform === "win32") await stop();
  process.chdir(originalCwd);
  process.env = environment;
  if (directory && path.dirname(directory) === tmpdir()) await rm(directory, { recursive: true, force: true });
});

function order(id: string, subscriptionId = "sub_active", start = date(-1), end = date(30)): ProductOrder {
  return {
    id, stripeSubscriptionId: subscriptionId, stripePaymentIntentId: "pi_" + id, stripeInvoiceId: "in_" + id,
    userId: "orders-test-user", planId: PLAN_ID, quoteId: "quote_" + id, amountMinor: 7800, currency: "usd",
    status: "paid", paymentMode: "stripe", kind: "purchase", servicePeriodStart: start, servicePeriodEnd: end,
    paidAt: start, createdAt: date(-40),
  };
}

function subscription(id: string, paidOrder: ProductOrder): ProductSubscription {
  return {
    id, stripeSubscriptionId: paidOrder.stripeSubscriptionId, stripeCustomerId: "cus_owner", userId: paidOrder.userId, planId: paidOrder.planId,
    courseId: COURSE_ID, state: "active", source: "purchase", validFrom: paidOrder.servicePeriodStart!,
    validTo: paidOrder.servicePeriodEnd!, cancelAtPeriodEnd: false, scope: "course", scopeId: COURSE_ID,
  };
}

function grant(id: string, owner: ProductSubscription, sourceOrderId?: string): ProductEntitlement {
  return {
    id, subscriptionId: owner.id, sourceOrderId, userId: owner.userId, courseId: COURSE_ID,
    state: "active", source: "purchase", validTo: owner.validTo, scope: "course", scopeId: COURSE_ID,
  };
}

async function seed(orders: ProductOrder[], subscriptions: ProductSubscription[] = [], grants: ProductEntitlement[] = []) {
  const data = await store.ensureProductData();
  data.users = [{
    id: "orders-test-user", email: "learner@example.test", passwordHash: null, nickname: "Learner",
    locale: "en-GB", role: "student", status: "active", emailVerifiedAt: date(-2), createdAt: date(-2),
  }];
  data.orders = orders;
  data.subscriptions = subscriptions;
  data.entitlements = grants;
  data.orderActivities = [];
  data.stripeEvents = [];
  await writeProductData(data);
}

function request(suffix = "", bearer?: string, body?: object) {
  return new Request("http://localhost/api/integration/orders" + suffix, {
    method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: bearer ? { authorization: `Bearer ${bearer}` } : undefined,
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const inspect = (id: string) => preview.POST(request("/preview", token, { operatorId: "employee-fixture" }), params(id));
const confirm = async (id: string, operatorId = "employee-fixture", revision?: string) =>
  action.POST(request(`/${id}/confirm-refund`, token, { operatorId, revision: revision || (await (await inspect(id)).json()).revision || "0".repeat(64) }), params(id));

function mockPayment(orders: ProductOrder[]) {
  const current = orders[orders.length - 1];
  const state = { amounts: [[7800, "succeeded"]] as [number, string][], cancelCalls: 0, remote: "active", fail: "", customer: "cus_owner",
    invoice: current.stripeInvoiceId, outstanding: false, wrongCurrency: false, reads: 0, advanceAt: 0,
    environment: "", beforeCancel: async () => {} };
  const owner = { customer: "cus_owner", livemode: false, metadata: {}, currency: "usd" };
  const sub = () => ({ ...owner, metadata: state.environment ? { app: "learning_guide", environment: state.environment } : {},
    id: current.stripeSubscriptionId, customer: state.customer, latest_invoice: state.invoice,
    collection_method: "charge_automatically", status: state.remote, items: { data: [{
      price: { id: current.price?.stripePriceId }, current_period_start: Date.parse(current.servicePeriodStart!) / 1000, current_period_end: Date.parse(current.servicePeriodEnd!) / 1000,
    }] } });
  stripe.invoices.retrieve = (async (id: string) => {
    if (state.fail === "read") throw new Error("offline");
    const source = orders.find(item => item.stripeInvoiceId === id)!;
    return { ...owner, id, status: "paid", amount_paid: 7800, parent: { subscription_details: { subscription: current.stripeSubscriptionId } },
      lines: { data: [{ pricing: { price_details: { price: source.price?.stripePriceId } },
        period: { start: Date.parse(source.servicePeriodStart!) / 1000, end: Date.parse(source.servicePeriodEnd!) / 1000 } }] } };
  }) as unknown as typeof stripe.invoices.retrieve;
  stripe.invoicePayments.list = (async ({ invoice }: { invoice: string }) => ({
    data: [{ status: "paid", amount_paid: 7800, currency: "usd", invoice,
      payment: { payment_intent: orders.find(item => item.stripeInvoiceId === invoice)?.stripePaymentIntentId } }],
  })) as unknown as typeof stripe.invoicePayments.list;
  stripe.paymentIntents.retrieve = (async (id: string) => ({ ...owner, id, status: "succeeded", amount_received: 7800,
    latest_charge: { ...owner, id: "ch_" + id, payment_intent: id, paid: true, captured: true, amount: 7800 } })) as unknown as typeof stripe.paymentIntents.retrieve;
  stripe.refunds.list = (async ({ charge }: { charge: string }) => ({ data: state.amounts.map(([amount, status], i) => ({
    id: "re_" + i, status, amount, currency: state.wrongCurrency ? "eur" : "usd", charge,
  })) })) as unknown as typeof stripe.refunds.list;
  stripe.subscriptions.retrieve = (async () => {
    if (++state.reads === state.advanceAt) state.invoice = "in_new";
    return sub();
  }) as unknown as typeof stripe.subscriptions.retrieve;
  stripe.invoices.list = (async () => ({ data: state.outstanding ? [{}] : [] })) as unknown as typeof stripe.invoices.list;
  stripe.invoiceItems.list = (async () => ({ data: [] })) as unknown as typeof stripe.invoiceItems.list;
  stripe.subscriptions.cancel = (async (id: string, options: unknown) => {
    assert.equal(id, current.stripeSubscriptionId);
    assert.deepEqual(options, { invoice_now: false, prorate: false });
    state.cancelCalls++;
    await state.beforeCancel();
    if (state.fail === "cancel") throw new Error("cancel failed");
    state.remote = "canceled";
    if (state.fail === "lost") throw new Error("response lost");
    return sub();
  }) as unknown as typeof stripe.subscriptions.cancel;
  return state;
}

test("only the orders token can list payments; composed filters use actual payment dates and omit raw provider references", async () => {
  const paid = order("paid-order");
  const processing = { ...order("processing-order"), status: "pending" as const, lastStripeStatus: "processing" };
  await seed([paid, processing, { ...order("abandoned"), status: "canceled" }, { ...order("demo"), paymentMode: "demo" }]);
  assert.equal((await list.GET(request())).status, 401);
  assert.equal((await confirm("unknown")).status, 404);
  assert.equal((await list.GET(request("?from=2026-02-30", token))).status, 400);
  const response = await list.GET(request(`?status=paid&search=LEARNER&product=${PLAN_ID}&from=${paid.paidAt!.slice(0, 10)}&to=${paid.paidAt!.slice(0, 10)}`, token));
  assert.equal(response.status, 200);
  const filtered = await response.json();
  assert.deepEqual(filtered.items.map((row: ProductOrder) => row.id), [paid.id]);
  assert.equal(filtered.items[0].paymentDate, paid.paidAt);
  assert.equal(filtered.items[0].stripePaymentIntentId, undefined);
  const all = await (await list.GET(request("?page=50&pageSize=1", token))).json();
  assert.equal(all.total, 2);
  assert.equal(all.page, 2);
  assert.equal(all.items[0].status, "processing");
});

test("signed Checkout attempts appear in BackOffice and allow a same-order retry", async () => {
  const seconds = 1796983200;
  const day = new Date(seconds * 1000).toISOString().slice(0, 10);
  const pending: ProductOrder = { ...order("same-checkout"), status: "pending", paidAt: undefined, stripeSubscriptionId: null,
    stripeInvoiceId: null, stripePaymentIntentId: null, stripeCheckoutSessionId: "cs_attempt",
    price: { stripePriceId: "price_attempt", lookupKey: "price_attempt", amountMinor: 7800, currency: "usd", termMonths: 6 } };
  await seed([pending]);
  const metadata = { app: "learning_guide", orderId: pending.id, userId: pending.userId, quoteId: pending.quoteId, planId: pending.planId };
  const paidSubscription = { id: "sub_attempt", customer: "cus_attempt", status: "active", items: {
    data: [{ price: { id: pending.price!.stripePriceId }, current_period_start: seconds, current_period_end: seconds + 86400 }] } };
  const session = { id: pending.stripeCheckoutSessionId, livemode: false, status: "open", payment_status: "unpaid", mode: "subscription",
    amount_total: pending.amountMinor, currency: "usd", metadata, customer: paidSubscription.customer, payment_intent: null as string | null,
    line_items: { has_more: false, data: [{ quantity: 1, price: { id: pending.price!.stripePriceId } }] },
    url: "https://checkout.stripe.com/c/pay/cs_attempt", subscription: null as typeof paidSubscription | null };
  const intent = { id: "pi_attempt", livemode: false, amount: pending.amountMinor, currency: "usd", status: "requires_payment_method",
    latest_charge: "ch_first", last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" } };
  const deliver = async (type: string, id: string, object: object = intent, offset = 0) => {
    const payload = JSON.stringify({ id, type, livemode: false, created: seconds + offset, data: { object } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
    const response = await webhook.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
    assert.equal(response.status, 200);
    return response.json();
  };
  const lookup = () => detail.GET(request(`/${pending.id}`, token), params(pending.id));
  const originalList = stripe.checkout.sessions.list;
  const originalRetrieve = stripe.checkout.sessions.retrieve;
  const originalIntent = stripe.paymentIntents.retrieve;
  stripe.checkout.sessions.list = (async ({ payment_intent }: { payment_intent: string }) => ({ data: payment_intent === intent.id ? [session] : [] })) as unknown as typeof originalList;
  stripe.checkout.sessions.retrieve = (async () => session) as unknown as typeof originalRetrieve;
  stripe.paymentIntents.retrieve = (async () => intent) as unknown as typeof originalIntent;
  try {
    assert.equal((await lookup()).status, 404);
    assert.equal((await deliver("payment_intent.payment_failed", "evt_unrelated", { id: "pi_elsewhere" })).ignored, true);
    await deliver("payment_intent.payment_failed", "evt_first_decline");
    assert.equal((await deliver("payment_intent.payment_failed", "evt_first_decline")).duplicate, true);
    intent.latest_charge = "ch_second";
    await deliver("payment_intent.payment_failed", "evt_second_decline", intent, 1);
    assert.equal((await deliver("payment_intent.payment_failed", "evt_stale_decline", { ...intent, latest_charge: "ch_first" })).ignored, true);
    const failed = await (await lookup()).json();
    assert.equal(failed.status, "failed");
    assert.equal(failed.paymentDate, null);
    assert.equal(failed.receiptAvailable, false);
    assert.deepEqual(failed.paymentAttempt, { reason: "insufficient_funds", canRetry: true, processingStage: null });
    assert.equal((await store.readProductData()).orders[0].status, "pending");
    assert.equal((await store.readProductData()).entitlements.length, 0);
    const { manageOrderPayment } = await import("../../services/orderPaymentService");
    assert.equal((await manageOrderPayment(pending.userId, pending.id, "resume")).checkoutUrl, session.url);
    const filtered = `?status=failed&from=${day}&to=${day}`;
    assert.equal((await (await list.GET(request(filtered, token))).json()).total, 0);
    assert.deepEqual((await (await list.GET(request(filtered + "&dateBasis=attempt", token))).json()).items.map((row: ProductOrder) => row.id), [pending.id]);
    assert.equal((await list.GET(request("?dateBasis=unknown", token))).status, 400);

    intent.status = "processing";
    await deliver("payment_intent.processing", "evt_retry_processing", intent, 2);
    assert.equal((await deliver("payment_intent.processing", "evt_retry_processing", intent, 2)).duplicate, true);
    assert.equal((await (await lookup()).json()).paymentAttempt.processingStage, "provider");
    assert.equal((await store.readProductData()).entitlements.length, 0);

    intent.status = "succeeded";
    session.status = "complete";
    session.payment_status = "paid";
    session.payment_intent = intent.id;
    session.subscription = paidSubscription;
    await deliver("checkout.session.completed", "evt_retry_paid", session, 3);
    await deliver("payment_intent.payment_failed", "evt_late_decline", intent, 1);
    const saved = await store.readProductData();
    assert.deepEqual(saved.orders.map(item => [item.id, item.status]), [[pending.id, "paid"]]);
    assert.equal(saved.entitlements.length, 1);

    await seed([pending]);
    session.status = "open";
    session.payment_status = "unpaid";
    intent.status = "requires_payment_method";
    await deliver("payment_intent.payment_failed", "evt_decline_then_expiry");
    session.status = "expired";
    await deliver("checkout.session.expired", "evt_expiry_after_decline", session, 4);
    const expired = await (await lookup()).json();
    assert.equal(expired.status, "failed");
    assert.equal(expired.paymentAttempt.canRetry, false);
    assert.equal((await store.readProductData()).orders[0].status, "canceled");
  } finally {
    stripe.checkout.sessions.list = originalList;
    stripe.checkout.sessions.retrieve = originalRetrieve;
    stripe.paymentIntents.retrieve = originalIntent;
  }
});

test("order category filters group different plans and prefer the purchase snapshot", async () => {
  const data = await store.ensureProductData();
  const plan = data.plans.find(item => item.id === PLAN_ID)!;
  const historical = {
    ...order("historical"),
    planSnapshot: { ...plan, category: "Science" },
  };
  const shorter = { ...order("six-month"), planId: "science-pc-6" };
  const longer = { ...order("twelve-month"), planId: "science-pc-12" };
  const legacyCategory = {
    ...order("legacy-category"),
    planSnapshot: { ...plan, scope: undefined, courseId: "*", scopeId: "Science", category: undefined },
  };
  const everything = { ...order("all-courses"), planId: "everything-pc-6" };
  const everythingMobile = { ...order("all-courses-mobile"), planId: "everything-mobile-12" };
  const unknown = { ...order("unknown"), planId: "missing-plan" };
  const courseWithoutCategory = { ...data.courses[0], id: "legacy-course-without-category", category: "European Humanities" as const, categoryUnmapped: true };
  const ambiguous = {
    ...order("ambiguous"),
    planSnapshot: { ...plan, scopeId: courseWithoutCategory.id, category: undefined },
  };
  await seed([historical, shorter, longer, legacyCategory, everything, everythingMobile, unknown, ambiguous]);
  const seeded = await store.ensureProductData();
  seeded.courses.push(courseWithoutCategory);
  await writeProductData(seeded);

  const findOrders = async (query: Record<string, string> = {}) => {
    const result = await list.GET(request(`?${new URLSearchParams(query)}`, token));
    assert.equal(result.status, 200);
    return result.json() as Promise<import("../../contracts/backoffice-orders").BackofficeOrdersPage>;
  };
  const all = await findOrders();
  const scopes = new Map(all.items.map(row => [row.id, row.purchaseScope]));
  assert.deepEqual(scopes.get(everything.id), { kind: "everything" });
  assert.equal(scopes.get(unknown.id), null);
  assert.equal(scopes.get(ambiguous.id), null);
  assert.deepEqual(scopes.get(historical.id), { kind: "category", name: "Science" });
  assert.deepEqual(scopes.get(legacyCategory.id), { kind: "category", name: "Science" });

  const page = await findOrders({ product: "category:Science", search: "LEARNER", status: "paid", page: "2", pageSize: "2" });
  assert.equal(page.total, 4);
  assert.equal(page.page, 2);
  assert.equal(page.items.length, 2);
  assert.deepEqual(page.items[0].purchaseScope, { kind: "category", name: "Science" });
  const legacy = await findOrders({ product: shorter.planId });
  assert.deepEqual(legacy.items.map(row => row.id), [shorter.id]);
  assert.equal((await findOrders({ product: "category:Society" })).total, 0);

  const allCourses = await findOrders({ product: "scope:everything", status: "paid", search: "LEARNER" });
  assert.deepEqual(allCourses.items.map(row => row.id).sort(), [everything.id, everythingMobile.id]);
  const everythingPage = await findOrders({ product: "scope:everything", pageSize: "1", page: "2" });
  assert.equal(everythingPage.total, 2);
  assert.equal(everythingPage.page, 2);
  assert.deepEqual(everythingPage.items[0].purchaseScope, { kind: "everything" });
});

test("a signed Stripe refund leaves the order paid until staff confirmation; retry revokes only the selected grant", async () => {
  const paid = order("selected");
  const remote = mockPayment([paid]);
  const other = order("other", "sub_other");
  const active = subscription("subscription-selected", paid);
  const unrelated = subscription("subscription-other", other);
  await seed([paid, other], [active, unrelated], [grant("selected-grant", active, paid.id), grant("other-grant", unrelated, other.id)]);
  const payload = JSON.stringify({ id: "evt_orders_refunded", type: "charge.refunded", livemode: false, data: { object: { id: "ch_fixture" } } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
  const event = await webhook.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
  assert.equal(event.status, 200);
  assert.equal((await store.readProductData()).orders.find(item => item.id === paid.id)?.status, "paid");
  assert.equal((await action.POST(request("/selected/confirm-refund", "wrong", { operatorId: "other" }), params(paid.id))).status, 401);
  let providerRefunds = 0;
  const originalRefund = stripe.refunds.create;
  stripe.refunds.create = async () => { providerRefunds++; throw new Error("Unexpected refund"); };
  try {
    const legacy = await import("../../services/operatorOrderService");
    const user = (await store.readProductData()).users[0];
    await assert.rejects(() => legacy.actOnOperatorOrder({ ...user, role: "operator" }, { action: "refund", orderId: paid.id }), { status: 409 });
    const { revision } = await (await inspect(paid.id)).json();
    const results = await Promise.all([confirm(paid.id, "first", revision), confirm(paid.id, "employee-second", revision)]);
    assert.ok(results.some(response => response.status === 200));
    assert.ok(results.every(response => [200, 409].includes(response.status)));
    assert.equal((await (await confirm(paid.id, "first", revision)).json()).duplicate, true);
    assert.equal(remote.cancelCalls, 1);
    assert.equal(providerRefunds, 0);
  } finally {
    stripe.refunds.create = originalRefund;
  }
  const data = await store.readProductData();
  assert.equal(data.orders.find(item => item.id === paid.id)?.paidAt, paid.paidAt);
  assert.equal(data.orders.find(item => item.id === paid.id)?.status, "refunded");
  assert.equal(data.entitlements.find(item => item.id === "selected-grant")?.state, "revoked");
  assert.equal(data.entitlements.find(item => item.id === "other-grant")?.state, "active");
  assert.equal((await store.checkEntitlement(paid.userId, COURSE_ID)).allowed, true);
  assert.equal(data.orderActivities.filter(item => item.orderId === paid.id && item.action === "confirm_refund" && item.accessResult === "revoked").length, 1);

  const originalInvoice = stripe.invoices.retrieve;
  stripe.invoices.retrieve = (async () => ({
    id: paid.stripeInvoiceId, status: "paid", currency: "usd", amount_paid: 7800,
    parent: { subscription_details: { subscription: "sub_active" } }, hosted_invoice_url: "https://invoice.stripe.com/i/fixture",
  })) as unknown as typeof stripe.invoices.retrieve;
  try {
    const response = await receipt.GET(request("/selected/receipt", token), params(paid.id));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).url, "https://invoice.stripe.com/i/fixture");
  } finally {
    stripe.invoices.retrieve = originalInvoice;
  }
});

test("confirming a prior billing period preserves the current period and a late event cannot revive a confirmed period", async () => {
  const old = order("old-period", "sub_active", date(-75), date(-4));
  const current = order("current-period", "sub_active", old.servicePeriodEnd!, date(30));
  const active = subscription("subscription-current", current);
  const remote = mockPayment([old, current]);
  await seed([old, current], [active], [grant("current-grant", active)]);
  assert.equal((await confirm(old.id)).status, 200);
  assert.equal(remote.cancelCalls, 0);
  assert.equal((await store.checkEntitlement(old.userId, COURSE_ID)).allowed, true);
  assert.equal((await confirm(current.id)).status, 200);
  assert.equal((await store.checkEntitlement(old.userId, COURSE_ID)).allowed, false);

  await store.applyVerifiedStripeEvent({
    id: "evt_late_order_invoice", type: "invoice.paid", action: "invoice", subscriptionId: "sub_active",
    invoiceId: "in_late_same_period", status: "paid", amountMinor: 7800, currency: "usd",
    periodStart: current.servicePeriodStart!, periodEnd: current.servicePeriodEnd!,
  });
  assert.equal((await store.checkEntitlement(old.userId, COURSE_ID)).allowed, false);

  await store.applyVerifiedStripeEvent({
    id: "evt_next_order_invoice", type: "invoice.paid", action: "invoice", subscriptionId: "sub_active",
    invoiceId: "in_next_period", status: "paid", amountMinor: 7800, currency: "usd",
    periodStart: current.servicePeriodEnd!, periodEnd: date(60),
  });
  const next = await store.readProductData();
  const newOrder = next.orders.find(item => item.stripeInvoiceId === "in_next_period");
  assert.ok(newOrder);
  assert.equal(next.entitlements.some(item => item.state === "active"), false);
  assert.equal(newOrder.exceptionCode, "status_mismatch");
  assert.equal(next.orders.find(item => item.id === current.id)?.status, "refunded");
});

test("ambiguous historical access keeps the order and permissions intact until a safe retry", async () => {
  const left = order("ambiguous-left");
  const right = { ...left, id: "ambiguous-right", quoteId: "quote_ambiguous_right", stripeInvoiceId: "in_other", stripePaymentIntentId: "pi_other" };
  const active = subscription("subscription-unknown", left);
  mockPayment([left]);
  await seed([left, right], [active], [grant("ambiguous-grant", active)]);
  const response = await confirm(left.id);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "access_unresolved");
  const failed = await store.readProductData();
  assert.equal(failed.orders.find(item => item.id === left.id)?.status, "paid");
  assert.equal(failed.entitlements[0].state, "active");
  assert.equal(failed.orderActivities[0].accessResult, "failed");
  failed.entitlements[0].sourceOrderId = left.id;
  await writeProductData(failed);
  assert.equal((await confirm(left.id)).status, 409);
  failed.orders[1].stripeSubscriptionId = "sub_other";
  await writeProductData(failed);
  assert.equal((await confirm(left.id)).status, 200);
});

test("a shared Sandbox refund rejects conflicting local or remote environment evidence without cancelling", async () => {
  const paid = order("environment");
  const active = subscription("local", paid);
  const remote = mockPayment([paid]);
  const grantRow = grant("grant", active, paid.id);
  await seed([paid], [active], [grantRow]);
  const { revision } = await (await inspect(paid.id)).json();
  assert.ok(revision);
  remote.environment = "SIT";
  assert.equal((await inspect(paid.id)).status, 409);
  assert.equal((await confirm(paid.id, "editor", revision)).status, 409);
  remote.environment = "LOCAL";
  await seed([{ ...paid, stripeEnvironment: "DEV" }], [active], [grantRow]);
  assert.equal((await inspect(paid.id)).status, 409);
  await seed([paid], [{ ...active, stripeEnvironment: "UAT" }], [grantRow]);
  assert.equal((await inspect(paid.id)).status, 409);
  assert.equal(remote.cancelCalls, 0);
  assert.equal((await store.readProductData()).entitlements[0].state, "active");
});

test("pending upgrades and refunds cannot both consume the same subscription", async () => {
  const paid = order("source");
  const active = subscription("source-local", paid);
  const remote = mockPayment([paid]);
  const upgrade = { ...order("upgrade"), kind: "upgrade" as const, status: "pending" as const,
    sourceSubscriptionId: active.id, stripeSubscriptionId: null, stripeCheckoutSessionId: "cs_credit" };
  await seed([paid, upgrade], [active], [grant("g", active, paid.id)]);
  assert.equal((await inspect(paid.id)).status, 409);
  assert.equal(remote.cancelCalls, 0);
  await seed([paid, { ...upgrade, status: "canceled" }], [active], [grant("g", active, paid.id)]);
  remote.fail = "lost";
  assert.equal((await confirm(paid.id)).status, 503);
  await assert.rejects(store.createUpgradeQuote(paid.userId, active.id), { code: "upgrade_unavailable" });
  await assert.rejects(store.prepareSubscriptionChange(paid.userId, { subscriptionId: active.id, action: "resume" }), { code: "change_pending" });
  assert.equal((await confirm(paid.id)).status, 200);
  assert.equal(remote.cancelCalls, 1);
});

test("a new invoice after the claim prevents cancellation and leaves the grant intact", async () => {
  const paid = order("race");
  const active = subscription("sub-local", paid);
  const remote = mockPayment([paid]);
  await seed([paid], [active], [grant("g", active, paid.id)]);
  remote.advanceAt = 3;
  assert.equal((await confirm(paid.id)).status, 503);
  assert.equal(remote.cancelCalls, 0);
  assert.equal((await store.readProductData()).entitlements[0].state, "active");
});

test("cancellation arriving before commit, late Checkout and failed renewal cannot reopen access", async () => {
  const paid = order("webhook-first");
  paid.stripeCheckoutSessionId = "cs_original";
  paid.price = { stripePriceId: "price_attempt", lookupKey: "price_attempt", amountMinor: 7800, currency: "usd", termMonths: 6 };
  const active = subscription("sub-local", paid);
  const remote = mockPayment([paid]);
  await seed([paid], [active], [grant("g", active)]);
  remote.beforeCancel = async () => {
    await assert.rejects(store.prepareSubscriptionChange(paid.userId, { action: "resume", subscriptionId: active.id }), { code: "change_pending" });
    await store.applyVerifiedStripeEvent({ id: "evt_cancel_first", type: "customer.subscription.deleted", action: "subscription",
      subscriptionId: paid.stripeSubscriptionId!, status: "canceled" });
  };
  assert.equal((await confirm(paid.id)).status, 200);
  stripe.checkout.sessions.retrieve = (async () => ({
    id: paid.stripeCheckoutSessionId, status: "complete", payment_status: "paid", mode: "subscription", amount_total: 7800, currency: "usd",
    subscription: paid.stripeSubscriptionId, invoice: paid.stripeInvoiceId, metadata: { app: "learning_guide", orderId: paid.id,
      userId: paid.userId, quoteId: paid.quoteId, planId: paid.planId }, line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_attempt" } }] },
  })) as unknown as typeof stripe.checkout.sessions.retrieve;
  const payload = JSON.stringify({ id: "evt_late_checkout", type: "checkout.session.completed", livemode: false, data: { object: { id: paid.stripeCheckoutSessionId } } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
  assert.equal((await webhook.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }))).status, 200);
  await store.applyVerifiedStripeEvent({ id: "evt_late_failure", type: "invoice.payment_failed", status: "open", action: "invoice",
    subscriptionId: paid.stripeSubscriptionId!, invoiceId: "in_late_failed", billingReason: "subscription_cycle", amountDueMinor: 7800,
    currency: "usd", periodStart: paid.servicePeriodEnd!, periodEnd: date(90) });
  const data = await store.readProductData();
  assert.equal(data.subscriptions[0].state, "expired");
  assert.equal(data.entitlements[0].state, "revoked");
  assert.equal(remote.cancelCalls, 1);
});

test("refunding history cannot suppress a subsequent valid renewal", async () => {
  const old = order("previous", "sub_active", date(-70), date(-5));
  const paid = order("ongoing", "sub_active", old.servicePeriodEnd!, date(30));
  const active = subscription("ongoing", paid);
  const remote = mockPayment([old, paid]);
  await seed([old, paid], [active], [grant("g", active, paid.id)]);
  assert.equal((await confirm(old.id)).status, 200);
  const end = date(60);
  await store.applyVerifiedStripeEvent({ id: "evt_future_renewal", type: "invoice.paid", action: "invoice", subscriptionId: "sub_active",
    invoiceId: "in_new_cycle", status: "paid", amountMinor: 7800, currency: "usd", periodStart: paid.servicePeriodEnd!, periodEnd: end });
  const data = await store.readProductData();
  assert.equal(remote.cancelCalls, 0);
  assert.equal(data.subscriptions[0].validTo, end);
  assert.equal(data.entitlements[0].state, "active");
  assert.equal(data.entitlements[0].sourceOrderId, data.orders.find(item => item.stripeInvoiceId === "in_new_cycle")?.id);
});

test("preview reports only successful money and a direct confirmation cannot bypass Stripe", async () => {
  const paid = order("verification");
  const active = subscription("sub-local", paid);
  const remote = mockPayment([paid]);
  await seed([paid], [active], [grant("g", active, paid.id)]);
  const { revision } = await (await inspect(paid.id)).json();
  assert.equal((await action.POST(request("/confirm", token, { operatorId: "editor" }), params(paid.id))).status, 400);
  assert.equal((await preview.POST(request("/preview", "wrong", { operatorId: "editor" }), params(paid.id))).status, 401);
  for (const [refunds, result, amount] of [
    [[], "none", 0], [[[7800, "pending"]], "pending", 0], [[[7800, "failed"]], "failed", 0],
    [[[3000, "succeeded"]], "partial", 3000], [[[3000, "succeeded"], [4800, "pending"]], "pending", 3000],
  ] as [[number, string][], string, number][]) {
    remote.amounts = refunds;
    assert.deepEqual(await (await inspect(paid.id)).json(), { amountMinor: 7800, refundedMinor: amount, result });
    assert.equal((await confirm(paid.id, "editor", revision)).status, 409);
  }
  remote.amounts = [[3000, "succeeded"], [4800, "succeeded"]];
  remote.fail = "read";
  assert.equal((await confirm(paid.id, "editor", revision)).status, 503);
  remote.fail = "";
  remote.customer = "other";
  assert.equal((await inspect(paid.id)).status, 409);
  remote.customer = "cus_owner";
  remote.outstanding = true;
  assert.equal((await inspect(paid.id)).status, 409);
  remote.outstanding = false;
  remote.wrongCurrency = true;
  assert.notEqual((await inspect(paid.id)).status, 200);
  remote.wrongCurrency = false;
  remote.invoice = "in_next";
  assert.equal((await confirm(paid.id, "editor", revision)).status, 409);
  remote.invoice = paid.stripeInvoiceId;
  assert.equal(remote.cancelCalls, 0);
  assert.equal((await store.readProductData()).entitlements[0].state, "active");
  assert.equal((await confirm(paid.id)).status, 200);
  assert.equal(remote.cancelCalls, 1);
});

test("Checkout-only orders resolve the original invoice, count each page once and skip an already cancelled subscription", async () => {
  const paid = order("checkout-only");
  const active = subscription("sub-local", paid);
  const remote = mockPayment([paid]);
  remote.remote = "canceled";
  await seed([{ ...paid, stripeCheckoutSessionId: "cs_paid", stripeInvoiceId: null, stripePaymentIntentId: null }],
    [active], [grant("g", active, paid.id)]);
  stripe.checkout.sessions.retrieve = (async () => ({
    id: "cs_paid", status: "complete", payment_status: "paid", amount_total: 7800, currency: "usd", livemode: false,
    subscription: paid.stripeSubscriptionId, customer: "cus_owner", invoice: paid.stripeInvoiceId, metadata: { orderId: paid.id },
  })) as unknown as typeof stripe.checkout.sessions.retrieve;
  let repeat = true;
  stripe.refunds.list = (async ({ charge, starting_after }: { charge: string; starting_after?: string }) => ({
    data: [{ charge, id: !starting_after || repeat ? "re_1" : "re_2", status: "succeeded", amount: 3900, currency: "usd" }],
    has_more: !starting_after,
  })) as unknown as typeof stripe.refunds.list;
  assert.notEqual((await inspect(paid.id)).status, 200);
  repeat = false;
  assert.equal((await (await inspect(paid.id)).json()).impact, "revoke");
  assert.equal((await confirm(paid.id)).status, 200);
  const data = await store.readProductData();
  assert.equal(data.orders[0].stripePaymentIntentId, paid.stripePaymentIntentId);
  assert.equal(data.orders[0].stripeInvoiceId, paid.stripeInvoiceId);
  assert.equal(data.entitlements[0].state, "revoked");
  assert.equal(remote.cancelCalls, 0);
});

test("a lost cancellation response resumes from persisted progress without a second cancellation", async () => {
  const paid = order("recover");
  const active = subscription("sub-local", paid);
  const remote = mockPayment([paid]);
  await seed([paid], [active], [grant("g", active, paid.id)]);
  for (const fail of ["cancel", "lost"]) {
    remote.fail = fail;
    assert.equal((await confirm(paid.id)).status, 503);
    assert.equal((await store.readProductData()).entitlements[0].state, "active");
    assert.equal((await (await detail.GET(request("/recover", token), params(paid.id))).json()).refundFollowUp, "retry");
  }
  assert.equal((await confirm(paid.id)).status, 200);
  assert.equal(remote.cancelCalls, 2);
  const data = await store.readProductData();
  assert.equal(data.entitlements[0].state, "revoked");
  assert.ok(data.orders[0].refundOperation?.completedAt);
  assert.equal(data.subscriptions[0].state, "expired");
});

test("legacy expired subscriptions can be corrected, upgrades and changed periods cannot be blindly cancelled", async () => {
  const paid = order("repair");
  const active = subscription("sub-local", paid);
  const remote = mockPayment([paid]);
  await seed([{ ...paid, kind: "upgrade" }], [active], [grant("g", active, paid.id)]);
  assert.equal((await inspect(paid.id)).status, 409);
  await seed([paid], [active], [grant("g", active, paid.id)]);
  const { revision } = await (await inspect(paid.id)).json();
  const next = order("new-paid", "sub_active", paid.servicePeriodEnd!, date(90));
  await seed([paid, next], [active], [grant("g", active, paid.id)]);
  assert.equal((await confirm(paid.id, "editor", revision)).status, 409);
  assert.equal(remote.cancelCalls, 0);
  await seed([{ ...paid, status: "refunded", refundConfirmedAt: date(-1) }], [{ ...active, state: "expired" }],
    [{ ...grant("g", active, paid.id), state: "revoked" }]);
  assert.equal((await (await inspect(paid.id)).json()).impact, "repair");
  assert.equal((await confirm(paid.id)).status, 200);
  assert.equal(remote.cancelCalls, 1);
});

test("legacy Stripe renewals reuse a failed order and ignore a late failure", async () => {
  const initial = order("legacy-initial", "sub_legacy");
  const active = subscription("legacy-subscription", initial);
  await seed([initial], [active], [grant("legacy-access", active, initial.id)]);
  const invoice = { id: "in_legacy_renewal", billing_reason: "subscription_cycle", subscription: "sub_legacy", status: "open",
    currency: "usd", amount_due: 7900, amount_paid: 0, payment_intent: "pi_failed" };
  const originalInvoice = stripe.invoices.retrieve;
  const originalSubscription = stripe.subscriptions.retrieve;
  stripe.invoices.retrieve = (async () => invoice) as unknown as typeof originalInvoice;
  stripe.subscriptions.retrieve = (async () => ({ status: "active", items: { data: [{ current_period_start: Math.floor(Date.now() / 1000),
    current_period_end: Math.floor(Date.now() / 1000) + 180 * 86_400 }] } })) as unknown as typeof originalSubscription;
  const deliver = (type: string, id: string) => {
    const payload = JSON.stringify({ id, type, livemode: false, data: { object: invoice } });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: signingSecret });
    return webhook.POST(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
  };
  try {
    assert.equal((await deliver("invoice.payment_failed", "evt_legacy_failed")).status, 200);
    assert.equal((await deliver("invoice.payment_failed", "evt_legacy_retry_failed")).status, 200);
    const failed = (await (await list.GET(request("?status=failed", token))).json()).items;
    assert.equal(failed.length, 1);
    assert.equal(failed[0].amountMinor, 7900);
    assert.equal(failed[0].paymentDate, null);
    const paidSeconds = Math.floor(Date.now() / 1000);
    Object.assign(invoice, { status: "paid", amount_paid: 7700, payment_intent: "pi_recovered", status_transitions: { paid_at: paidSeconds } });
    assert.equal((await deliver("invoice.paid", "evt_legacy_recovered")).status, 200);
    assert.equal((await deliver("invoice.payment_failed", "evt_legacy_late_failure")).status, 200);
    const data = await store.readProductData();
    const renewal = data.orders.filter(item => item.stripeInvoiceId === invoice.id);
    assert.equal(renewal.length, 1);
    assert.equal(renewal[0].id, failed[0].id);
    assert.equal(renewal[0].status, "paid");
    assert.equal(renewal[0].amountMinor, 7700);
    assert.equal(renewal[0].stripePaymentIntentId, "pi_recovered");
    assert.equal(renewal[0].paidAt, new Date(paidSeconds * 1000).toISOString());
    assert.equal(data.subscriptions[0].state, "active");
  } finally {
    stripe.invoices.retrieve = originalInvoice;
    stripe.subscriptions.retrieve = originalSubscription;
  }
});
