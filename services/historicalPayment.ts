import { createHash } from "node:crypto";
import { BackofficeOrderProblem, type BackofficeOrderDetail } from "@/contracts/backoffice-orders";
import type { ProductOrder } from "@/contracts/product";
import { isProductionEnvironment, paymentMode } from "./runtimeConfig";
import { getStripe } from "./stripeClient";
import { inspectRefundPayment } from "./stripeOrderRefund";
import { stripeEnvironmentEvidence } from "./stripeSandboxEnvironment";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { assertPurchasedPeriod, matchesTerm, readStripeBillingPeriod } from "./stripePrices";

export type HistoricalAction = "accept_historical" | "verify_refund";

function verify(ok: unknown): asserts ok {
  if (!ok) throw new BackofficeOrderProblem("sync_conflict");
}

// Used for optimistic concurrency only. Neither an action flag nor a revision is payment proof.
export function historicalPaymentOptions(order: ProductOrder): Partial<BackofficeOrderDetail> {
  const facts = order.reconciliation;
  const accepted = order.historicalResolution?.action === "accept_historical";
  if (order.paymentMode !== "stripe" || (order.kind || "purchase") !== "purchase" ||
    order.refundOperation || order.refundConfirmedAt || !order.stripeCheckoutSessionId || !order.price ||
    !facts?.paymentConfirmed || !facts.actualAmountMinor || !facts.actualCurrency || facts.actualCurrency === order.currency ||
    !((accepted && order.status === "paid") || (order.status === "pending" && facts.state === "review"
      && facts.errorCode === "payment_mismatch"))) return {};
  return {
    reviewRevision: createHash("sha256").update(JSON.stringify(order)).digest("hex"),
    ...(accepted && { historicalPaymentAcceptedAt: order.historicalResolution!.resolvedAt }),
    canAcceptHistoricalPayment: !accepted && !order.checkoutCreation && !order.checkoutStage &&
      !facts.renewalRisk && !facts.relatedOrderIds?.length && !order.closureIntent,
    canVerifyMismatchedRefund: true,
  };
}

// Read-only Stripe verification. Do not initiate a refund, cancel a subscription or replace the USD quote.
export async function inspectHistoricalPayment(order: ProductOrder, action: HistoricalAction) {
  const facts = order.reconciliation, price = order.price, sessionId = order.stripeCheckoutSessionId;
  const presented = facts?.actualAmountMinor, presentedCurrency = facts?.actualCurrency;
  verify(facts && price && sessionId && presented && Number.isSafeInteger(presented) && presented > 0 && presentedCurrency &&
    /^[a-z]{3}$/.test(presentedCurrency) && presentedCurrency !== "usd" && order.currency === "usd" &&
    price.amountMinor === order.amountMinor && price.currency === "usd" && paymentMode() === "stripe");
  const stripe = getStripe(), live = isProductionEnvironment(), evidence = stripeEnvironmentEvidence();
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] });
  // Adaptive Pricing may leave the Invoice and Charge denominated in USD.
  // Verify a full refund in the original ledger currency only. This path never
  // accepts a converted amount as a historical fixed-price purchase.
  const usdLedger = session.currency === "usd";
  if (usdLedger) verify(action === "verify_refund" && session.presentment_details?.presentment_currency === presentedCurrency
    && session.presentment_details.presentment_amount === presented);
  const currency = usdLedger ? order.currency : presentedCurrency;
  const actual = usdLedger ? order.amountMinor : presented;
  const subId = stripeIdentity(session.subscription), customer = stripeIdentity(session.customer), invoiceId = stripeIdentity(session.invoice);
  const meta = session.metadata, line = session.line_items?.data[0];
  verify(session.id === sessionId && session.livemode === live && session.status === "complete" &&
    session.payment_status === "paid" && session.mode === "subscription" && session.currency === currency &&
    session.amount_total === actual && session.client_reference_id === order.id && meta?.app === "learning_guide" &&
    meta.userId === order.userId && meta.orderId === order.id && meta.quoteId === order.quoteId && meta.planId === order.planId &&
    meta.kind === "purchase" && (!meta.priceId || meta.priceId === price.stripePriceId) &&
    line && !session.line_items!.has_more && session.line_items!.data.length === 1 &&
    line.price?.id === price.stripePriceId && line.quantity === 1 && line.currency === currency && line.amount_total === actual &&
    (!session.presentment_details || session.presentment_details.presentment_currency === presentedCurrency &&
      session.presentment_details.presentment_amount === presented));
  verify(customer && invoiceId && subId && (!order.stripeInvoiceId || order.stripeInvoiceId === invoiceId) &&
    (!order.stripeSubscriptionId || order.stripeSubscriptionId === subId) && (!facts.actualInvoiceId || facts.actualInvoiceId === invoiceId) &&
    (!facts.actualSubscriptionId || facts.actualSubscriptionId === subId) && (!facts.actualCustomerId || facts.actualCustomerId === customer));

  const invoice = await stripe.invoices.retrieve(invoiceId);
  const sub = await stripe.subscriptions.retrieve(subId);
  const item = sub.items.data[0], invoiceLine = invoice.lines.data[0];
  evidence.inspect(session);
  evidence.inspect(invoice);
  verify(evidence.inspect(sub) === evidence.receiver && (!order.stripeEnvironment || order.stripeEnvironment === evidence.receiver));
  verify(invoice.id === invoiceId && invoice.livemode === live && invoice.status === "paid" &&
    invoice.billing_reason === "subscription_create" && invoice.collection_method === "charge_automatically" &&
    invoice.currency === currency && invoice.amount_paid === actual && invoice.amount_due === actual && invoice.total === actual &&
    invoiceSubscription(invoice) === subId && stripeIdentity(invoice.customer) === customer && invoice.status_transitions.paid_at &&
    invoiceLine && invoice.lines.data.length === 1 && !invoice.lines.has_more && invoiceLine.pricing?.price_details?.price === price.stripePriceId &&
    invoiceLine.period.start > 0 && invoiceLine.period.end > invoiceLine.period.start);
  verify(sub.id === subId && sub.livemode === live && stripeIdentity(sub.customer) === customer && sub.currency === currency &&
    sub.metadata.app === "learning_guide" && sub.metadata.orderId === order.id && sub.metadata.userId === order.userId &&
    sub.metadata.planId === order.planId && sub.metadata.quoteId === order.quoteId && !sub.schedule && !sub.pending_update &&
    !sub.pause_collection && (!sub.metadata.priceId || sub.metadata.priceId === price.stripePriceId) &&
    sub.items.data.length === 1 && !sub.items.has_more && item?.price.id === price.stripePriceId &&
    stripeIdentity(sub.latest_invoice) === invoiceId && (sub.status === "canceled" ||
      sub.status === "active" && sub.cancel_at_period_end && (!sub.cancel_at || sub.cancel_at === invoiceLine.period.end)));
  const start = new Date(invoiceLine.period.start * 1000).toISOString(), end = new Date(invoiceLine.period.end * 1000).toISOString();
  const paidAt = new Date(invoice.status_transitions.paid_at * 1000).toISOString();
  verify((!order.servicePeriodStart || order.servicePeriodStart === start) && (!order.servicePeriodEnd || order.servicePeriodEnd === end));
  if (action === "accept_historical") {
    // Only an original, pre-USD price option with matching invoice and charge can be accepted.
    const configured = await stripe.prices.retrieve(price.stripePriceId, { expand: ["currency_options"] });
    verify(!meta.checkoutCurrency && !order.checkoutCreation && !order.checkoutStage && configured.livemode === live &&
      configured.id === price.stripePriceId && configured.currency === order.currency && configured.unit_amount === order.amountMinor &&
      configured.type === "recurring" && configured.billing_scheme === "per_unit" && !configured.transform_quantity &&
      configured.currency_options?.[currency]?.unit_amount === actual && invoiceLine.amount === actual &&
      item.current_period_start === invoiceLine.period.start && item.current_period_end === invoiceLine.period.end &&
      (sub.status === "active" || invoiceLine.period.end * 1000 <= Date.now()));
    if (price.billingPeriod) assertPurchasedPeriod(configured, price);
    else verify(matchesTerm(readStripeBillingPeriod(configured), price.termMonths));
  }
  const payment = await inspectRefundPayment({ ...order, currency, amountMinor: actual,
    stripeInvoiceId: invoiceId, stripeSubscriptionId: subId, servicePeriodStart: start, servicePeriodEnd: end }, customer);
  verify(payment.result === (action === "verify_refund" ? "full" : "none") &&
    (!facts.actualPaymentIntentId || facts.actualPaymentIntentId === payment.intentId) &&
    (!session.payment_intent || stripeIdentity(session.payment_intent) === payment.intentId) &&
    (!order.historicalResolution || order.historicalResolution.chargeId === payment.chargeId));
  return { ...payment, subId, customer, invoiceId, start, end, paidAt };
}
