import { PaymentError } from "@/contracts/payment";
import { readSubscriptionView } from "@/repositories/learnerReads";
import { invoiceProcessing } from "./orderPaymentService";
import { recoverPayment } from "./paymentRecovery";
import { isProductionEnvironment } from "./runtimeConfig";
import { getSubscriptionPaymentUrl } from "./stripeClient";
import { stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";

/** Pay Now resolves only the failed cycle for this learner. Never create a payment. */
export async function graceInvoicePayment(userId: string, id: string) {
  const { subscriptions, orders } = await readSubscriptionView(userId);
  const source = subscriptions.find(item => item.id === id && item.userId === userId && item.source === "purchase");
  const environment = stripeSandboxEnvironment();
  if (!source?.stripeSubscriptionId || !source.stripeCustomerId || source.supersededBy || source.terminatedByRefundOrderId
    || source.stripeEnvironment && source.stripeEnvironment !== environment) throw new PaymentError("invalid_request");
  const { stripeSubscriptionId, stripeCustomerId } = source;
  if (source.state !== "grace") {
    if (["active", "cancel_at_period_end"].includes(source.state) && Date.parse(source.validTo) > Date.now()) return { settled: true };
    throw new PaymentError("invalid_request");
  }
  const candidates = orders.filter(order => order.userId === userId && order.planId === source.planId && order.paymentMode === "stripe"
    && order.stripeSubscriptionId === stripeSubscriptionId && order.status === "failed" && order.stripeInvoiceId
    && order.quoteId === `invoice_${order.stripeInvoiceId}` && (!source.stripeGraceInvoiceId || order.stripeInvoiceId === source.stripeGraceInvoiceId));
  const debt = candidates[0];
  if (candidates.length !== 1 || !debt?.stripeInvoiceId || debt.currency !== "usd" || debt.amountMinor <= 0
    || debt.price && (debt.amountMinor !== debt.price.amountMinor || debt.currency !== debt.price.currency)
    || debt.refundOperation || debt.paymentReview?.paidMismatch || debt.reconciliation?.state === "review"
    || debt.stripeEnvironment && debt.stripeEnvironment !== environment) {
    throw new PaymentError("invalid_request");
  }
  const invoiceId = debt.stripeInvoiceId;
  const url = await getSubscriptionPaymentUrl(stripeSubscriptionId, stripeCustomerId, (subscription, invoice) => {
    const line = invoice.lines.data[0];
    if (subscription.livemode !== isProductionEnvironment() || invoice.livemode !== subscription.livemode
      || subscription.metadata?.app !== "learning_guide" || subscription.metadata.userId !== userId
      || subscription.metadata.planId !== source.planId
      || invoice.id !== invoiceId || stripeIdentity(invoice.customer) !== stripeCustomerId
      || invoiceSubscription(invoice) !== stripeSubscriptionId || invoice.billing_reason !== "subscription_cycle"
      || invoice.collection_method !== "charge_automatically" || invoice.amount_due !== debt.amountMinor
      || invoice.lines.has_more || invoice.lines.data.length !== 1 || !line.period?.start || !(line.period.end > line.period.start)
      || debt.price && line.pricing?.price_details?.price !== debt.price.stripePriceId
      || debt.servicePeriodStart && line.period.start * 1000 !== Date.parse(debt.servicePeriodStart)
      || debt.servicePeriodEnd && line.period.end * 1000 !== Date.parse(debt.servicePeriodEnd)
      || invoice.status === "open" && (invoice.amount_remaining !== debt.amountMinor || invoice.amount_paid !== 0
        || line.period.start * 1000 > Date.now() || line.period.end * 1000 <= Date.now()
        || !["active", "past_due"].includes(subscription.status)
        || orders.some(other => other.stripeSubscriptionId === stripeSubscriptionId && other.id !== debt.id
          && (other.status === "paid" || other.status === "refunded")
          && Date.parse(other.servicePeriodStart || "") === line.period.start * 1000
          && Date.parse(other.servicePeriodEnd || "") === line.period.end * 1000))) throw new PaymentError("invalid_request");
  });
  if (url) {
    if (!(Date.parse(source.graceEndsAt || source.validTo) > Date.now())) throw new PaymentError("invalid_request");
    if (debt.reconciliation?.paymentConfirmed || await invoiceProcessing(invoiceId)) throw new PaymentError("payment_pending", 409);
    return { url };
  }
  // The automatic retry won. Use the same invoice and charge verification as background recovery.
  await recoverPayment({ kind: "order", key: "order:" + debt.id, orderId: debt.id, reference: debt.id,
    created: Date.now(), priority: 0, due: Date.now(), attempts: 0 });
  const current = await readSubscriptionView(userId);
  if (!current.orders.some(item => item.id === debt.id && item.status === "paid")) throw new PaymentError("payment_pending", 409);
  return { settled: true };
}
