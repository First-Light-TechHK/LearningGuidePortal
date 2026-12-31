export type SubscriptionRecordSubscription = { id: string; state: "active" | "cancel_at_period_end" | "grace" | "expired" | "trial_canceled"; source: "trial" | "purchase"; validFrom: string; validTo: string; graceEndsAt?: string | null; stripeSubscriptionId?: string | null; stripeCustomerId?: string | null; scope?: "course" | "category" | "everything"; scopeId?: string | null; device?: "pc" | "mobile"; plan?: { id?: string; name: string; scopeId?: string | null; category?: string | null; amountMinor?: number; currency?: string; termMonths?: number; scope?: "course" | "category" | "everything" } | null };
export type SubscriptionRecordOrder = { presentation?: { name: string; image: string | null; termMonths: number | null }; id: string; quoteId?: string; upgradeProration?: { subscriptionId: string }; sourceSubscriptionId?: string | null; stripeSubscriptionId?: string | null; status: "paid" | "pending" | "failed" | "canceled" | "refunded"; amountMinor: number; currency: string; paymentMode: "demo" | "stripe"; kind?: "purchase" | "trial_activation" | "upgrade"; createdAt: string; paidAt?: string | null; receiptAvailable?: boolean; servicePeriodStart?: string | null; servicePeriodEnd?: string | null; stripeInvoiceId?: string | null; stripePaymentIntentId?: string | null; stripeCheckoutSessionId?: string | null; plan?: { id?: string; name: string } | null };

export type SubscriptionListRecord = { id:string; subscription:SubscriptionRecordSubscription|null; orders:SubscriptionRecordOrder[]; past:boolean; displayState:SubscriptionRecordSubscription["state"]|"unavailable"; upgradedAt:string|null; includedInEverything:boolean; daysLeft:number|null };

export const LOCAL_RENEWAL_SUBSCRIPTION_PREFIX = "local_renewal_simulation_";

export function isLocalRenewalSubscription(id: string | null | undefined) {
  return Boolean(id?.startsWith(LOCAL_RENEWAL_SUBSCRIPTION_PREFIX));
}

export function canViewSubscriptionReceipt(order: { status: string; kind?: string; paymentMode: string; stripeInvoiceId?: string | null; stripePaymentIntentId?: string | null; stripeCheckoutSessionId?: string | null }) {
  return order.status === "paid" && order.kind !== "trial_activation" && (order.paymentMode === "demo" || order.paymentMode === "stripe" && Boolean(order.stripeInvoiceId || order.stripePaymentIntentId || order.stripeCheckoutSessionId));
}

/** Only display fields may cross the Server Component boundary. In particular,
 * Checkout request snapshots, provider evidence and retry keys stay private. */
export function subscriptionHistoryOrder(order: SubscriptionRecordOrder): SubscriptionRecordOrder {
  const { id, status, kind, amountMinor, currency, paymentMode, createdAt, paidAt,
    servicePeriodStart, servicePeriodEnd, sourceSubscriptionId, stripeSubscriptionId,
    plan, presentation, upgradeProration } = order;
  return {
    id, status, kind, amountMinor, currency, paymentMode, createdAt, paidAt,
    servicePeriodStart, servicePeriodEnd, sourceSubscriptionId, stripeSubscriptionId,
    receiptAvailable: canViewSubscriptionReceipt(order),
    plan: plan ? { id: plan.id, name: plan.name } : null,
    presentation: presentation && { name: presentation.name, image: presentation.image, termMonths: presentation.termMonths },
    upgradeProration: upgradeProration && { subscriptionId: upgradeProration.subscriptionId },
  };
}
