import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { checkoutFixture, day, iso } from "../payment/webhook-fixture";

// This historical upgrade changes the price on one subscription. The newer
// coupon flow creates a second Stripe subscription and cannot stand in for it.
async function inPlaceUpgrade(t: TestContext) {
  const f = await checkoutFixture(t);
  const { subscription, store, order, start, current, customer } = f;
  const prorationDate = current - day;
  t.mock.timers.enable({ apis: ["Date"], now: prorationDate * 1000 });
  order.planId = f.metadata.planId = "european-humanities-pc-6";
  f.provider.paymentsVisible = false;
  await f.seed();
  await f.deliver("evt_checkout", "checkout.session.completed", f.session, start);
  const source = (await store.readProductData()).subscriptions[0];
  const targetPlan = "everything-pc-6";
  const itemId = "si_upgrade";
  await store.editProductData(data => {
    data.quotes.push({
      id: "quote_upgrade", userId: order.userId, kind: "upgrade", planId: targetPlan, sourceSubscriptionId: source.id,
      currency: "usd", amountMinor: 3000, createdAt: iso(prorationDate), expiresAt: iso(prorationDate + 900),
      price: { ...order.price!, stripePriceId: "price_everything", amountMinor: 9900 },
      upgradeProration: {
        customerId: customer, subscriptionId: subscription.id, sourcePriceId: "price_a", itemId,
        periodStart: start, periodEnd: current, billingCycleAnchor: start, prorationDate,
        debitMinor: 6000, creditMinor: 3000, adjustmentsMinor: 0, invoiceTotalMinor: 3000, amountDueMinor: 3000,
      },
    });
  });
  const { order: upgrade } = await store.createPendingStripeUpgradeOrderFromQuote(order.userId, "quote_upgrade");
  Object.assign(subscription, { billing_cycle_anchor: start });
  Object.assign(subscription.items.data[0], { id: itemId, quantity: 1, price: { id: "price_everything" } });
  const invoice = f.invoice("in_upgrade", prorationDate, current, "subscription_update", 3000);
  Object.assign(invoice, { created: prorationDate, total: 3000,
    lines: { has_more: false, data: [6000, -3000].map(amount => ({ amount, period: { start: prorationDate, end: current },
      parent: { subscription_item_details: { subscription_item: itemId, proration: true } } })) } });
  f.invoices.push(invoice);
  f.provider.paymentsVisible = true;
  await f.deliver("evt_upgrade", "invoice.paid", invoice, prorationDate);
  const upgraded = await store.readProductData();
  const target = upgraded.subscriptions.find(row => row.planId === targetPlan);
  assert.ok(target && target.state === "active");
  assert.deepEqual(upgraded.entitlements.filter(row => row.state === "active").map(row => row.sourceOrderId), [upgrade.id]);
  return { ...f, source, target, upgrade, upgraded };
}

test("a delayed initial Category invoice enriches only the original payment after an in-place upgrade", async t => {
  const f = await inPlaceUpgrade(t);
  for (const id of ["evt_first", "evt_first", "evt_first_copy"]) {
    await f.deliver(id, "invoice.paid", f.first, f.start);
    const data = await f.store.readProductData();
    const initial = data.orders.find(row => row.id === f.order.id);
    assert.equal(initial?.stripeInvoiceId, f.first.id);
    assert.equal(initial?.paymentEvidence?.paymentIntentId, f.first.payment_intent);
    assert.deepEqual(data.entitlements, f.upgraded.entitlements);
    assert.deepEqual(data.subscriptions, f.upgraded.subscriptions);
    assert.deepEqual(data.notifications, f.upgraded.notifications);
  }
  await f.store.confirmBackofficeOrderRefund(f.upgrade.id, "qa");
  assert.equal((await f.access()).allowed, false);
});

for (const legacy of [false, true]) {
  test(`a distinct paid period renews only Everything after refund of an in-place upgrade (legacy=${legacy})`, async t => {
    const f = await inPlaceUpgrade(t);
    if (legacy) {
      await f.store.editProductData(data => {
        delete data.subscriptions.find(row => row.id === f.source.id)!.supersededBy;
        data.subscriptions.reverse();
      });
    }
    await f.store.confirmBackofficeOrderRefund(f.upgrade.id, "qa");
    assert.equal((await f.access()).allowed, false);
    t.mock.timers.reset();
    Object.assign(f.subscription.items.data[0], { current_period_start: f.current, current_period_end: f.end });
    Object.assign(f.renewal, f.invoice(f.renewal.id, f.current, f.end, "subscription_cycle", 9900));
    f.renewal.lines.data[0].pricing.price_details.price = "price_everything";
    for (const id of ["evt_next", "evt_next", "evt_next_copy"]) await f.deliver(id, "invoice.paid", f.renewal);
    const data = await f.store.readProductData();
    assert.equal(data.orders.length, 3);
    const renewal = data.orders.find(row => row.stripeInvoiceId === f.renewal.id);
    assert.equal(renewal?.planId, f.target.planId);
    assert.equal(data.orders.find(row => row.id === f.upgrade.id)?.status, "refunded");
    const source = data.subscriptions.find(row => row.id === f.source.id);
    assert.equal(source?.state, "expired");
    if (!legacy) assert.equal(source.supersededBy, f.target.id);
    assert.deepEqual(data.entitlements.filter(row => row.state === "active").map(row => [row.subscriptionId, row.sourceOrderId]),
      [[f.target.id, renewal?.id]]);
    assert.equal((await f.access()).validTo, iso(f.end));
  });
}

test("conflicting legacy upgrade links do not select an arbitrary expired contract", async t => {
  const f = await inPlaceUpgrade(t);
  await f.store.confirmBackofficeOrderRefund(f.upgrade.id, "qa");
  await f.store.editProductData(data => {
    delete data.subscriptions.find(row => row.id === f.source.id)!.supersededBy;
    data.subscriptions.push({ ...f.target, id: "ambiguous", state: "expired" });
  });
  t.mock.timers.reset();
  await f.deliver("evt_ambiguous", "invoice.paid", f.renewal, f.current, 500);
  const data = await f.store.readProductData();
  assert.equal(data.orders.length, 2);
  assert.ok(!data.stripeEvents.some(row => row.id === "evt_ambiguous"));
  assert.equal((await f.access()).allowed, false);
});
