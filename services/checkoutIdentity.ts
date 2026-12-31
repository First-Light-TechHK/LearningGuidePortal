import type Stripe from "stripe";
import type { ProductOrder } from "@/contracts/product";
import { assertStripeEnvironment, stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import { stripeIdentity } from "./stripeUpgradeProration";

export class IdentityMismatch extends Error {}
export class PaidAmountMismatch extends IdentityMismatch {}

function rejectAmount(session: Stripe.Checkout.Session): never {
  if (session.payment_status === "paid") throw new PaidAmountMismatch();
  throw new IdentityMismatch();
}

// A pre-USD Checkout can be retired only while demonstrably unpaid. Require
// the original Price and evidence of the actual localised charge on the line.
function unpaidLegacyCurrency(order: ProductOrder, session: Stripe.Checkout.Session) {
  const line = session.line_items?.data[0], currency = session.currency;
  return !order.checkoutCreation && !session.metadata?.checkoutCurrency && (order.kind || "purchase") === "purchase"
    && currency && currency !== "usd" && /^[a-z]{3}$/.test(currency)
    && (session.status === "open" || session.status === "expired") && session.payment_status === "unpaid"
    && !session.subscription && !session.invoice
    && line?.currency === currency && line.amount_total > 0 && line.amount_total === session.amount_total
    && (!session.presentment_details || session.presentment_details.presentment_currency === currency);
}

export function validateCheckout(order: ProductOrder, session: Stripe.Checkout.Session) {
  assertStripeEnvironment(session);
  const legacy = unpaidLegacyCurrency(order, session);
  if (order.stripeEnvironment && order.stripeEnvironment !== stripeSandboxEnvironment()
    || session.client_reference_id && session.client_reference_id !== order.id
    || order.currency !== "usd"
    || order.kind === "trial_activation" && session.metadata?.kind !== "trial_activation") throw new IdentityMismatch();
  if (order.upgradeCredit) return validateCreditCheckoutIdentity(order, session);
  const metadata = session.metadata;
  if (session.id !== order.stripeCheckoutSessionId || metadata?.app !== "learning_guide"
    || metadata.orderId !== order.id || metadata.userId !== order.userId || metadata.planId !== order.planId || metadata.quoteId !== order.quoteId
    || session.mode !== (order.kind === "upgrade" ? "payment" : "subscription")) throw new IdentityMismatch();
  const price = order.kind === "upgrade" ? order.upgradePrice : order.price;
  const lines = session.line_items;
  if (!price || !lines || lines.has_more || lines.data.length !== 1 || lines.data[0].quantity !== 1 || lines.data[0].price?.id !== price.stripePriceId) throw new IdentityMismatch();
  if (!legacy) validateAmount(session, order.amountMinor);
}

// Do not signal a payment discrepancy before the account, plan and line item match.
function validateAmount(session: Stripe.Checkout.Session, expected?: number) {
  const actual = session.presentment_details;
  if (session.currency !== "usd" || expected !== undefined && session.amount_total !== expected
    || actual && (actual.presentment_currency !== "usd" || session.payment_status === "paid" && actual.presentment_amount !== session.amount_total)) {
    rejectAmount(session);
  }
}

export function validateCreditCheckoutIdentity(order: ProductOrder, session: Stripe.Checkout.Session) {
  const credit = order.upgradeCredit, meta = session.metadata;
  if (!credit || session.mode !== "subscription" || stripeIdentity(session.customer) !== credit.customerId
    || meta?.app !== "learning_guide" || meta.kind !== "upgrade_credit" || meta.orderId !== order.id || meta.userId !== order.userId
    || meta.quoteId !== order.quoteId || meta.planId !== order.planId || meta.source_order_id !== credit.sourceOrderId
    || meta.source_subscription_id !== credit.sourceStripeSubscriptionId
    || order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== session.id
    || session.amount_subtotal !== credit.listAmountMinor
    || session.total_details?.amount_discount !== credit.creditMinor || session.total_details.amount_shipping !== 0
    || !Number.isSafeInteger(session.total_details.amount_tax) || session.total_details.amount_tax < 0
    || !session.discounts || session.discounts.length !== 1 || stripeIdentity(session.discounts[0].coupon) !== credit.couponId
    || session.discounts[0].promotion_code
    || !session.line_items || session.line_items.has_more || session.line_items.data.length !== 1
    || session.line_items.data[0].quantity !== 1 || session.line_items.data[0].price?.id !== order.price?.stripePriceId
    || process.env.STRIPE_SANDBOX === "1" && session.livemode) throw new Error("Upgrade Checkout mismatch.");
  validateAmount(session);
  if (session.amount_total === null || session.amount_total < credit.amountDueMinor
    || session.amount_total > credit.amountDueMinor + session.total_details.amount_tax) rejectAmount(session);
}
