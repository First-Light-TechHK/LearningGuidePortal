import type Stripe from "stripe";
import { BackofficeOrderProblem, type RefundPreview } from "@/contracts/backoffice-orders";
import type { ProductOrder } from "@/contracts/product";
import { getStripe } from "./stripeClient";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { successfulRefunds } from "./stripeRefundPayment";
import { isProductionEnvironment, paymentMode } from "./runtimeConfig";
import { assertStripeEnvironment } from "./stripeSandboxEnvironment";

function verify(condition: unknown): asserts condition {
  if (!condition) throw new BackofficeOrderProblem("refund_review");
}

function verifyEnvironment(object: object) {
  try { assertStripeEnvironment(object); }
  catch { throw new BackofficeOrderProblem("refund_review"); }
}

function matchesOrder(order: Pick<ProductOrder, "id" | "userId">, metadata: Stripe.Metadata | null) {
  return (!metadata?.orderId || metadata.orderId === order.id) && (!metadata?.userId || metadata.userId === order.userId);
}

export async function inspectRefundPayment(order: Omit<ProductOrder, "currency"> & { currency: string }, customer: string) {
  verify(paymentMode() === "stripe");
  const stripe = getStripe();
  const live = isProductionEnvironment();
  verify(!live || process.env.STRIPE_SANDBOX !== "1");
  let invoiceId = order.stripeInvoiceId;
  let intentId = order.stripePaymentIntentId;
  if (!invoiceId && order.stripeCheckoutSessionId) {
    const session = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId);
    verifyEnvironment(session);
    verify(session.id === order.stripeCheckoutSessionId && session.livemode === live && session.status === "complete"
      && session.payment_status === "paid" && session.amount_total === order.amountMinor && session.currency === order.currency
      && stripeIdentity(session.customer) === customer && stripeIdentity(session.subscription) === order.stripeSubscriptionId
      && matchesOrder(order, session.metadata));
    invoiceId = stripeIdentity(session.invoice);
    if (session.payment_intent) {
      verify(!intentId || intentId === stripeIdentity(session.payment_intent));
      intentId = stripeIdentity(session.payment_intent);
    }
  }
  // A renewal belongs to the original invoice, never to the subscription's latest payment by default.
  if (invoiceId) {
    const invoice = await stripe.invoices.retrieve(invoiceId);
    verifyEnvironment(invoice);
    verify(invoice.id === invoiceId && invoice.livemode === live && invoice.status === "paid" && invoice.amount_paid === order.amountMinor
      && invoice.currency === order.currency && invoiceSubscription(invoice) === order.stripeSubscriptionId
      && stripeIdentity(invoice.customer) === customer && matchesOrder(order, invoice.metadata));
    const line = invoice.lines.data[0];
    verify(!invoice.lines.has_more && invoice.lines.data.length === 1
      && line.period.start * 1000 === Date.parse(order.servicePeriodStart!)
      && line.period.end * 1000 === Date.parse(order.servicePeriodEnd!)
      && (!order.price || line.pricing?.price_details?.price === order.price.stripePriceId));
    const payments = await stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 2 });
    const payment = payments.data[0];
    verify(!payments.has_more && payments.data.length === 1 && payment.status === "paid"
      && stripeIdentity(payment.invoice) === invoiceId && payment.amount_paid === order.amountMinor && payment.currency === order.currency);
    const original = stripeIdentity(payment.payment.payment_intent);
    verify(original && (!intentId || original === intentId));
    intentId = original;
  }
  verify(intentId);
  const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ["latest_charge"] });
  verifyEnvironment(intent);
  verify(intent.id === intentId && intent.livemode === live && intent.status === "succeeded" && intent.amount_received === order.amountMinor
    && intent.currency === order.currency && stripeIdentity(intent.customer) === customer && matchesOrder(order, intent.metadata) && intent.latest_charge);
  verify(invoiceId || intent.metadata.orderId === order.id);
  const charge = typeof intent.latest_charge === "string" ? await stripe.charges.retrieve(intent.latest_charge) : intent.latest_charge;
  verifyEnvironment(charge);
  verify(charge.id === stripeIdentity(intent.latest_charge) && charge.livemode === live && stripeIdentity(charge.customer) === customer
    && stripeIdentity(charge.payment_intent) === intentId && charge.paid && charge.captured && !charge.disputed
    && charge.amount === order.amountMinor && charge.currency === order.currency && matchesOrder(order, charge.metadata)
    && (!order.stripeRefundChargeId || order.stripeRefundChargeId === charge.id));
  const { refundedAmountMinor, pending, failed } = await successfulRefunds(stripe, charge, verifyEnvironment);
  verify(refundedAmountMinor <= order.amountMinor);
  const result: RefundPreview["result"] = pending ? "pending" : refundedAmountMinor === order.amountMinor ? "full"
    : refundedAmountMinor ? "partial" : failed ? "failed" : "none";
  return { result, refundedMinor: refundedAmountMinor, chargeId: charge.id, intentId, invoiceId, live };
}

async function currentSubscription(order: ProductOrder, customer: string, invoiceId: string | null | undefined, live: boolean) {
  const stripe = getStripe();
  const id = order.stripeSubscriptionId;
  verify(id);
  const remote = await stripe.subscriptions.retrieve(id);
  verifyEnvironment(remote);
  verify(remote.id === id && remote.livemode === live && stripeIdentity(remote.customer) === customer
    && (!remote.metadata.userId || remote.metadata.userId === order.userId));
  if (remote.status === "canceled") return null;
  const item = remote.items.data[0];
  verify(remote.status === "active" && !remote.schedule && !remote.pending_update && !remote.pause_collection
    && remote.collection_method === "charge_automatically" && remote.items.data.length === 1 && !remote.items.has_more
    && item.current_period_start * 1000 === Date.parse(order.servicePeriodStart!)
    && item.current_period_end * 1000 === Date.parse(order.servicePeriodEnd!)
    && (!order.price || item.price.id === order.price.stripePriceId)
    && invoiceId && stripeIdentity(remote.latest_invoice) === invoiceId);
  return id;
}

export async function inspectRefundSubscription(order: ProductOrder, customer: string, invoiceId: string | null | undefined, live: boolean) {
  if (!await currentSubscription(order, customer, invoiceId, live)) return false;
  // Immediate cancellation can affect collection on the customer's other invoices.
  const stripe = getStripe();
  const outstanding = await Promise.all([
    stripe.invoices.list({ customer, status: "open", limit: 1 }),
    stripe.invoices.list({ customer, status: "draft", limit: 1 }),
    stripe.invoiceItems.list({ customer, pending: true, limit: 1 }),
  ]);
  verify(outstanding.every(page => !page.data.length && !page.has_more));
  return true;
}

export async function stopRefundedSubscription(order: ProductOrder, customer: string, invoiceId: string | null | undefined, live: boolean) {
  // Billing can advance while the local claim is being persisted.
  const subscriptionId = await currentSubscription(order, customer, invoiceId, live);
  if (!subscriptionId) return;
  const stripe = getStripe();
  const canceled = await stripe.subscriptions.cancel(subscriptionId, { invoice_now: false, prorate: false });
  verifyEnvironment(canceled);
  verify(canceled.id === subscriptionId && canceled.livemode === live && stripeIdentity(canceled.customer) === customer && canceled.status === "canceled");
}
