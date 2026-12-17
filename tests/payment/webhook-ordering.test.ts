import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import { checkoutFixture, day, iso, upgradeFixture } from "./webhook-fixture";
import { COURSE_ID, PLAN_ID } from "../unit/helpers/my-learning";

// Node's default exit status would accept a suite of skipped tests. Check the
// named scenarios that actually ran, independently of discovery counts.
const required = [
  "renewal/first-delivered", "renewal/first-delayed", "renewal/checkout-offline",
  "renewal/status-delayed", "renewal/owner-conflict", "renewal/legacy-no-period",
  "trial/trialing", "trial/canceled", "trial/past_due", "purchase/purchase", "purchase/missing-kind",
  "upgrade/visible", "upgrade/delayed", "upgrade/invoice-only",
];
const executed = new Set<string>();
function scenario(id: string, title: string, run: (t: TestContext) => Promise<void>) {
  test(id + " " + title, { timeout: 15_000 }, async t => {
    executed.add(id);
    await run(t);
  });
}
after(() => {
  assert.deepEqual([...executed].sort(), [...required].sort(), "every payment delivery scenario must run");
});

for (const timing of ["first-delivered", "first-delayed", "checkout-offline"]) {
  scenario("renewal/" + timing, "a refunded first term cannot block or replace a later paid term", async t => {
    const f = await checkoutFixture(t);
    process.env.PORTAL_ORDERS_TOKEN = randomBytes(24).toString("hex");
    await f.seed();
    await f.deliver("evt_checkout", "checkout.session.completed", f.session, f.start);
    if (timing === "first-delivered") await f.deliver("evt_first", "invoice.paid", f.first, f.start);
    await f.store.confirmBackofficeOrderRefund(f.order.id, "qa");
    assert.equal((await f.store.readProductData()).orders[0].status, "refunded");
    assert.equal((await f.access()).allowed, false);

    Object.assign(f.subscription.items.data[0], { current_period_start: f.current, current_period_end: f.end });
    f.provider.listAvailable = timing !== "checkout-offline";
    const before = f.provider.listRequests;
    for (const id of ["evt_renew", "evt_renew", "evt_renew_copy"]) {
      await f.deliver(id, "invoice.paid", f.renewal, f.current);
      const access = await f.access();
      assert.equal(access.allowed, true);
      assert.equal(access.validTo, iso(f.end));
    }
    if (timing === "checkout-offline") assert.equal(f.provider.listRequests, before);
    f.provider.listAvailable = true;
    await f.deliver("evt_first", "invoice.paid", f.first, f.start);
    await f.deliver("evt_first_copy", "invoice.paid", f.first, f.start);
    const data = await f.store.readProductData();
    assert.equal(data.orders.length, 2);
    assert.equal(data.orders.find(o => o.id === f.order.id)?.status, "refunded");
    const renewal = data.orders.find(o => o.stripeInvoiceId === f.renewal.id);
    assert.ok(renewal);
    assert.equal(renewal.status, "paid");
    assert.equal(renewal.stripePaymentIntentId, f.renewal.payment_intent);
    assert.equal(renewal.amountMinor, 4900);
    assert.equal(renewal.servicePeriodStart, iso(f.current));
    assert.equal(renewal.servicePeriodEnd, iso(f.end));
    assert.deepEqual(data.entitlements.filter(e => e.state === "active").map(e => e.sourceOrderId), [renewal.id]);
    assert.equal((await f.access()).allowed, true);
  });
}

for (const [scenarioId, expectedStatus] of [["status-delayed", 500], ["owner-conflict", 400]] as const) {
  scenario("renewal/" + scenarioId, "a paid renewal remains retryable until the subscription is consistent", async t => {
    const f = await checkoutFixture(t);
    await f.seed();
    await f.deliver("evt_checkout", "checkout.session.completed", f.session, f.start);
    await f.deliver("evt_first", "invoice.paid", f.first, f.start);
    assert.equal((await f.access()).allowed, false, "the first term has ended");
    const original = await f.store.readProductData();
    Object.assign(f.subscription.items.data[0], { current_period_start: f.current, current_period_end: f.end });
    if (scenarioId === "status-delayed") f.subscription.status = "past_due";
    else f.subscription.metadata.userId = "another_student";
    for (const id of ["evt_renew", "evt_renew", "evt_renew_copy"]) {
      await f.deliver(id, "invoice.paid", f.renewal, f.current, expectedStatus);
    }
    const waiting = await f.store.readProductData();
    assert.deepEqual(waiting.stripeEvents, original.stripeEvents);
    assert.deepEqual(waiting.orders, original.orders);
    assert.deepEqual(waiting.subscriptions, original.subscriptions);
    assert.deepEqual(waiting.entitlements, original.entitlements);
    assert.equal((await f.access()).allowed, false);

    f.subscription.status = "active";
    f.subscription.metadata.userId = f.order.userId;
    await f.deliver("evt_recovered", "customer.subscription.updated", f.subscription);
    assert.equal((await f.access()).allowed, false, "a status change alone cannot grant a term");
    for (const id of ["evt_renew", "evt_renew", "evt_renew_copy"]) {
      await f.deliver(id, "invoice.paid", f.renewal, f.current);
      const data = await f.store.readProductData();
      assert.equal(data.stripeEvents.filter(event => event.id === id).length, 1);
      assert.equal(data.orders.length, 2);
      const paid = data.orders.find(o => o.stripeInvoiceId === f.renewal.id);
      assert.equal(paid?.status, "paid");
      assert.equal(paid.userId, f.order.userId);
      assert.equal(paid.amountMinor, f.renewal.amount_paid);
      assert.equal(paid.stripePaymentIntentId, f.renewal.payment_intent);
      assert.equal(data.subscriptions.length, 1);
      assert.deepEqual(data.entitlements.filter(e => e.state === "active").map(e => e.sourceOrderId), [paid.id]);
      const access = await f.access();
      assert.equal(access.allowed, true);
      assert.equal(access.validTo, iso(f.end));
    }
  });
}

scenario("renewal/legacy-no-period", "a historical payment cannot inherit today's subscription window", async t => {
  const f = await checkoutFixture(t);
  const id = f.subscription.id;
  const common = { userId: f.order.userId, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
    device: "pc", source: "purchase", validFrom: iso(f.start), validTo: iso(f.current), state: "expired" } as const;
  f.data.orders = [{ ...f.order, kind: undefined, price: undefined, status: "paid", stripeSubscriptionId: id,
    stripeInvoiceId: f.first.id, stripePaymentIntentId: f.first.payment_intent, paidAt: iso(f.start) }];
  f.data.subscriptions = [{ ...common, id: "old", planId: PLAN_ID, cancelAtPeriodEnd: false,
    stripeSubscriptionId: id, stripeCustomerId: f.customer }];
  f.data.entitlements = [{ ...common, id: "old-grant", subscriptionId: "old", sourceOrderId: f.order.id }];
  Object.assign(f.subscription.items.data[0], { current_period_start: f.current, current_period_end: f.end });
  const old = f.invoice("in_previous", f.start - 170 * day, f.start, "subscription_cycle");
  const missing = { ...old, lines: undefined };
  f.invoices.push(old);
  const lines = old.lines;
  Object.assign(old, { lines: undefined });
  await f.seed();
  await f.deliver("evt_previous", "invoice.paid", missing, f.now, 500);
  assert.equal((await f.store.readProductData()).stripeEvents.length, 0);
  assert.equal((await f.access()).allowed, false);
  old.lines = lines;
  for (const eventId of ["evt_previous", "evt_previous", "evt_previous_copy"]) {
    await f.deliver(eventId, "invoice.paid", missing);
    assert.equal((await f.access()).allowed, false);
    const data = await f.store.readProductData();
    assert.equal(data.orders.length, 2);
    assert.equal(data.orders.find(row => row.stripeInvoiceId === old.id)?.servicePeriodEnd, iso(f.start));
    assert.equal(data.subscriptions[0].validTo, iso(f.current));
  }
  await f.deliver("evt_actual_renewal", "invoice.paid", { ...f.renewal, lines: undefined });
  assert.equal((await f.access()).validTo, iso(f.end));
});

for (const status of ["trialing", "canceled", "past_due"]) {
  scenario("trial/" + status, "a late free initial invoice never creates a purchase or grants access", async t => {
    const f = await checkoutFixture(t);
    const start = f.now - 4 * day;
    const common = { userId: f.order.userId, planId: PLAN_ID, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
      device: "pc", source: "trial", validFrom: iso(start), validTo: iso(f.current) } as const;
    f.data.orders = [{ ...f.order, kind: "trial_activation", price: undefined, status: "paid", amountMinor: 0,
      stripeSubscriptionId: f.subscription.id, createdAt: iso(start) }];
    f.data.subscriptions = [{ ...common, id: "trial", state: "trial_canceled", cancelAtPeriodEnd: false,
      stripeSubscriptionId: f.subscription.id, stripeCustomerId: f.customer }];
    f.data.entitlements = [{ ...common, id: "trial-grant", subscriptionId: "trial", state: "active" }];
    const invoice = f.invoice("in_trial", start, f.current, "subscription_create", 0);
    f.invoices.push(invoice);
    f.subscription.status = status;
    await f.seed();
    assert.equal((await f.access()).allowed, false);
    for (const id of ["evt_trial", "evt_trial", "evt_trial_copy"]) {
      await f.deliver(id, "invoice.paid", invoice, start);
      assert.equal((await f.access()).allowed, false);
      const data = await f.store.readProductData();
      assert.deepEqual(data.orders.map(o => o.kind), ["trial_activation"]);
      assert.equal(data.subscriptions.some(s => s.source === "purchase"), false);
      assert.equal(data.entitlements.some(e => e.source === "purchase"), false);
    }
  });
}

for (const kind of ["purchase", undefined] as const) {
  scenario("purchase/" + (kind ?? "missing-kind"), "legacy checkout and invoice share one payment", async t => {
    const f = await checkoutFixture(t);
    f.data.orders = [{ ...f.order, price: undefined, kind }];
    const { userId, planId, quoteId } = f.order;
    const checkout = { ...f.session, subscription: f.subscription.id, metadata: { userId, planId, quoteId },
      payment_intent: f.first.payment_intent };
    await f.seed();
    await f.deliver("evt_legacy", "checkout.session.completed", checkout, f.start);
    for (const id of ["evt_invoice", "evt_invoice", "evt_invoice_copy"]) {
      await f.deliver(id, "invoice.paid", f.first, f.start);
      const data = await f.store.readProductData();
      assert.equal(data.orders.length, 1);
      const [original] = data.orders;
      assert.equal(original.id, f.order.id);
      assert.equal(original.userId, userId);
      assert.equal(original.status, "paid");
      assert.equal(original.amountMinor, 4900);
      assert.equal(original.stripeInvoiceId, f.first.id);
      assert.equal(original.stripePaymentIntentId, f.first.payment_intent);
      assert.equal(data.entitlements.length, 1);
      assert.equal(data.subscriptions.length, 1);
      assert.equal(data.entitlements[0].userId, userId);
      assert.equal(data.entitlements[0].subscriptionId, data.subscriptions[0].id);
    }
  });
}

for (const timing of ["visible", "delayed", "invoice-only"]) {
  scenario("upgrade/" + timing, "late payment linkage repairs one upgrade and its full refund revokes access", async t => {
    const f = await upgradeFixture(t);
    f.provider.paymentsVisible = timing === "visible";
    // Newer invoices may only expose their PaymentIntent via InvoicePayment.
    if (timing === "invoice-only") f.first.payment_intent = null;
    await f.seed();
    await f.deliver("evt_upgrade", "checkout.session.completed", f.session, f.current);
    const before = await f.store.readProductData();
    const pendingLink = before.orders.find(o => o.id === f.order.id);
    assert.equal(pendingLink?.status, "paid");
    if (timing === "invoice-only") assert.ok(!pendingLink.stripePaymentIntentId);
    if (timing === "visible") assert.equal(pendingLink.stripePaymentIntentId, f.charge.payment_intent);

    f.provider.paymentsVisible = true;
    if (timing !== "invoice-only") {
      for (const id of ["evt_upgrade", "evt_upgrade_copy"]) {
        await f.deliver(id, "checkout.session.completed", f.session, f.current);
        const replay = await f.store.readProductData();
        assert.equal(replay.orders.find(o => o.id === f.order.id)?.stripePaymentIntentId, f.charge.payment_intent);
        assert.equal(replay.entitlements.filter(e => e.sourceOrderId === f.order.id).length, 1);
      }
    }
    await f.deliver("evt_upgrade_invoice", "invoice.paid", f.first, f.current);
    const repaired = await f.store.readProductData();
    assert.equal(repaired.orders.find(o => o.id === f.order.id)?.stripePaymentIntentId, f.charge.payment_intent);
    assert.equal(repaired.entitlements.filter(e => e.sourceOrderId === f.order.id && e.state === "active").length, 1);
    assert.equal((await f.access()).allowed, true);

    async function assertRefunded() {
      const data = await f.store.readProductData();
      assert.equal(data.orders.length, 2);
      const upgraded = data.orders.find(o => o.id === f.order.id);
      assert.equal(upgraded?.status, "refunded");
      assert.equal(upgraded.amountMinor, 3000);
      assert.equal(upgraded.refundedAmountMinor, 3000);
      assert.equal(data.orders.find(o => o.id === "order_previous")?.status, "paid");
      assert.deepEqual(data.entitlements.filter(e => e.sourceOrderId === f.order.id).map(e => e.state), ["revoked"]);
      assert.equal((await f.access()).allowed, false);
    }
    for (const id of ["evt_refund", "evt_refund", "evt_refund_copy"]) {
      await f.deliver(id, "charge.refunded", f.charge);
      await assertRefunded();
    }
    // An earlier payment fact can be delivered again under a new event id.
    await f.deliver("evt_late_paid", "invoice.paid", f.first, f.current);
    await assertRefunded();
  });
}
