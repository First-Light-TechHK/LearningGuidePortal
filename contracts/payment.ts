export type StripeBillingPeriod = {
  interval: "day" | "week" | "month" | "year";
  intervalCount: number;
};

// Only an estimate for confirmation. Never use this to grant paid access.
export type StripeSubscriptionPreview = {
  stripePriceId: string;
  periodStart: number;
  periodEnd: number;
  amountDueMinor: number;
  currency: "usd";
};

export type StripePriceSnapshot = {
  stripePriceId: string;
  lookupKey: string;
  amountMinor: number;
  currency: "usd";
  termMonths: 6 | 12;
  // Older snapshots and one-time upgrade charges have no recurring period.
  billingPeriod?: StripeBillingPeriod;
  productName?: string;
  productImage?: string | null;
  stripeProductId?: string;
};

// One-time payment Price, separate from the Everything renewal Price.
export type StripeUpgradePriceSnapshot = StripePriceSnapshot;

// Server-derived, per-user purchase state; never a price or access grant.
export type PlanPurchaseAvailability = { alreadySubscribed: boolean; upgradeUnavailable?: boolean };

export const subscriptionPrices = [
  { id: "everything-pc-6", env: "STRIPE_PRICE_EVERYTHING_SIX_MONTHS", scope: "everything", scopeId: "*", termMonths: 6 },
  { id: "everything-pc-12", env: "STRIPE_PRICE_EVERYTHING_YEAR", scope: "everything", scopeId: "*", termMonths: 12 },
  { id: "european-humanities-pc-6", env: "STRIPE_PRICE_CATE_EUROPEAN_HUMAN_SIX_MONTHS", scope: "category", scopeId: "European Humanities", termMonths: 6 },
  { id: "european-humanities-pc-12", env: "STRIPE_PRICE_CATE_EUROPEAN_HUMAN_YEAR", scope: "category", scopeId: "European Humanities", termMonths: 12 },
  { id: "chinese-humanities-pc-6", env: "STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS", scope: "category", scopeId: "Chinese Humanities", termMonths: 6 },
  { id: "chinese-humanities-pc-12", env: "STRIPE_PRICE_CATE_CHINESE_HUMAN_YEAR", scope: "category", scopeId: "Chinese Humanities", termMonths: 12 },
  { id: "science-pc-6", env: "STRIPE_PRICE_CATE_SCIENCE_SIX_MONTHS", scope: "category", scopeId: "Science", termMonths: 6 },
  { id: "science-pc-12", env: "STRIPE_PRICE_CATE_SCIENCE_YEAR", scope: "category", scopeId: "Science", termMonths: 12 },
] as const;

export type PaymentDiagnosticReason = "upgrade_stripe_mode_required" | "upgrade_subscription_missing" | "upgrade_customer_missing"
  | "upgrade_checkout_missing" | "upgrade_checkout_mismatch" | "upgrade_checkout_unavailable";

export class PaymentError extends Error {
  constructor(public readonly code: "price_unavailable" | "quote_expired" | "payment_unavailable" | "invalid_request" | "already_subscribed" | "upgrade_unavailable" | "upgrade_in_progress" | "payment_pending" | "origin_mismatch" | "consent_required" | "subscription_changed", public readonly status = 400, public readonly diagnosticReason?: PaymentDiagnosticReason, public readonly blockingOrderId?: string, public readonly checkSubscription = false) {
    super(code);
  }
}

export class SubscriptionChanged extends PaymentError {
  constructor(public readonly subscriptionId?: string) {
    super(subscriptionId ? "subscription_changed" : "quote_expired", 409);
  }
}

export type CheckoutPaymentAttempt = {
  eventId: string;
  state: "processing" | "synchronising" | "failed";
  attemptedAt: string;
  paymentIntentId?: string;
  failureReason?: "insufficient_funds" | "card_declined" | "payment_failed";
  canRetry: boolean;
};

export type VerifiedStripeEvent = {
  invoicePrice?: { id: string; billingPeriod: StripeBillingPeriod };
  id: string;
  type: string;
  action: "checkout" | "invoice" | "subscription" | "processing_checkout" | "failed_checkout" | "checkout_attempt" | "upgrade_invoice" | "credit_upgrade" | "refund";
  chargeId?: string;
  refundedAmountMinor?: number;
  paidAt?: string;
  attemptedAt?: string;
  checkoutAttempt?: Omit<CheckoutPaymentAttempt, "eventId">;
  previousCheckoutAttemptId?: string;
  taxAmountMinor?: number;
  orderId?: string;
  sessionId?: string;
  subscriptionId?: string;
  customerId?: string;
  paymentIntentId?: string;
  invoiceId?: string;
  amountMinor?: number;
  amountDueMinor?: number;
  currency?: string;
  periodStart?: string;
  periodEnd?: string;
  status?: string;
  subscriptionStatus?: string;
  cancelAtPeriodEnd?: boolean;
  trial?: boolean;
  billingReason?: string | null;
};
