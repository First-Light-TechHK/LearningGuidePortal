import type { ProductData, ProductEntitlement, ProductOrder, ProductSubscription } from "@/contracts/product";
import { sameScope } from "@/modules/subscription-management/legacyEntitlements";
import { refundedPeriod } from "./subscriptionSettlement";

type PeriodView = Pick<ProductData, "subscriptions" | "orders"> & Partial<Pick<ProductData, "entitlements">>;

// Recording a payment and starting its coverage are separate decisions. Keep
// the current order as the grant owner until the provider's start instant.
export function scheduleRenewal(subscription: ProductSubscription, order: ProductOrder, grantId: string) {
  const { servicePeriodStart: start, servicePeriodEnd: end, stripeInvoiceId: invoiceId } = order;
  if (!invoiceId || !start || !end || !subscription.stripeSubscriptionId) throw new Error("Missing renewal identity.");
  const terms = subscription.prepaidPeriods ??= [];
  if (!terms.some(t => t.invoiceId === invoiceId)) terms.push({ orderId: order.id, invoiceId, start, end, grantId });
}

export function activatePurchase(data: Pick<PeriodView, "entitlements">, subscription: ProductSubscription,
  start: string, end: string, orderId: string, grantId: string) {
  subscription.validFrom = start;
  subscription.validTo = end;
  subscription.state = subscription.cancelAtPeriodEnd ? "cancel_at_period_end" : "active";
  subscription.graceEndsAt = null;
  if (!data.entitlements) return;
  const existing = data.entitlements.find(grant => grant.subscriptionId === subscription.id
    && grant.userId === subscription.userId && grant.source === "purchase" && sameScope(grant, subscription));
  const grant: ProductEntitlement = existing ?? {
    id: grantId, subscriptionId: subscription.id, userId: subscription.userId,
    source: "purchase", state: "active", validTo: end, courseId: subscription.courseId,
    scope: subscription.scope, scopeId: subscription.scopeId, device: subscription.device,
  };
  grant.state = "active";
  grant.validTo = end;
  grant.sourceOrderId = orderId;
  if (!existing) data.entitlements.push(grant);
}

// Derive the effective window on a fresh snapshot, also under the write lock.
// A read never persists anything. No timer or further Stripe delivery is needed.
export function projectPrepaidPeriods(view: PeriodView, now = Date.now()) {
  for (const sub of view.subscriptions) {
    const terms = sub.prepaidPeriods;
    if (!Array.isArray(terms) || !terms.length) continue;
    delete sub.prepaidPeriods;
    if (sub.source !== "purchase" || sub.supersededBy || !sub.stripeSubscriptionId || sub.state === "trial_canceled") continue;
    for (const term of terms.filter(t => t && Date.parse(t.start) < Date.parse(t.end))
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))) {
      const { start, end, orderId, invoiceId, grantId } = term;
      if (!grantId || !orderId || !invoiceId || Date.parse(end) <= now || Date.parse(end) <= Date.parse(sub.validTo)) continue;
      const matches = view.orders.filter(order => order.id === orderId || order.stripeInvoiceId === invoiceId);
      const order = matches[0];
      if (matches.length !== 1 || order.id !== orderId || order.stripeInvoiceId !== invoiceId
        || order.status !== "paid" || order.paymentMode !== "stripe" || order.kind !== "purchase"
        || order.userId !== sub.userId || order.planId !== sub.planId || order.stripeSubscriptionId !== sub.stripeSubscriptionId
        || order.servicePeriodStart !== start || order.servicePeriodEnd !== end
        || refundedPeriod(view.orders, sub.stripeSubscriptionId, start, end)) continue;
      if (Date.parse(start) > now) {
        (sub.prepaidPeriods ??= []).push(term);
      } else {
        activatePurchase(view, sub, start, end, orderId, grantId);
      }
    }
  }
}
