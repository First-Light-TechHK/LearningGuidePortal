import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { checkoutFixture, day, iso } from "../payment/webhook-fixture";

async function prepaid(t: TestContext) {
  const f = await checkoutFixture(t);
  const today = f.current - day;
  t.mock.timers.enable({ apis: ["Date"], now: today * 1000 });
  await f.seed();
  await f.deliver("evt_first_sale", "checkout.session.completed", f.session, f.start);
  const user = f.order.userId;
  assert.equal((await f.access()).allowed, true);
  f.renewal.status_transitions.paid_at = today;
  return { ...f, user, pay: () => f.deliver("evt_prepaid", "invoice.paid", f.renewal, today),
    advance: (seconds: number) => t.mock.timers.setTime(seconds * 1000) };
}

test("a prepaid cycle after a manual refund starts at its own boundary without a second webhook", async t => {
  const f = await prepaid(t);
  await f.store.confirmBackofficeOrderRefund(f.order.id, "qa");
  await f.pay();
  await f.pay();
  f.advance(f.current - 1);
  assert.equal((await f.access()).allowed, false);
  const before = await f.store.getSubscriptionOverview(f.user);
  assert.equal(before.orders.filter(o => o.status === "paid").length, 1);
  assert.equal(before.subscriptions[0].state, "expired");
  f.advance(f.current);
  assert.equal((await f.access()).validTo, iso(f.end));
  assert.equal((await f.store.getSubscriptionOverview(f.user)).subscriptions[0].state, "active");
  const live = await f.store.getLearningOverview(f.user);
  assert.deepEqual(live.entitlements.filter(g => g.state === "active").map(g => g.sourceOrderId),
    [before.orders.find(o => o.status === "paid")!.id]);
  await f.pay();
  f.advance(f.end);
  assert.equal((await f.access()).allowed, false);
});

test("prepayment does not reassign today's grant, and refunding it cannot revoke today", async t => {
  const f = await prepaid(t);
  await f.pay();
  const data = await f.store.readProductData();
  const next = data.orders.find(row => row.stripeInvoiceId === f.renewal.id)!;
  assert.equal(data.entitlements[0].sourceOrderId, f.order.id);
  assert.equal((await f.access()).validTo, iso(f.current));
  await f.store.confirmBackofficeOrderRefund(next.id, "qa");
  assert.equal((await f.access()).allowed, true);
  f.advance(f.current);
  assert.equal((await f.access()).allowed, false);
});

test("canceling the contract invalidates a pending service period even after replay", async t => {
  const f = await prepaid(t);
  await f.pay();
  await f.store.applyVerifiedStripeEvent({ id: "evt_stop", type: "customer.subscription.deleted", action: "subscription",
    status: "canceled", subscriptionId: f.subscription.id });
  f.advance(f.current);
  await f.pay();
  assert.equal((await f.access()).allowed, false);
});
