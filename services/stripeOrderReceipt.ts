import type Stripe from "stripe";
import type { ProductOrder } from "@/contracts/product";
import type { StripePaymentFact } from "@/contracts/paymentEvidence";
import type { StripeUpgradeProration } from "@/contracts/stripe-upgrade";
import { readStripeInvoiceFact } from "./stripeInvoicePayment";
import { assertStripeMode } from "./stripeMode";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";

export function validateInvoice(invoice: Stripe.Invoice, snapshot: StripeUpgradeProration) {
  assertStripeMode(invoice);
  if (invoiceSubscription(invoice) !== snapshot.subscriptionId || stripeIdentity(invoice.customer) !== snapshot.customerId || invoice.billing_reason !== "subscription_update"
    || invoice.currency !== "usd" || invoice.amount_due !== snapshot.amountDueMinor || invoice.total !== snapshot.invoiceTotalMinor || invoice.lines.has_more
    || !invoice.lines.data.some(line => line.parent?.subscription_item_details?.proration)
    || invoice.lines.data.reduce((sum, line) => sum + Math.max(0, line.amount), 0) !== snapshot.debitMinor
    || invoice.lines.data.reduce((sum, line) => sum + Math.max(0, -line.amount), 0) !== snapshot.creditMinor
    || invoice.lines.data.some(line => !line.parent?.subscription_item_details?.proration || line.parent.subscription_item_details.subscription_item !== snapshot.itemId
      || line.period.start !== snapshot.prorationDate || line.period.end !== snapshot.periodEnd)) throw new Error("Upgrade invoice mismatch.");
}

export type ReceiptFailure = "missing_link" | "ownership_conflict" | "unverified" | "time_conflict" | "provider_error";
const requestOptions = { timeout: 4500, maxNetworkRetries: 0 };

/** Shared provider check for an already settled order. The caller resolves
 * its local owner and rechecks the binding inside the eventual transaction.
 * A refund may supply the invoice already retrieved from the charge's PI. */
export async function readStripeOrderReceipt(stripe: Stripe, order: ProductOrder, customerId: string, live: boolean,
  retrieved?: Stripe.Invoice): Promise<{ invoiceId: string; fact: StripePaymentFact } | ReceiptFailure> {
  if (order.paymentMode !== "stripe" || !["paid", "refunded"].includes(order.status)
    || order.kind === "trial_activation" || order.amountMinor <= 0 || order.currency !== "usd") return "unverified";
  if (order.stripeLivemode !== undefined && order.stripeLivemode !== live) return "ownership_conflict";
  const subscriptionId = order.stripeSubscriptionId;
  if (!customerId || !subscriptionId || (!order.stripeInvoiceId && !order.stripeCheckoutSessionId)) return "missing_link";
  let invoiceId = order.stripeInvoiceId;
  let paymentIntentId = order.stripePaymentIntentId ?? order.paymentEvidence?.paymentIntentId;
  if (order.paymentEvidence && (order.paymentEvidence.paymentIntentId !== paymentIntentId || order.paymentEvidence.live !== live))
    return "ownership_conflict";
  try {
    const sub = await stripe.subscriptions.retrieve(subscriptionId, {}, requestOptions);
    if (sub.id !== subscriptionId || sub.livemode !== live || stripeIdentity(sub.customer) !== customerId ||
      sub.metadata?.app !== "learning_guide" || sub.metadata.userId !== order.userId) return "ownership_conflict";
    if (order.stripeCheckoutSessionId) {
      const session = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId, {}, requestOptions);
      const checkoutIntent = stripeIdentity(session.payment_intent);
      if (checkoutIntent && paymentIntentId && checkoutIntent !== paymentIntentId) return "ownership_conflict";
      paymentIntentId = checkoutIntent ?? paymentIntentId;
      if (sub.metadata.orderId !== order.id || session.mode !== "subscription" ||
          session.id !== order.stripeCheckoutSessionId || session.status !== "complete" || session.payment_status !== "paid" ||
          session.livemode !== live || session.metadata?.app !== "learning_guide" || session.metadata.userId !== order.userId ||
          session.metadata.orderId !== order.id || session.metadata.quoteId !== order.quoteId ||
          session.amount_total !== order.amountMinor || session.currency !== order.currency ||
          stripeIdentity(session.customer) !== customerId || stripeIdentity(session.subscription) !== subscriptionId ||
          (invoiceId && stripeIdentity(session.invoice) !== invoiceId)) return "ownership_conflict";
      invoiceId = stripeIdentity(session.invoice);
    } else if (!invoiceId || (!order.upgradeProration && order.quoteId !== "invoice_" + invoiceId)) {
      return "missing_link";
    }
    if (!invoiceId) return "missing_link";
    if (retrieved && retrieved.id !== invoiceId) return "ownership_conflict";
    const invoice = retrieved ?? await stripe.invoices.retrieve(invoiceId, {}, requestOptions);
    if (order.upgradeProration) {
      if (order.kind !== "upgrade") return "ownership_conflict";
      try { validateInvoice(invoice, order.upgradeProration); }
      catch { return "ownership_conflict"; }
    } else if (!order.stripeCheckoutSessionId && invoice.billing_reason !== "subscription_cycle") return "ownership_conflict";
    const fact = await readStripeInvoiceFact(stripe, invoice, { invoiceId, subscriptionId, customerId, live,
      amountMinor: order.amountMinor, currency: order.currency, paymentIntentId,
      orderId: order.id, userId: order.userId });
    if (!fact) return "unverified";
    if (order.paidAt && Date.parse(order.paidAt) !== Date.parse(fact.paidAt)) return "time_conflict";
    return { invoiceId, fact };
  } catch {
    return "provider_error";
  }
}
