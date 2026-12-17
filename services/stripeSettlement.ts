import type { ProductData, ProductOrder } from "@/contracts/product";
import type { VerifiedStripeEvent } from "@/contracts/payment";
import type { StripePaymentFact } from "@/contracts/paymentEvidence";
import { attachPaymentEvidence, checkedPayment, paymentOwner } from "./paymentEvidence";

// Some older sessions have no orderId or kind. Resolve once by durable
// identity, then use the local order kind. A quote is a last resort only.
export function legacyCheckoutOrder(orders: readonly ProductOrder[], input: {
  userId: string; planId: string; sessionId: string; quoteId: string; orderId?: string; subscriptionId?: string;
}) {
  const bySession = orders.filter(row => row.stripeCheckoutSessionId === input.sessionId);
  const matches = bySession.length ? bySession : orders.filter(row => input.orderId
    ? row.id === input.orderId : row.userId === input.userId && row.quoteId === input.quoteId);
  if (!matches.length) throw new Error("Checkout order or plan not found.");
  const [order] = matches;
  if (matches.length !== 1 || order.paymentMode !== "stripe" || order.userId !== input.userId
    || order.planId !== input.planId || order.quoteId !== input.quoteId || input.orderId && order.id !== input.orderId
    || order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== input.sessionId
    || order.stripeSubscriptionId && input.subscriptionId && order.stripeSubscriptionId !== input.subscriptionId) {
    throw new Error("Checkout identity mismatch.");
  }
  return order;
}

// Transaction-only primitives. Provider lookups must finish before entering
// the write lock. Recheck against the *current* order set before authorising.
function conflictingPayment(orders: readonly ProductOrder[], id: string, intent?: string, invoice?: string) {
  return orders.some(row => row.id !== id && (
    invoice && row.stripeInvoiceId === invoice
    || intent && (row.stripePaymentIntentId === intent || row.paymentEvidence?.paymentIntentId === intent)));
}

export function assertPaymentAvailable(orders: readonly ProductOrder[], order: ProductOrder,
  event: Pick<VerifiedStripeEvent, "invoiceId" | "paymentIntentId" | "paymentFact">) {
  const intent = event.paymentIntentId ?? event.paymentFact?.paymentIntentId;
  if (intent && event.paymentFact && event.paymentFact.paymentIntentId !== intent
    || conflictingPayment(orders, order.id, intent, event.invoiceId)) {
    throw new Error("Payment identity mismatch.");
  }
  return intent;
}

// Both webhook re-delivery and the historical audit command have to bind
// the invoice, intent and receipt atomically. Never edit old payment dates.
export function bindReceipt(orders: readonly ProductOrder[], order: ProductOrder, invoiceId: string, fact: StripePaymentFact) {
  if (!invoiceId || (order.stripeInvoiceId && order.stripeInvoiceId !== invoiceId)
    || (order.stripePaymentIntentId && order.stripePaymentIntentId !== fact.paymentIntentId)
    || (order.paymentEvidence && (order.paymentEvidence.paymentIntentId !== fact.paymentIntentId || order.paymentEvidence.live !== fact.live))
    || conflictingPayment(orders, order.id, fact.paymentIntentId, invoiceId)
    || (order.paidAt && Date.parse(order.paidAt) !== Date.parse(fact.paidAt))) return false;
  const staged = { ...order, stripeInvoiceId: invoiceId, stripePaymentIntentId: fact.paymentIntentId, paidAt: order.paidAt ?? fact.paidAt };
  attachPaymentEvidence(staged, fact);
  if (!checkedPayment(staged)) return false;
  Object.assign(order, staged);
  return true;
}

// A provider replay may resolve an earlier missing timestamp or temporary
// evidence lookup failure. It must never replay fulfilment or move a payment
// between orders. Never use local creation, webhook or processing time here.
export function completePaymentEvidence(data: ProductData, event: VerifiedStripeEvent) {
  const fact = event.paymentFact;
  if (!fact || !event.subscriptionId || !event.invoiceId) return;
  const order = event.orderId ? data.orders.find(row => row.id === event.orderId)
    : data.orders.find(row => row.stripeInvoiceId === event.invoiceId);
  if (!order || order.paymentMode !== "stripe" || order.kind === "trial_activation"
    || (order.status !== "paid" && order.status !== "refunded")
    || order.stripeSubscriptionId !== event.subscriptionId
    || (order.stripeInvoiceId && order.stripeInvoiceId !== event.invoiceId)
    || (event.sessionId && order.stripeCheckoutSessionId !== event.sessionId)
    || fact.amountMinor !== order.amountMinor || fact.currency !== order.currency
    || (event.livemode !== undefined && event.livemode !== fact.live)
    || (event.paymentIntentId && event.paymentIntentId !== fact.paymentIntentId)
    || (order.paidAt && Date.parse(order.paidAt) !== Date.parse(fact.paidAt))) return;
  if (!order.stripeInvoiceId && !event.sessionId) return;
  if (!event.paymentUserId || order.userId !== event.paymentUserId || !event.customerId
    || paymentOwner(data.subscriptions, order) !== event.customerId) return;
  bindReceipt(data.orders, order, event.invoiceId, fact);
}

// Refund totals are cumulative, not deltas. Out-of-order snapshots cannot
// reduce the confirmed amount or issue a second revocation.
export function recordProviderRefund(data: ProductData, order: ProductOrder | undefined, event: VerifiedStripeEvent) {
  completePaymentEvidence(data, event);
  const { chargeId, paymentIntentId, refundedAmountMinor } = event;
  if (!order || !chargeId || !paymentIntentId || order.stripePaymentIntentId !== paymentIntentId
    || !["paid", "refunded"].includes(order.status)
    || conflictingPayment(data.orders, order.id, paymentIntentId, event.invoiceId)
    || data.orders.some(row => row.id !== order.id && row.stripeRefundChargeId === chargeId)
    || (order.paymentEvidence && order.paymentEvidence.paymentIntentId !== paymentIntentId)
    || (event.customerId && paymentOwner(data.subscriptions, order) !== event.customerId)
    || (event.subscriptionId && order.stripeSubscriptionId !== event.subscriptionId)
    || (event.invoiceId && order.stripeInvoiceId !== event.invoiceId)
    || event.currency !== order.currency || event.amountMinor !== order.amountMinor
    || refundedAmountMinor === undefined || !Number.isSafeInteger(refundedAmountMinor)
    || refundedAmountMinor < 0 || refundedAmountMinor > order.amountMinor
    || (order.stripeRefundChargeId && order.stripeRefundChargeId !== chargeId)) throw new Error("Refund identity mismatch.");
  order.stripeRefundChargeId = chargeId;
  order.refundedAmountMinor = Math.max(order.refundedAmountMinor || 0, refundedAmountMinor);
  const revoke = order.status !== "refunded" && order.refundedAmountMinor === order.amountMinor && order.amountMinor > 0;
  return { revoke, orderId: order.id, chargeId };
}
