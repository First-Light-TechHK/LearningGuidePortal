import type { VerifiedStripeEvent } from "@/contracts/payment";
import type { ProductData, ProductOrder, ProductSubscription } from "@/contracts/product";

// A plan change or legacy conversion may have left retired local periods.
// Resolve the current contract by provider identity, never by list order.
export function subscriptionForInvoice(data: Pick<ProductData, "subscriptions" | "orders">, subscriptionId: string, customerId?: string) {
  if (!subscriptionId) throw new Error("Invoice subscription missing.");
  const matches = data.subscriptions.filter(row => row.stripeSubscriptionId === subscriptionId);
  if (!matches.length) return;
  const owners = new Set(matches.map(row => row.userId));
  const customers = new Set(matches.map(row => row.stripeCustomerId).filter(Boolean));
  if (owners.size !== 1 || customers.size > 1 || (customerId && customers.size && !customers.has(customerId))) {
    throw new Error("Invoice ownership mismatch.");
  }
  const current = matches.filter(row => !row.supersededBy);
  const active = current.filter(row => row.state !== "expired");
  if (active.length > 1) throw new Error("Invoice subscription is ambiguous.");
  if (active.length === 1) return active[0];
  const retired = current.length ? current : matches;
  const purchases = retired.filter(row => row.source === "purchase");
  if (purchases.length === 1) return purchases[0];
  // Before supersededBy was persisted, an in-place Category to Everything
  // upgrade left two expired purchases on the same contract. Infer only from
  // a unique settled upgrade linking that exact source and target plan.
  if (current.length === 2 && purchases.length === 2) {
    const upgrades = data.orders.filter(order => order.paymentMode === "stripe" && order.kind === "upgrade"
      && order.stripeSubscriptionId === subscriptionId && (order.status === "paid" || order.status === "refunded"));
    if (upgrades.length === 1) {
      const [order] = upgrades;
      const source = purchases.find(row => row.id === order.sourceSubscriptionId);
      const target = purchases.find(row => row.planId === order.planId);
      if (source && target && source.id !== target.id && source.planId !== target.planId
        && source.userId === order.userId && source.scope === "category" && target.scope === "everything"
        && source.stripeCustomerId && source.stripeCustomerId === target.stripeCustomerId
        && !order.upgradeCredit && (!order.upgradeProration || order.upgradeProration.subscriptionId === subscriptionId
          && order.upgradeProration.customerId === source.stripeCustomerId)) return target;
    }
  }
  if (retired.length !== 1) throw new Error("Invoice period is ambiguous.");
  return retired[0];
}

export function validPeriod(start: string | null | undefined, end: string | null | undefined) {
  return !!start && !!end && Date.parse(start) < Date.parse(end);
}

// Legacy revocations apply to the contract. Only an explicit manual confirmation
// with a known [start, end) can be restricted to a single service period.
export function refundedPeriod(orders: readonly ProductOrder[], subscriptionId: string | undefined, start: string, end: string) {
  return !!subscriptionId && orders.some(order => order.stripeSubscriptionId === subscriptionId && order.status === "refunded"
    && (!order.refundConfirmedAt || !validPeriod(order.servicePeriodStart, order.servicePeriodEnd)
      || (Date.parse(start) < Date.parse(order.servicePeriodEnd!) && Date.parse(end) > Date.parse(order.servicePeriodStart!))));
}

export function invoiceAccess(orders: readonly ProductOrder[], subscription: ProductSubscription,
  event: VerifiedStripeEvent, start: string, end: string) {
  if (subscription.supersededBy || subscription.state === "trial_canceled") return "retired";
  if (refundedPeriod(orders, subscription.stripeSubscriptionId ?? undefined, start, end)) return "refunded";
  if (!(Date.parse(end) >= Date.parse(subscription.validTo))) return "stale";
  if (event.subscriptionStatus && ["canceled", "unpaid", "incomplete_expired", "paused"].includes(event.subscriptionStatus)) return "not_active";
  if (event.subscriptionStatus && event.subscriptionStatus !== "active") return "retry";
  return "grant";
}

// A failed payment may be recorded without extending access. Anchor grace to
// the service boundary, never to the arrival time of the latest retry.
export function renewalGraceEnd(subscription: ProductSubscription, event: VerifiedStripeEvent,
  orders: readonly ProductOrder[], graceDays: number, nowMs: number) {
  const { periodStart, periodEnd, amountDueMinor } = event;
  if (event.type !== "invoice.payment_failed" || event.status !== "open" || event.billingReason !== "subscription_cycle"
    || !Number.isSafeInteger(amountDueMinor) || !amountDueMinor || amountDueMinor < 0
    || subscription.state !== "active" || subscription.supersededBy || subscription.cancelAtPeriodEnd
    || event.cancelAtPeriodEnd || (event.subscriptionStatus && !["active", "trialing", "past_due"].includes(event.subscriptionStatus))
    || event.invoicePeriodVerified === false || !periodStart || !periodEnd || !validPeriod(periodStart, periodEnd)
    || Date.parse(periodEnd) <= Date.parse(subscription.validTo)
    || refundedPeriod(orders, event.subscriptionId, periodStart, periodEnd)) return;
  const end = Math.min(Date.parse(periodStart) + graceDays * 86400000, Date.parse(periodEnd));
  if (end > nowMs && end > Date.parse(subscription.validTo)) return new Date(end).toISOString();
}
