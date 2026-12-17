import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";

type Store = typeof import("../../services/productStore");

// Stand in for the provider price lookup only. Exercise the real purchase
// factory, including its eligibility checks. Never turn a trial into a sale.
export async function pendingStripePurchase(store: Store, userId: string, planId: string) {
  const id = randomUUID();
  await store.editProductData(data => {
    const plan = data.plans.find(item => item.id === planId);
    assert.ok(plan && plan.amountMinor > 0);
    const { currency, amountMinor, termMonths } = plan;
    data.quotes.push({
      id, userId, planId, kind: "purchase", amountMinor, currency, planSnapshot: { ...plan },
      price: { stripePriceId: "price_fixture", lookupKey: planId, currency, amountMinor, termMonths },
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
  });
  return store.createPendingStripeOrder(userId, id);
}

export function purchaseTimeline(now = Date.now()) {
  const day = (offset: number) => new Date(now + offset * 86400_000).toISOString();
  return { start: day(-179), end: day(1), renewalEnd: day(31), followingEnd: day(61) };
}
