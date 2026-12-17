import type { VerifiedStripeEvent } from "@/contracts/payment";
import type { ProductSubscription } from "@/contracts/product";

/** Adapted from a verified provider event. Never populate this from a browser request. */
export type TrialInvoice = Pick<VerifiedStripeEvent,
  "subscriptionId" | "customerId" | "paymentUserId" | "invoiceId" | "livemode" | "paymentFact" |
  "billingReason" | "subscriptionStatus" | "status" | "amountMinor" | "currency" | "paidAt" |
  "periodStart" | "periodEnd" | "invoicePeriodVerified"> & {
    paymentIntentId?: string | null;
  };

type TrialDecision =
  | { kind: "ignore"; reason: "initial_trial" | "ineligible" | "not_paid_cycle" | "ownership" | "conflicting_payment" | "stale" }
  | { kind: "retry"; reason: "missing_payment" | "unconfirmed_owner" | "unconfirmed_period" | "not_active_yet" }
  | { kind: "convert"; periodStart: string; periodEnd: string };

/** Only meaningful after identifying the local trial (including a past conversion). */
export function isInitialTrialInvoice(invoice: TrialInvoice) {
  return invoice.billingReason === "subscription_create" && invoice.amountMinor === 0;
}

/**
 * A trial's initial invoice can be delivered long after conversion or cancellation.
 * A late first charge may recover a naturally expired trial, but only for the time
 * remaining on that invoice. A retry must leave the event unconsumed.
 */
export function decideTrialConversion(trial: ProductSubscription, invoice: TrialInvoice, currency: string, nowMs: number): TrialDecision {
  if (isInitialTrialInvoice(invoice)) return { kind: "ignore", reason: "initial_trial" };
  if (trial.source !== "trial" || trial.supersededBy || trial.cancelAtPeriodEnd
    || !["active", "grace", "expired"].includes(trial.state)
    || ["canceled", "incomplete_expired", "paused", "unpaid"].includes(invoice.subscriptionStatus || "")) {
    return { kind: "ignore", reason: "ineligible" };
  }
  const { amountMinor, billingReason, status, subscriptionId, customerId, paymentUserId, paymentFact, paymentIntentId } = invoice;
  if (!billingReason || !status || amountMinor == null) return { kind: "retry", reason: "missing_payment" };
  if (billingReason !== "subscription_cycle" || status !== "paid" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    return { kind: "ignore", reason: "not_paid_cycle" };
  }
  if (!trial.userId || !subscriptionId || !trial.stripeSubscriptionId || !customerId || !trial.stripeCustomerId) {
    return { kind: "retry", reason: "unconfirmed_owner" };
  }
  if (subscriptionId !== trial.stripeSubscriptionId || customerId !== trial.stripeCustomerId
    || (paymentUserId !== undefined && paymentUserId !== trial.userId)) {
    return { kind: "ignore", reason: "ownership" };
  }

  const paidMs = Date.parse(invoice.paidAt || "");
  if (!invoice.invoiceId || !paymentIntentId || !invoice.currency || !currency || typeof invoice.livemode !== "boolean"
    || !Number.isFinite(paidMs) || !Number.isFinite(nowMs) || paidMs > nowMs) {
    return { kind: "retry", reason: "missing_payment" };
  }
  // The caller enforces the configured mode. A receipt is optional for legacy access;
  // contradictions must never authorize a charge or silently select a different mode.
  if (invoice.currency !== currency || !/^pi_[a-zA-Z0-9_]+$/.test(paymentIntentId)
    || paymentFact && (paymentFact.live !== invoice.livemode || paymentFact.paymentIntentId !== paymentIntentId
      || paymentFact.amountMinor !== amountMinor || paymentFact.currency !== currency || Date.parse(paymentFact.paidAt) !== paidMs)) {
    return { kind: "ignore", reason: "conflicting_payment" };
  }

  const { periodStart, periodEnd } = invoice;
  const start = Date.parse(periodStart || ""), end = Date.parse(periodEnd || "");
  const trialStart = Date.parse(trial.validFrom), trialEnd = Date.parse(trial.validTo);
  if (!periodStart || !periodEnd || invoice.invoicePeriodVerified === false
    || ![start, end, trialStart, trialEnd].every(Number.isFinite) || end <= start || trialEnd <= trialStart) {
    return { kind: "retry", reason: "unconfirmed_period" };
  }
  if (end <= nowMs || end <= trialEnd || start < trialStart || paidMs < trialStart || paidMs >= end) {
    return { kind: "ignore", reason: "stale" };
  }
  if (start > nowMs || invoice.subscriptionStatus !== "active") return { kind: "retry", reason: "not_active_yet" };
  return { kind: "convert", periodStart, periodEnd };
}
