import type Stripe from "stripe";
import { applyVerifiedStripeEvent, readProductData } from "./productStore";
import { getStripe } from "./stripeClient";
import type { CheckWebhookEnvironment } from "./stripeWebhookEnvironment";

const identity = (value: string | { id: string } | null) => typeof value === "string" ? value : value?.id;

/** Signed events are a trigger; only current successful provider refunds change access. */
export async function reconcileStripeRefund(event: Stripe.Event, check: CheckWebhookEnvironment) {
  const stripe = getStripe();
  let chargeId: string | undefined;
  if (event.type === "charge.refunded") chargeId = (event.data.object as Stripe.Charge).id;
  else {
    const refund = await stripe.refunds.retrieve((event.data.object as Stripe.Refund).id);
    const ignored = await check(refund);
    if (ignored) return ignored;
    chargeId = identity(refund.charge);
  }
  if (!chargeId) throw new Error("Refund charge unavailable.");
  const charge = await stripe.charges.retrieve(chargeId);
  if (charge.id !== chargeId || process.env.STRIPE_SANDBOX === "1" && charge.livemode) throw new Error("Refund charge mismatch.");
  const ignored = await check(charge);
  if (ignored) return ignored;
  const paymentIntentId = identity(charge.payment_intent);
  if (!paymentIntentId) throw new Error("Refund payment unavailable.");
  const orders = (await readProductData()).orders.filter(order => order.paymentMode === "stripe" && order.stripePaymentIntentId === paymentIntentId);
  if (!orders.length && process.env.STRIPE_SANDBOX === "1") {
    const payments = await stripe.invoicePayments.list({ payment: { type: "payment_intent", payment_intent: paymentIntentId }, expand: ["data.invoice"], limit: 2 });
    if (payments.has_more || payments.data.length > 1) throw new Error("Ambiguous refund invoice.");
    const ref = payments.data[0]?.invoice;
    const invoice = typeof ref === "string" ? await stripe.invoices.retrieve(ref) : ref;
    if (invoice?.deleted) throw new Error("Refund invoice unavailable.");
    if (invoice) {
      const foreign = await check(invoice);
      if (foreign) return foreign;
    }
    const subscription = invoice?.parent?.subscription_details?.subscription;
    const sessions = await stripe.checkout.sessions.list(subscription ? { subscription: identity(subscription), limit: 2 } : { payment_intent: paymentIntentId, limit: 2 });
    if (sessions.has_more || sessions.data.length > 1) throw new Error("Ambiguous refund Checkout.");
    if (sessions.data[0]) {
      const foreign = await check(sessions.data[0]);
      if (foreign) return foreign;
    }
  }
  // An Invoice/Checkout may still be in flight; do not acknowledge and lose its refund.
  if (orders.length !== 1) throw new Error("Refund order not available yet.");
  const { refundedAmountMinor } = await successfulRefunds(stripe, charge);
  return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "refund", orderId: orders[0].id,
    paymentIntentId, chargeId, amountMinor: charge.amount, currency: charge.currency, refundedAmountMinor });
}

export async function successfulRefunds(stripe: Stripe, charge: Stripe.Charge, verifyRefund?: (refund: Stripe.Refund) => void) {
  const chargeId = charge.id;
  let refundedAmountMinor = 0, cursor: string | undefined;
  let pending = false, failed = false;
  const seen = new Set<string>();
  for (;;) {
    const page = await stripe.refunds.list({ charge: chargeId, limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
    for (const refund of page.data) {
      verifyRefund?.(refund);
      if (identity(refund.charge) !== chargeId || refund.currency !== charge.currency || !Number.isSafeInteger(refund.amount) || refund.amount < 0) throw new Error("Refund identity mismatch.");
      if (seen.has(refund.id) || (refund.payment_intent && identity(refund.payment_intent) !== identity(charge.payment_intent))) throw new Error("Refund identity mismatch.");
      seen.add(refund.id);
      if (refund.status === "succeeded") refundedAmountMinor += refund.amount;
      else if (refund.status === "failed" || refund.status === "canceled") failed = true;
      else pending = true;
    }
    if (!page.has_more) break;
    const next = page.data.at(-1)?.id;
    if (!next || next === cursor) throw new Error("Refund page unavailable.");
    cursor = next;
  }
  return { refundedAmountMinor, pending, failed };
}
