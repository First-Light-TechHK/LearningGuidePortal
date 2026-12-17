import type Stripe from "stripe";
import { paymentOwner } from "./paymentEvidence";
import { applyVerifiedStripeEvent, readProductData } from "./productStore";
import { getStripe } from "./stripeClient";
import { readStripeOrderReceipt } from "./stripeOrderReceipt";
import { assertStripeEventMode, assertStripeMode } from "./stripeMode";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";

const lookup = { timeout: 1800, maxNetworkRetries: 0 };
const notReady = () => new Error("Refund order not available yet.");

/** A refund can precede the Checkout replay that fills in its payment intent.
 * Resolve both directions independently: one paid invoice for the intent AND
 * one successful payment for the invoice. Never match by customer or amount. */
async function refundTarget(stripe: Stripe, charge: Stripe.Charge, paymentIntentId: string) {
  const data = await readProductData();
  const orders = data.orders.filter(order => order.paymentMode === "stripe");
  const direct = orders.filter(order => order.stripePaymentIntentId === paymentIntentId);
  const customer = stripeIdentity(charge.customer);
  if (direct.length > 1) throw new Error("Refund order mismatch.");
  if (direct.length === 1) {
    const order = direct[0];
    if (order.status !== "paid" && order.status !== "refunded") throw notReady();
    if (customer && order.stripeSubscriptionId && customer !== paymentOwner(data.subscriptions, order)
      || order.paymentEvidence && order.paymentEvidence.paymentIntentId !== paymentIntentId) throw new Error("Refund owner mismatch.");
    return { orderId: order.id, customerId: order.stripeSubscriptionId ? customer : undefined };
  }

  if (!orders.some(order => (order.stripeInvoiceId || order.stripeCheckoutSessionId) && !order.stripePaymentIntentId
    && (order.status === "paid" || order.status === "refunded"))) throw notReady();
  const page = await stripe.invoicePayments.list({ status: "paid", limit: 2,
    payment: { type: "payment_intent", payment_intent: paymentIntentId } }, lookup);
  if (page.has_more !== false || page.data.length !== 1) throw notReady();
  const row = page.data[0], invoiceId = stripeIdentity(row.invoice);
  assertStripeMode(row);
  if (!invoiceId || row.status !== "paid" || row.payment.type !== "payment_intent"
    || stripeIdentity(row.payment.payment_intent) !== paymentIntentId
    || row.amount_paid !== charge.amount || row.currency !== charge.currency) throw new Error("Refund payment mismatch.");

  const invoice = await stripe.invoices.retrieve(invoiceId, {}, lookup);
  assertStripeMode(invoice);
  if (invoice.id !== invoiceId) throw new Error("Refund invoice mismatch.");
  const matches = orders.filter(order => order.stripeInvoiceId === invoiceId);
  if (!matches.length && invoice.billing_reason === "subscription_create") {
    // Legacy records may only store the original Checkout. It must in turn
    // name exactly this invoice when readStripeOrderReceipt verifies it.
    const contract = invoiceSubscription(invoice);
    matches.push(...orders.filter(order => !order.stripeInvoiceId && order.stripeCheckoutSessionId
      && contract && order.stripeSubscriptionId === contract));
  }
  if (matches.length !== 1) throw notReady();
  const order = matches[0], subscriptionId = order.stripeSubscriptionId;
  if (!subscriptionId || order.status !== "paid" && order.status !== "refunded") throw notReady();
  const customerId = paymentOwner(data.subscriptions, order);
  if (!customerId || customer && customer !== customerId || order.stripePaymentIntentId
    || order.paymentEvidence && order.paymentEvidence.paymentIntentId !== paymentIntentId
    || order.amountMinor !== charge.amount || order.currency !== charge.currency) throw new Error("Refund order mismatch.");
  const receipt = await readStripeOrderReceipt(stripe, order, customerId, charge.livemode, invoice);
  if (typeof receipt === "string") throw notReady();
  if (receipt.fact.paymentIntentId !== paymentIntentId) throw new Error("Refund payment mismatch.");
  return { orderId: order.id, sessionId: order.stripeCheckoutSessionId ?? undefined, invoiceId, subscriptionId,
    customerId, paymentUserId: order.userId, paymentFact: receipt.fact };
}

/** Signed events are a trigger; only current successful provider refunds change access. */
export async function reconcileStripeRefund(event: Stripe.Event) {
  assertStripeEventMode(event);
  const stripe = getStripe();
  let chargeId: string | undefined, trigger: Stripe.Refund | undefined;
  if (event.type === "charge.refunded") chargeId = (event.data.object as Stripe.Charge).id;
  else {
    const refundId = (event.data.object as Stripe.Refund).id;
    trigger = await stripe.refunds.retrieve(refundId);
    if (trigger.id !== refundId) throw new Error("Refund reference mismatch.");
    chargeId = stripeIdentity(trigger.charge);
  }
  if (!chargeId) throw new Error("Refund charge unavailable.");
  const charge = await stripe.charges.retrieve(chargeId);
  assertStripeMode(charge);
  if (charge.id !== chargeId || charge.paid === false || charge.status && charge.status !== "succeeded"
    || !Number.isSafeInteger(charge.amount) || charge.amount <= 0) throw new Error("Refund charge mismatch.");
  const paymentIntentId = stripeIdentity(charge.payment_intent);
  if (!paymentIntentId) throw new Error("Refund payment unavailable.");
  const target = await refundTarget(stripe, charge, paymentIntentId);
  const seen = new Set<string>();
  let refundedAmountMinor = 0, cursor: string | undefined;
  for (;;) {
    const page = await stripe.refunds.list({ charge: chargeId, limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
    for (const refund of page.data) {
      if (!refund.id || seen.has(refund.id) || stripeIdentity(refund.charge) !== chargeId
        || refund.payment_intent && stripeIdentity(refund.payment_intent) !== paymentIntentId
        || refund.currency !== charge.currency || !Number.isSafeInteger(refund.amount) || refund.amount < 0) throw new Error("Refund identity mismatch.");
      if (trigger?.id === refund.id && (trigger.status !== refund.status || trigger.amount !== refund.amount
        || trigger.currency !== refund.currency || trigger.payment_intent && stripeIdentity(trigger.payment_intent) !== paymentIntentId)) throw notReady();
      seen.add(refund.id);
      if (refund.status === "succeeded") refundedAmountMinor += refund.amount;
    }
    if (page.has_more === false) break;
    const next = page.data.at(-1)?.id;
    if (!next || next === cursor) throw new Error("Refund page unavailable.");
    cursor = next;
  }
  // Do not consume a successful notification while Stripe's list still lags.
  // Nor may a charge summary alone revoke access without the successful rows.
  if (trigger?.status === "succeeded" && !seen.has(trigger.id)
    || charge.refunded && refundedAmountMinor < charge.amount) throw notReady();
  return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "refund", livemode: charge.livemode, ...target,
    paymentIntentId, chargeId, amountMinor: charge.amount, currency: charge.currency, refundedAmountMinor });
}
