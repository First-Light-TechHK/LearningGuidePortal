import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { checkoutFixture, day, iso } from "../payment/webhook-fixture";
import { COURSE_ID, PLAN_ID } from "./helpers/my-learning";

async function expiredTrial(t: TestContext) {
  const f = await checkoutFixture(t);
  const start = f.current - 3 * day;
  const common = {
    userId: f.order.userId, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
    device: "pc", source: "trial", validTo: iso(f.current), state: "expired",
  } as const;
  f.data.orders = [{ ...f.order, kind: "trial_activation", price: undefined, amountMinor: 0, status: "paid",
    stripeSubscriptionId: f.subscription.id, createdAt: iso(start) }];
  f.data.subscriptions = [{ ...common, id: "trial", planId: PLAN_ID, cancelAtPeriodEnd: false, validFrom: iso(start),
    stripeSubscriptionId: f.subscription.id, stripeCustomerId: f.customer }];
  f.data.entitlements = [{ ...common, id: "trial-grant", subscriptionId: "trial" }];
  const free = f.invoice("in_trial_initial", start, f.current, "subscription_create", 0);
  f.invoices.push(free);
  await f.seed();
  assert.equal(await f.store.isLegacyStripeSubscription(f.subscription.id), true);
  assert.equal((await f.access()).allowed, false);
  return { ...f, free };
}

test("a late paid cycle can recover a naturally expired legacy trial exactly once, for the billed period only", async t => {
  const f = await expiredTrial(t);
  // The current subscription snapshot does not describe the delivered invoice.
  f.subscription.items.data[0].current_period_end = f.end + 180 * day;
  for (const id of ["evt_charge", "evt_charge", "evt_delivery_copy"]) {
    await f.deliver(id, "invoice.paid", f.renewal);
    await f.deliver("evt_free_" + id, "invoice.paid", f.free);
    const data = await f.store.readProductData();
    const purchases = data.orders.filter(order => order.kind === "purchase");
    assert.equal(purchases.length, 1);
    assert.equal(purchases[0].stripeInvoiceId, f.renewal.id);
    assert.equal(purchases[0].paidAt, iso(f.current));
    assert.equal(purchases[0].servicePeriodStart, iso(f.current));
    assert.equal(purchases[0].servicePeriodEnd, iso(f.end));
    assert.equal(purchases[0].stripeLivemode, false);
    const grants = data.entitlements.filter(grant => grant.state === "active");
    assert.equal(grants.length, 1);
    assert.equal(grants[0].source, "purchase");
    assert.equal(grants[0].sourceOrderId, purchases[0].id);
    assert.equal(grants[0].validTo, iso(f.end));
    assert.equal((await f.access()).allowed, true);
    assert.equal(data.stripeEvents.filter(event => event.id === id).length, 1);
  }
});

test("a signed positive cycle must not revive a canceled local trial even with an active remote snapshot", async t => {
  const f = await expiredTrial(t);
  f.data.subscriptions[0].state = "trial_canceled";
  await f.seed();
  await f.deliver("evt_canceled_paid", "invoice.paid", f.renewal);
  assert.equal((await f.access()).allowed, false);
  const data = await f.store.readProductData();
  assert.deepEqual(data.orders.map(order => order.kind), ["trial_activation"]);
  assert.equal(data.entitlements.some(grant => grant.source === "purchase"), false);
});

async function postInvoice(f: Awaited<ReturnType<typeof expiredTrial>>, id: string, invoice: object) {
  const payload = JSON.stringify({ id, object: "event", type: "invoice.paid", created: f.now, livemode: false, data: { object: invoice } });
  const signature = f.stripe.webhooks.generateTestHeaderString({ payload, secret: process.env.STRIPE_WEBHOOK_SECRET! });
  const { POST } = await import("@/app/api/payment/webhook/route");
  return POST(new Request("http://localhost/api/payment/webhook", { method: "POST", headers: { "stripe-signature": signature }, body: payload }));
}

test("new InvoicePayment evidence can arrive later for an old trial without consuming the first retry", async t => {
  const f = await expiredTrial(t);
  const modern = { ...f.renewal, payment_intent: undefined };
  f.provider.paymentsVisible = false;
  const id = "evt_awaiting_payment";
  assert.equal((await postInvoice(f, id, modern)).status, 500);
  const pending = await f.store.readProductData();
  assert.equal(pending.stripeEvents.some(row => row.id === id), false);
  assert.equal(pending.orders.length, 1);
  assert.equal((await f.access()).allowed, false);
  f.provider.paymentsVisible = true;
  await f.deliver(id, "invoice.paid", modern);
  await f.deliver(id, "invoice.paid", modern);
  const data = await f.store.readProductData();
  const purchases = data.orders.filter(order => order.kind === "purchase");
  assert.equal(purchases.length, 1);
  assert.equal(purchases[0].stripePaymentIntentId, "pi_" + f.renewal.id);
  assert.equal(purchases[0].servicePeriodEnd, iso(f.end));
  assert.equal((await f.access()).allowed, true);
});

test("the legacy webhook rejects contradictory ownership and refuses to infer trial dates from the current subscription", async t => {
  const f = await expiredTrial(t);
  for (const change of [
    { customer: "cus_different" }, { metadata: { userId: "another_student" } },
    { parent: { subscription_details: { subscription: f.subscription.id } }, subscription: "sub_other" },
    { livemode: true },
  ]) {
    assert.equal((await postInvoice(f, "evt_bad_owner", { ...f.renewal, ...change })).status, 400);
  }
  for (const lines of [
    { data: [] }, { ...f.renewal.lines, has_more: true }, { data: [...f.renewal.lines.data, ...f.renewal.lines.data] },
    { data: [{ ...f.renewal.lines.data[0], subscription: "sub_elsewhere" }] },
  ]) {
    assert.equal((await postInvoice(f, "evt_bad_period", { ...f.renewal, lines })).status, 500);
  }
  const data = await f.store.readProductData();
  assert.equal(data.orders.length, 1);
  assert.equal(data.stripeEvents.length, 0);
  assert.equal((await f.access()).allowed, false);
});

test("a failed legacy renewal does not move a canceled trial into grace or reopen its grant", async t => {
  const f = await expiredTrial(t);
  f.data.subscriptions[0].state = "trial_canceled";
  f.data.entitlements[0].state = "active"; // A stale historical flag must not override the ended trial.
  f.subscription.status = "past_due";
  Object.assign(f.renewal, { status: "open", amount_paid: 0, status_transitions: { paid_at: null } });
  await f.seed();
  for (const id of ["evt_failed", "evt_failed", "evt_failed_copy"]) {
    await f.deliver(id, "invoice.payment_failed", f.renewal);
    const data = await f.store.readProductData();
    assert.notEqual(data.subscriptions[0].state, "grace");
    assert.equal(data.subscriptions[0].validTo, iso(f.current));
    assert.equal(data.entitlements[0].validTo, iso(f.current));
    assert.equal((await f.access()).allowed, false);
  }
});

test("a failed initial trial invoice or an obsolete service period never creates an extra grace period", async t => {
  const f = await expiredTrial(t);
  f.data.subscriptions[0].state = "active";
  f.data.entitlements[0].state = "active";
  f.subscription.status = "past_due";
  Object.assign(f.free, { status: "open", status_transitions: { paid_at: null } });
  Object.assign(f.first, { billing_reason: "subscription_cycle", status: "open", amount_paid: 0, status_transitions: { paid_at: null } });
  await f.seed();
  for (const invoice of [f.free, f.first]) {
    await f.deliver("evt_old_failure_" + invoice.id, "invoice.payment_failed", invoice);
    const data = await f.store.readProductData();
    assert.notEqual(data.subscriptions[0].state, "grace");
    assert.equal(data.entitlements[0].validTo, iso(f.current));
    assert.equal((await f.access()).allowed, false);
  }
});

test("a modern paid cycle arriving before trial Checkout uses trial_start and survives the delayed zero invoice", async t => {
  const f = await checkoutFixture(t);
  const start = f.current - 3 * day;
  Object.assign(f.order, { kind: "trial_activation", amountMinor: 0, createdAt: iso(start) });
  Object.assign(f.session, { amount_total: 0, payment_status: "no_payment_required" });
  Object.assign(f.subscription, { trial_start: start, trial_end: f.current });
  Object.assign(f.subscription.items.data[0], { current_period_start: f.current, current_period_end: f.end });
  Object.assign(f.first, f.invoice(f.first.id, start, f.current, "subscription_create", 0));
  await f.seed();
  for (const id of ["evt_modern_charge", "evt_modern_charge", "evt_cycle_copy"]) {
    await f.deliver(id, "invoice.paid", f.renewal, f.current);
    assert.equal((await f.access()).allowed, true);
    await f.deliver("evt_modern_checkout", "checkout.session.completed", f.session, start);
    await f.deliver("evt_free_" + id, "invoice.paid", f.first, start);
    const data = await f.store.readProductData();
    assert.equal(data.orders.length, 2);
    const activation = data.orders.find(row => row.kind === "trial_activation");
    assert.equal(activation?.servicePeriodStart, iso(start));
    assert.equal(activation?.servicePeriodEnd, iso(f.current));
    assert.equal(activation?.amountMinor, 0);
    const purchase = data.orders.find(row => row.kind === "purchase");
    assert.equal(purchase?.stripeInvoiceId, f.renewal.id);
    assert.equal(purchase?.servicePeriodStart, iso(f.current));
    assert.equal(purchase?.servicePeriodEnd, iso(f.end));
    assert.deepEqual(data.entitlements.filter(row => row.state === "active").map(row => row.sourceOrderId), [purchase?.id]);
    assert.equal((await f.access()).validTo, iso(f.end));
  }
});

for (const adapter of ["modern", "legacy"]) {
  test(adapter + " trial recovery requires provider dates matching the stored zero-length trial", async t => {
    const f = await expiredTrial(t);
    const activation = f.data.orders[0];
    if (adapter === "modern") activation.price = f.order.price;
    activation.servicePeriodStart = activation.servicePeriodEnd = iso(f.current);
    f.data.subscriptions[0].validFrom = iso(f.current);
    await f.seed();
    const snapshot = await f.store.readProductData();
    const id = "evt_old_zero_length";
    for (const dates of [{}, { trial_start: f.current - 3 * day, trial_end: f.current + 5 }]) {
      Object.assign(f.subscription, dates);
      assert.equal((await postInvoice(f, id, f.renewal)).status, 500);
      const before = await f.store.readProductData();
      assert.equal(before.stripeEvents.some(row => row.id === id), false);
      assert.deepEqual(before.orders, snapshot.orders);
      assert.deepEqual(before.subscriptions, snapshot.subscriptions);
      assert.deepEqual(before.entitlements, snapshot.entitlements);
    }
    Object.assign(f.subscription, { trial_start: f.current - 3 * day, trial_end: f.current });
    await f.deliver(id, "invoice.paid", f.renewal);
    const data = await f.store.readProductData();
    assert.equal(data.orders.length, 2);
    assert.equal(data.orders.find(row => row.kind === "trial_activation")?.servicePeriodStart, iso(f.current - 3 * day));
    assert.equal(data.orders.find(row => row.kind === "purchase")?.servicePeriodEnd, iso(f.end));
    assert.equal((await f.access()).allowed, true);
  });
}

test("a confirmed legacy charge retains access until a replay can enrich it with a verified receipt", async t => {
  const f = await expiredTrial(t);
  const id = "evt_receipt_pending";
  f.provider.paymentsVisible = false;
  await f.deliver(id, "invoice.paid", f.renewal);
  const before = await f.store.readProductData();
  const order = before.orders.find(row => row.kind === "purchase");
  assert.ok(order);
  assert.equal(order.paymentEvidence, undefined);
  assert.equal((await f.access()).allowed, true);
  f.provider.paymentsVisible = true;
  await f.deliver(id, "invoice.paid", f.renewal);
  const after = await f.store.readProductData();
  assert.deepEqual(after.orders.find(row => row.id === order.id)?.paymentEvidence,
    { live: false, paymentIntentId: f.renewal.payment_intent });
  assert.deepEqual(after.entitlements, before.entitlements);
  assert.deepEqual(after.subscriptions, before.subscriptions);
  assert.equal(after.orders.length, before.orders.length);
  assert.equal(after.stripeEvents.length, before.stripeEvents.length);
});

test("a zero-value non-trial initial invoice can still identify the original legacy purchase", async t => {
  const f = await expiredTrial(t);
  const invoice = f.invoice("in_free_purchase", f.current, f.end, "subscription_create", 0);
  Object.assign(f.data.orders[0], { kind: "purchase", createdAt: iso(f.current) });
  Object.assign(f.data.subscriptions[0], { source: "purchase", state: "active", validFrom: iso(f.current), validTo: iso(f.end) });
  Object.assign(f.data.entitlements[0], { source: "purchase", state: "active", validTo: iso(f.end), sourceOrderId: f.order.id });
  await f.seed();
  await f.deliver("evt_free_purchase", "invoice.paid", invoice);
  const after = await f.store.readProductData();
  assert.equal(after.orders.length, 1);
  assert.equal(after.orders[0].stripeInvoiceId, invoice.id);
  assert.equal(after.orders[0].paymentEvidence, undefined);
  assert.equal((await f.access()).allowed, true);
});

for (const kind of ["trial_activation", undefined]) {
  test(`legacy trial Checkout (${kind ?? "missing kind"}) delivered after trial_end cannot start a second trial clock`, async t => {
    const f = await checkoutFixture(t);
    const start = f.current - 3 * day;
    Object.assign(f.order, { kind: "trial_activation", price: undefined, amountMinor: 0, createdAt: iso(start) });
    Object.assign(f.subscription, { trial_start: start, trial_end: f.current, status: "past_due" });
    const session = { ...f.session, subscription: f.subscription.id, amount_total: 0, payment_status: "no_payment_required",
      metadata: { ...f.metadata, app: undefined, kind } };
    await f.seed();
    for (const id of ["evt_old_trial", "evt_old_trial", "evt_old_trial_copy"]) {
      await f.deliver(id, "checkout.session.completed", session, start);
      assert.equal((await f.access()).allowed, false);
      const data = await f.store.readProductData();
      assert.equal(data.subscriptions.length, 1);
      assert.equal(data.subscriptions[0].validTo, iso(f.current));
      assert.equal(data.orders[0].servicePeriodStart, iso(start));
      assert.equal(data.orders[0].servicePeriodEnd, iso(f.current));
    }
    f.subscription.status = "active";
    await f.deliver("evt_real_cycle", "invoice.paid", f.renewal);
    assert.equal((await f.access()).validTo, iso(f.end));
  });
}

test("legacy purchase Checkout uses its original payment date when delivered after expiration", async t => {
  const f = await checkoutFixture(t);
  const start = f.current - 260 * day;
  Object.assign(f.order, { kind: undefined, price: undefined, createdAt: iso(start) });
  const checkout = { ...f.session, subscription: f.subscription.id, payment_intent: f.first.payment_intent,
    metadata: { ...f.metadata, app: undefined } };
  await f.seed();
  await f.deliver("evt_ancient_purchase", "checkout.session.completed", checkout, start);
  assert.equal((await f.access()).allowed, false);
  const data = await f.store.readProductData();
  assert.equal(data.orders[0].servicePeriodStart, iso(start));
  assert.ok(Date.parse(data.orders[0].servicePeriodEnd!) < Date.now());
});
