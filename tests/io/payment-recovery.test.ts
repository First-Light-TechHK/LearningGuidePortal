import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import type Stripe from "stripe";
import type { PaymentQueue } from "../../contracts/reconciliation";
import { isolate, COURSE_PLAN } from "./harness";
import { writeProductData } from "../unit/helpers/my-learning";

let restore: () => Promise<void>;
let stripe: Stripe;
let store: typeof import("../../services/productStore");
let worker: typeof import("../../services/paymentReconciliation");
let repository: typeof import("../../repositories/paymentQueueRepository");
const now = Math.floor(Date.now() / 1000);
const iso = (value: number) => new Date(value * 1000).toISOString();
const owner = { livemode: false, customer: "cus_recovery", currency: "usd" };
const price = { id: "price_recovery", recurring: { interval: "day", interval_count: 1 } };
const metadata = { app: "learning_guide", environment: "LOCAL", userId: "learner", orderId: "original", planId: COURSE_PLAN, quoteId: "quote" };
function invoice(id: string, start = now - 3600, initial = false) {
  return { ...owner, id, object: "invoice", status: "paid", amount_paid: 3900, amount_due: 3900, total: 3900,
    collection_method: "charge_automatically", status_transitions: { paid_at: start },
    billing_reason: initial ? "subscription_create" : "subscription_cycle",
    parent: { subscription_details: { subscription: "sub_recovery", metadata } },
    lines: { data: [{ period: { start, end: start + 86400 }, pricing: { price_details: { price: price.id } } }], has_more: false } };
}
const original = invoice("in_first", now - 3600, true);
const renewal = invoice("in_cycle");
const empty = { data: [], has_more: false };
const list = <T>(...data: T[]) => ({ data, has_more: false });

beforeEach(async () => {
  ({ restore } = await isolate("lg-recovery-"));
  Object.assign(process.env, { STRIPE_SANDBOX: "1", PAYMENT_MODE: "stripe", STRIPE_SECRET_KEY: "sk_test_offline_recovery" });
  store = await import("../../services/productStore");
  worker = await import("../../services/paymentReconciliation");
  repository = await import("../../repositories/paymentQueueRepository");
  stripe = (await import("../../services/stripeClient")).getStripe();
  const data = await store.ensureProductData();
  data.orders = [{ id: "original", userId: "learner", quoteId: "quote", planId: COURSE_PLAN, stripeEnvironment: "LOCAL",
    status: "paid", paymentMode: "stripe", kind: "purchase", amountMinor: 3900, currency: "usd",
    stripeSubscriptionId: "sub_recovery", stripeInvoiceId: original.id, stripePaymentIntentId: "pi_in_first",
    servicePeriodStart: iso(now - 3600), servicePeriodEnd: iso(now + 82800), createdAt: iso(now - 3700),
    price: { amountMinor: 3900, currency: "usd", termMonths: 6, lookupKey: "recovery", stripePriceId: price.id,
      billingPeriod: { interval: "day", intervalCount: 1 } } }];
  data.entitlements = []; data.subscriptions = []; data.orderActivities = []; data.stripeEvents = [];
  data.users = [{ id: "learner", email: "recovery@example.test", passwordHash: null, nickname: "Learner", locale: "en-GB",
    role: "student", status: "active", emailVerifiedAt: iso(now - 7200), createdAt: iso(now - 7200) }];
  await writeProductData(data);
  Object.assign(stripe.events, { list: async () => empty });
  Object.assign(stripe.invoices, { retrieve: async (id: string) => id === original.id ? original : renewal, list: async () => empty });
  Object.assign(stripe.subscriptions, { retrieve: async (id: string) => ({ ...owner, id, metadata, status: "active",
    items: list({ price, current_period_start: now - 3600, current_period_end: now + 82800 }), cancel_at_period_end: true }) });
  Object.assign(stripe.invoicePayments, { list: async ({ invoice }: { invoice: string }) => list({ status: "paid", amount_paid: 3900,
    currency: "usd", invoice, payment: { payment_intent: "pi_" + invoice } }) });
  Object.assign(stripe.paymentIntents, { retrieve: async (id: string) => ({ ...owner, id, status: "succeeded", amount_received: 3900,
    latest_charge: { ...owner, payment_intent: id, id: "ch_" + id, paid: true, captured: true, amount: 3900 } }) });
  Object.assign(stripe.refunds, { list: async () => empty });
});
afterEach(async () => { await restore(); });

test("reconciliation drains its leased page without claiming the next page on shutdown", { timeout: 15000 }, async () => {
  await store.editProductData(data => { data.orders = []; });
  let started!: () => void, release!: () => void;
  const reading = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let scans = 0;
  Object.assign(stripe.events, { list: async () => {
    if (++scans > 1) return empty;
    started();
    await gate;
    return { data: [{ id: "evt_cursor", type: "invoice.created", livemode: false }], has_more: true };
  } });
  Object.assign(process.env, { NODE_ENV: "development" });
  const stop = worker.startPaymentReconciliation();
  assert.ok(stop);
  try {
    assert.equal(worker.startPaymentReconciliation(), stop);
    await reading;
    let drained = false;
    const stopping = stop().then(() => { drained = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(drained, false);
    release();
    await stopping;
    const queue = await repository.readPaymentQueue();
    assert.equal(scans, 1);
    assert.equal(queue.scan?.after, "evt_cursor");
    assert.equal(queue.jobs["scan:events"].lease, undefined);
  } finally {
    release();
    await stop();
  }
});

async function lostCheckout() {
  await store.editProductData(data => {
    Object.assign(data.orders[0], { status: "pending", stripeCheckoutSessionId: "cs_lost",
      stripeSubscriptionId: null, stripeInvoiceId: null, stripePaymentIntentId: null, servicePeriodStart: null, servicePeriodEnd: null });
  });
  const session = { ...owner, metadata: { ...metadata, kind: "purchase" }, id: "cs_lost", status: "complete",
    mode: "subscription", payment_status: "paid", subscription: "sub_recovery", amount_total: 3900,
    line_items: list({ price, quantity: 1 }), invoice: original };
  Object.assign(stripe.checkout.sessions, { retrieve: async () => session });
  return session;
}

test("N11 N16 N20 a paid Checkout without a browser return or webhook is recovered after an interrupted provider lookup", async () => {
  await lostCheckout();
  const originalRequest = stripe.invoices.retrieve;
  Object.assign(stripe.invoices, { retrieve: async () => { throw Object.assign(new Error("offline"), { statusCode: 502 }); } });
  await worker.reconcilePayments();
  const held = await store.readProductData();
  assert.equal(held.orders[0].reconciliation?.paymentConfirmed, true);
  assert.equal(held.orders[0].status, "pending");
  assert.equal(held.entitlements.length, 0);
  Object.assign(stripe.invoices, { retrieve: originalRequest });
  await repository.editPaymentQueue(queue => { queue.jobs["order:original"].due = 0; });
  await worker.reconcilePayments();
  const recovered = await store.readProductData();
  assert.equal(recovered.orders[0].status, "paid", JSON.stringify(await worker.listReconciliationIssues(1,10)));
  assert.equal(recovered.orders[0].stripeInvoiceId, original.id);
  assert.equal(recovered.orders[0].stripePaymentIntentId, "pi_in_first");
  assert.equal(recovered.entitlements.length, 1);
  assert.equal(recovered.subscriptions.length, 1);
  assert.equal(recovered.orders[0].reconciliation?.state, "synced");
});

test("N17 local presentment cannot bypass USD checks through webhook fulfilment or worker repair", async () => {
  const session = await lostCheckout();
  Object.assign(session, { presentment_details: { presentment_currency: "cny", presentment_amount: 26000 } });
  const { reconcileRetrievedCheckout } = await import("../../services/stripeCheckoutPayment");
  await assert.rejects(reconcileRetrievedCheckout({ id: "evt_fx", type: "checkout.session.completed" },
    session as unknown as Stripe.Checkout.Session), /presentment mismatch/);
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.orders[0].reconciliation?.actualCurrency, "cny");
  assert.equal(data.orders[0].reconciliation?.actualAmountMinor, 26000);
  assert.equal(data.orders[0].reconciliation?.actualInvoiceId, original.id);
  assert.equal(data.orders[0].reconciliation?.actualPaymentIntentId, "pi_" + original.id);
  assert.equal(data.orders[0].reconciliation?.renewalRisk, false);
  assert.equal(data.entitlements.length, 0);
});

test("an unsubmitted reservation can be closed, while an uncertain creation resumes its paged search", async () => {
  const session = await lostCheckout();
  const { recoverCheckout } = await import("../../services/checkoutRecovery");
  await store.editProductData(data => {
    const order = data.orders[0];
    delete order.stripeCheckoutSessionId;
    order.checkoutStage = "prepared";
  });
  const order = (await store.readProductData()).orders[0];
  await recoverCheckout(order);
  assert.equal((await store.readProductData()).orders[0].status, "failed");
  await store.editProductData(data => Object.assign(data.orders[0], {status:"pending", checkoutStage:"uncertain", closedAt:undefined, closureReason:undefined}));
  const pending = (await store.readProductData()).orders[0];
  const task = { kind:"order" as const, key:"order:original", reference:"original", priority:1, attempts:0, created:Date.now(), due:Date.now() };
  let page = 0;
  Object.assign(stripe.checkout.sessions, { list: async ({starting_after}: {starting_after?:string}) => {
    assert.equal(starting_after, page ? "cs_page_" + page : undefined);
    page++;
    return page === 11 ? list(session) : { data:[{id:"cs_page_" + page}], has_more:true };
  } });
  await assert.rejects(recoverCheckout(pending, task), /search incomplete/);
  assert.equal((await store.readProductData()).orders[0].status, "pending");
  await recoverCheckout(pending, task);
  assert.equal((await store.readProductData()).orders[0].stripeCheckoutSessionId, session.id);
  assert.equal(page, 11);
});

test("overlapping paid periods stay under review through restart and manual sync", async () => {
  await store.editProductData(data => {
    data.orders[0].reconciliation = { state:"review", errorCode:"duplicate_payment", paymentConfirmed:true, retryCount:0, checkedAt:iso(now) };
  });
  await worker.reconcilePayments();
  await assert.rejects(worker.requestOrderSync("original", "admin"), {code:"sync_conflict"});
  const data = await store.readProductData();
  assert.equal(data.orders[0].reconciliation?.state, "review");
  assert.equal(data.entitlements.length, 0);
});

test("N18 a concurrent second paid session is recorded for review without a duplicate entitlement", async () => {
  await lostCheckout();
  await store.editProductData(data => {
    data.subscriptions.push({ id: "existing", stripeSubscriptionId: "sub_other", userId: "learner", planId: COURSE_PLAN,
      courseId: "epicureanism", state: "active", source: "purchase", validFrom: iso(now - 3600),
      validTo: iso(now + 82800), cancelAtPeriodEnd: false });
  });
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.orders[0].reconciliation?.errorCode, "duplicate_payment");
  assert.equal(data.orders[0].reconciliation?.paymentConfirmed, true);
  assert.equal(data.orders[0].reconciliation?.actualAmountMinor, 3900);
  assert.equal(data.subscriptions.length, 1);
  assert.equal(data.entitlements.length, 0);
});

test("N48 an already-refunded charge stops before new access", async () => {
  await lostCheckout();
  Object.assign(stripe.refunds, { list: async () => list({ id: "re_full", charge: "ch_pi_in_first", status: "succeeded", currency: "usd", amount: 3900 }) });
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.orders[0].reconciliation?.errorCode, "refund_review");
  assert.equal(data.entitlements.length, 0);
  assert.equal(data.subscriptions.length, 0);
});

test("N26-31 claims survive restarts, expire, fence stale writes and respect Retry-After and auth failures", async () => {
  const { schedulePayment } = await import("../../services/paymentDiscovery");
  const queue: PaymentQueue = { jobs: {} };
  const job = schedulePayment(queue, "order", "original", 0, "original");
  schedulePayment(queue, "invoice", "in_first", 1, "original");
  await repository.editPaymentQueue(q => { q.jobs = queue.jobs; });
  const claims = await Promise.all([repository.editPaymentQueue(worker.claimPayment), repository.editPaymentQueue(worker.claimPayment)]);
  const first = claims.find(Boolean)!;
  assert.equal(claims.filter(Boolean).length, 1);
  await repository.editPaymentQueue(q => { q.jobs[job.key].lease!.until = 0; });
  const next = await repository.editPaymentQueue(worker.claimPayment);
  assert.notEqual(first.lease?.token, next?.lease?.token);
  await assert.rejects(repository.runClaimed(first, () => store.editProductData(data => { data.orders = []; })), /lease expired/);
  assert.equal((await store.readProductData()).orders.length, 1);
  const at = Date.now();
  for (const [index, delay] of [1, 3, 5, 15, 30, 60, 360].entries()) {
    const failure = worker.recoveryFailure({ statusCode: 503 }, index);
    assert.ok(failure.due >= at + delay * 60000 && failure.due <= Date.now() + delay * 60000);
  }
  assert.ok(worker.recoveryFailure({ statusCode: 429, headers: { "retry-after": "180" } }, 0).due >= at + 180000);
  for (const statusCode of [401,403]) assert.equal(worker.recoveryFailure({ statusCode }, 0).pause, true);
});

test("N44 missing local binding recovers only from matching original subscription, invoice and quote", async () => {
  await store.editProductData(data => { data.orders[0].stripeSubscriptionId = null; data.orders[0].servicePeriodEnd = null; });
  const retrieve = stripe.subscriptions.retrieve;
  Object.assign(stripe.subscriptions, { retrieve: async (id: string) => ({
    ...await retrieve(id), metadata: { ...metadata, quoteId: "another_quote" },
  }) });
  await worker.reconcilePayments();
  assert.equal((await store.readProductData()).subscriptions.length, 0);
  Object.assign(stripe.subscriptions, { retrieve });
  await worker.requestOrderSync("original", "employee");
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.orders[0].stripeSubscriptionId, "sub_recovery");
  assert.equal(data.entitlements[0].validTo, iso(now + 82800));
});

test("N29-31 repeated 429, 503 and invalid credentials pause requests, then a successful lookup clears retry state", async () => {
  const retrieve = stripe.invoices.retrieve;
  let requests = 0;
  const failures = [429, 429, 503, 401];
  Object.assign(stripe.invoices, { retrieve: async (id: string) => {
    const statusCode = failures[requests++];
    if (statusCode) throw Object.assign(new Error("provider unavailable"), { statusCode, headers: { "retry-after": "180" } });
    return retrieve(id);
  } });
  for (let attempt = 1; attempt <= failures.length; attempt++) {
    await worker.reconcilePayments();
    await worker.reconcilePayments();
    assert.equal(requests, attempt);
    const state = (await store.readProductData()).orders[0].reconciliation!;
    assert.equal(state.retryCount, attempt);
    assert.equal(state.state, "retry");
    assert.ok(Date.parse(state.nextRetryAt!) > Date.now() + 175000);
    await repository.editPaymentQueue(q => { q.pausedUntil = 0; q.jobs["order:original"].due = 0; });
  }
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.orders[0].reconciliation!.retryCount, 0);
  assert.equal(data.entitlements.length, 1);
});

test("N43-45 manual sync coalesces, repairs subscription and grant once, preserving exact period, cancellation and notifications", async () => {
  const before = await store.readProductData();
  assert.equal((await worker.requestOrderSync("original", "employee")).state, "queued");
  assert.equal((await worker.requestOrderSync("original", "employee")).state, "running");
  await Promise.all([worker.reconcilePayments(), worker.reconcilePayments()]);
  const data = await store.readProductData();
  assert.equal(data.orders[0].reconciliation?.state, "synced", JSON.stringify(await worker.listReconciliationIssues(1,10)));
  assert.equal(data.subscriptions.length, 1);
  assert.equal(data.subscriptions[0].state, "cancel_at_period_end");
  assert.equal(data.entitlements.length, 1);
  assert.equal(data.entitlements[0].validTo, iso(now + 82800));
  assert.equal(data.orderActivities.filter(a => a.operatorId === "employee" && a.result === "succeeded").length, 1);
  await store.editProductData(current => { current.entitlements = []; });
  await worker.reconcilePayments();
  const repaired = await store.readProductData();
  assert.equal(repaired.entitlements.length, 1);
  assert.equal(repaired.notifications.length, before.notifications.length);
});

test("N19 N25 N40 missed renewals and orphan payments at one timestamp, interrupted pagination, environment isolation", async () => {
  await worker.reconcilePayments();
  await store.editProductData(data => {
    data.orders[0].servicePeriodEnd = data.subscriptions[0].validTo = data.entitlements[0].validTo = iso(now - 3600);
    data.orders[0].servicePeriodStart = iso(now - 90000);
  });
  const event = (id: string, object: object) => ({ id, type: "invoice.paid", created: now, livemode: false, data: { object } });
  const unbound = (environment: string) => ({ ...invoice("in_" + environment),
    parent: { subscription_details: { subscription: "sub_unknown", metadata: { ...metadata, environment, orderId: "missing" } } } });
  let calls = 0;
  Object.assign(stripe.events, { list: async ({ starting_after }: { starting_after?: string }) => {
    calls++;
    if (calls === 1) return { data: [event("evt_1", renewal)], has_more: true };
    assert.equal(starting_after, "evt_1");
    if (calls === 2) throw new Error("temporarily offline");
    return list(event("evt_2", unbound("LOCAL")), event("evt_3", unbound("SIT")), event("evt_4", renewal));
  } });
  const due = () => repository.editPaymentQueue(q => { q.jobs["scan:events"].due = 0; });
  await due(); await worker.reconcilePayments();
  assert.equal((await repository.readPaymentQueue()).scan?.after, "evt_1");
  await due(); await worker.reconcilePayments();
  const queue = await repository.readPaymentQueue();
  assert.ok(queue.checkpoint && !queue.scan);
  const data = await store.readProductData();
  assert.equal(data.orders.filter(item => item.stripeInvoiceId === renewal.id).length, 1);
  assert.equal(data.entitlements[0].validTo, iso(now + 82800));
  assert.deepEqual((await worker.listReconciliationIssues(1,10)).items.map(item => item.reference), ["in_LOCAL"]);
});

test("N17 N30 N51 actual currency mismatch, offline invoice and out-of-band payments do not grant access", async () => {
  Object.assign(stripe.invoices, { retrieve: async () => { throw new Error("offline"); } });
  await worker.reconcilePayments();
  assert.equal((await store.readProductData()).orders[0].reconciliation?.state, "retry");
  Object.assign(stripe.invoices, { retrieve: async () => ({ ...original, currency: "cny", amount_paid: 26000, amount_due: 26000, total: 26000 }) });
  await repository.editPaymentQueue(q => { q.jobs["order:original"].due = 0; });
  await worker.reconcilePayments();
  const issue = (await worker.listReconciliationIssues(1,10)).items[0];
  assert.deepEqual([issue.amountMinor, issue.currency, issue.state], [26000, "cny", "review"]);
  Object.assign(stripe.invoices, { retrieve: async () => original });
  Object.assign(stripe.invoicePayments, { list: async () => empty });
  await worker.requestOrderSync("original", "employee");
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.entitlements.length, 0);
  assert.equal(data.orders[0].reconciliation?.errorCode, "payment_unverified");
});

test("N48-50 concurrent refund between provider lookup and local repair cannot resurrect access", async () => {
  Object.assign(stripe.refunds, { list: async () => {
    await store.editProductData(data => { data.orders[0].status = "refunded"; });
    return empty;
  } });
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.equal(data.orders[0].status, "refunded");
  assert.equal(data.entitlements.length, 0);
  assert.equal(data.subscriptions.length, 0);
});

test("N52 daily historical invoice catch-up after Events retention preserves current access", async () => {
  await worker.reconcilePayments();
  const previous = invoice("in_previous", now - 60 * 86400);
  Object.assign(stripe.invoices, { retrieve: async () => previous, list: async () => list(previous) });
  await repository.editPaymentQueue(q => { q.checkpoint = now - 40 * 86400; q.jobs["history:subscriptions"].due = q.jobs["scan:events"].due = 0; });
  await worker.reconcilePayments();
  const data = await store.readProductData();
  assert.ok(data.orders.some(item => item.stripeInvoiceId === previous.id));
  assert.equal(data.entitlements[0].validTo, iso(now + 82800));
  assert.ok((await worker.listReconciliationIssues(1,10)).items.some(item => item.reason === "history_gap"));
});

test("lease validation locks the queue on the caller's product transaction and rejects a replaced token", async () => {
  const { paymentLease } = await import("../../repositories/paymentLease");
  const task = { key: "order:test", kind: "order" as const, reference: "test", priority: 0,
    created: 1, due: 1, attempts: 1, lease: { token: "current", until: Date.now() + 60_000 } };
  await repository.runClaimed(task, async () => {
    const validate = paymentLease.getStore()!;
    let token = "current";
    const read = async (sql: string, args?: unknown[]) => {
      assert.match(sql, /WHERE path=\$1 FOR UPDATE/);
      assert.match(String(args?.[0]), /^learning_guide\/payment-recovery-/);
      const queue = { jobs: { [task.key]: { ...task, lease: { ...task.lease, token } } } };
      return { rows: [{ content: JSON.stringify(queue) }] };
    };
    await validate(read as unknown as typeof import("../../services/persistence/db").query);
    token = "reassigned";
    await assert.rejects(validate(read as unknown as typeof import("../../services/persistence/db").query), /lease expired/);
  });
});
