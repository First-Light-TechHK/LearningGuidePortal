import type Stripe from "stripe";
import type { ProductOrder } from "@/contracts/product";
import type { PaymentTask } from "@/contracts/reconciliation";
import type { VerifiedStripeEvent } from "@/contracts/payment";
import { applyVerifiedStripeEvent, readProductData, repairPaidPeriod, stripeOrderContext } from "./productStore";
import { editPaymentQueue, ownsTask } from "@/repositories/paymentQueueRepository";
import { getStripe } from "./stripeClient";
import { assertStripeEnvironment, stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import { assertPurchasedPeriod, readStripeBillingPeriod } from "./stripePrices";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { inspectRefundPayment } from "./stripeOrderRefund";
import { reconcileRetrievedCheckout, retrieveCheckoutForFulfilment } from "./stripeCheckoutPayment";
import { closeUpgradesAfterSecondCategory, manageOrderPayment } from "./orderPaymentService";
import { recoverCheckout } from "./checkoutRecovery";
import { isProductionEnvironment } from "./runtimeConfig";

export class RecoveryReview extends Error {}
const iso = (value: number) => new Date(value * 1000).toISOString();

function verifySource(object: { livemode: boolean }) {
  assertStripeEnvironment(object);
  if (object.livemode !== isProductionEnvironment()) throw new RecoveryReview("ownership_unverified");
}

async function verifyInvoice(task: PaymentTask, id: string, target?: ProductOrder) {
  const stripe = getStripe();
  const invoice = await stripe.invoices.retrieve(id);
  verifySource(invoice);
  if (invoice.id !== id) throw new RecoveryReview("ownership_unverified");
  const subscriptionId = invoiceSubscription(invoice);
  const customer = stripeIdentity(invoice.customer);
  if (!subscriptionId || !customer || target?.stripeSubscriptionId && target.stripeSubscriptionId !== subscriptionId) {
    throw new RecoveryReview("ownership_unverified");
  }
  const data = await readProductData();
  const existing = data.orders.find(order => order.stripeInvoiceId === id);
  const bindings = data.subscriptions.filter(item => item.stripeSubscriptionId === subscriptionId);
  const local = bindings[0];
  const original = target || existing || data.orders.find(item => item.stripeSubscriptionId === subscriptionId
    && item.paymentMode === "stripe" && item.planId === local?.planId && item.userId === local.userId && item.price && item.status === "paid");
  if (!original || original.paymentMode !== "stripe" || existing && target && existing.id !== target.id
    || !target && !local || bindings.length > 1 || local && (local.stripeCustomerId !== customer
      || local.userId !== original.userId || local.planId !== original.planId)
    || original.stripeEnvironment && original.stripeEnvironment !== stripeSandboxEnvironment()) throw new RecoveryReview("ownership_unverified");
  if (original.reconciliation?.errorCode === "duplicate_payment" && original.stripeInvoiceId === id) throw new RecoveryReview("duplicate_payment");
  if (original.historicalResolution) {
    if (original.stripeInvoiceId === id) return;
    throw new RecoveryReview("payment_unverified");
  }
  if (original.status === "refunded" || original.refundOperation) throw new RecoveryReview("refund_review");
  if (existing && !task.orderId && task.lease) {
    await editPaymentQueue(queue => {
      if (!ownsTask(queue, task) || Object.values(queue.jobs).some(other =>
        other.key !== task.key && other.orderId === existing.id && (other.lease?.until || 0) > Date.now())) throw new Error("Payment pending.");
      queue.jobs[task.key].orderId = existing.id;
      task.orderId = existing.id;
    });
  }
  task.facts = { ...task.facts, invoiceStatus: invoice.status ?? undefined };
  if (invoice.status !== "paid") {
    if (existing?.status === "failed" && invoice.status === "open") return;
    throw new RecoveryReview("payment_unverified");
  }
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  verifySource(sub);
  const line = invoice.lines.data[0], item = sub.items.data[0];
  if (sub.id !== subscriptionId || stripeIdentity(sub.customer) !== customer || sub.metadata.app !== "learning_guide"
    || sub.metadata.userId !== original.userId || sub.metadata.planId !== original.planId
    || !local && sub.metadata.orderId !== original.id || sub.items.has_more || sub.items.data.length !== 1
    || invoice.lines.has_more || invoice.lines.data.length !== 1 || !line.period.start || !(line.period.end > line.period.start)
    || !original.price || item.price.id !== original.price.stripePriceId || line.pricing?.price_details?.price !== item.price.id) {
    throw new RecoveryReview("ownership_unverified");
  }
  assertPurchasedPeriod(item.price, original.price);
  const initial = invoice.billing_reason === "subscription_create";
  if (initial && (!target || sub.metadata.orderId !== target.id || sub.metadata.quoteId !== target.quoteId)
    || !initial && (invoice.billing_reason !== "subscription_cycle" || !original.stripeSubscriptionId)
    || invoice.collection_method !== "charge_automatically" || !invoice.status_transitions.paid_at || invoice.amount_paid <= 0
    || invoice.amount_due !== invoice.amount_paid || invoice.total !== invoice.amount_paid) throw new RecoveryReview("payment_unverified");
  Object.assign(task.facts, { actualAmountMinor: invoice.amount_paid, actualCurrency: invoice.currency,
    actualInvoiceId: invoice.id, actualSubscriptionId: subscriptionId, actualCustomerId: customer,
    actualPaidAt: iso(invoice.status_transitions.paid_at) });
  const amount = target?.upgradeCredit && target.status === "pending" ? invoice.amount_paid
    : target?.amountMinor ?? existing?.amountMinor ?? original.price.amountMinor;
  if (invoice.currency !== "usd" || invoice.amount_paid !== amount || !initial && invoice.amount_paid !== original.price.amountMinor) {
    throw new RecoveryReview("payment_mismatch");
  }
  const periodStart = iso(line.period.start), periodEnd = iso(line.period.end);
  const payment = await inspectRefundPayment({
    ...original, stripeInvoiceId: id, stripeSubscriptionId: subscriptionId, amountMinor: amount,
    servicePeriodStart: periodStart, servicePeriodEnd: periodEnd,
    stripePaymentIntentId: existing?.status === "paid" ? existing.stripePaymentIntentId : null,
    stripeRefundChargeId: undefined,
  }, customer);
  if (payment.result !== "none") throw new RecoveryReview("refund_review");
  task.facts.paymentConfirmed = true;
  task.facts.actualPaymentIntentId = payment.intentId;
  const proof: VerifiedStripeEvent = {
    action: "invoice", id: "recovery:invoice:" + id, type: "invoice.paid", status: "paid", invoiceId: id,
    subscriptionId, customerId: customer, periodStart, periodEnd, subscriptionStatus: sub.status, orderId: initial ? original.id : undefined,
    paymentIntentId: payment.intentId, cancelAtPeriodEnd: sub.cancel_at_period_end, billingReason: invoice.billing_reason,
    invoicePrice: { id: item.price.id, billingPeriod: readStripeBillingPeriod(item.price) },
    paidAt: iso(invoice.status_transitions.paid_at), amountMinor: amount, currency: invoice.currency,
  };
  if (initial && target?.status === "pending") return proof;
  if (!initial && !existing && !target || existing?.status === "failed") {
    await applyVerifiedStripeEvent(proof);
    task.orderId = (await readProductData()).orders.find(order => order.stripeInvoiceId === id)?.id;
    if (!task.orderId) throw new Error("Invoice not committed.");
  } else if (original.status === "paid") {
    await repairPaidPeriod(original.id, proof);
  } else throw new RecoveryReview("ownership_unverified");
  if (local?.scope === "category" && !await closeUpgradesAfterSecondCategory(original.userId)) throw new Error("Upgrade closure pending.");
}

// Preserve a verified payment even if it is not eligible for USD fulfilment.
// Additional references must belong to this exact checkout and buyer.
async function mismatchFacts(task: PaymentTask, session: Stripe.Checkout.Session, order: ProductOrder) {
  const facts = task.facts!, invoiceId = stripeIdentity(session.invoice);
  const subId = stripeIdentity(session.subscription), customer = stripeIdentity(session.customer);
  if (!invoiceId || !subId || !customer) return;
  const stripe = getStripe();
  const sub = await stripe.subscriptions.retrieve(subId);
  verifySource(sub);
  if (sub.id !== subId || stripeIdentity(sub.customer) !== customer || sub.metadata?.userId !== order.userId
    || sub.metadata?.orderId !== order.id || sub.metadata?.planId !== order.planId) throw new RecoveryReview("ownership_unverified");
  const item = sub.items.data[0];
  Object.assign(facts, { actualSubscriptionId: subId, actualCustomerId: customer,
    renewalRisk: !["canceled","incomplete_expired"].includes(sub.status) && !sub.cancel_at_period_end,
    renewalAt: item?.current_period_end ? iso(item.current_period_end) : undefined,
    renewalCurrency: sub.currency, renewalAmountMinor: sub.currency === item?.price.currency ? item?.price.unit_amount ?? undefined : undefined });
  const invoice = await stripe.invoices.retrieve(invoiceId);
  verifySource(invoice);
  if (invoice.id !== invoiceId || invoiceSubscription(invoice) !== subId || stripeIdentity(invoice.customer) !== customer
    || invoice.status !== "paid") throw new RecoveryReview("ownership_unverified");
  facts.actualInvoiceId = invoice.id;
  if (invoice.status_transitions?.paid_at) facts.actualPaidAt = iso(invoice.status_transitions.paid_at);
  const payments = await stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 2 });
  const row = payments.data[0];
  if (!payments.has_more && payments.data.length === 1 && row.status === "paid" && stripeIdentity(row.invoice) === invoiceId
    && row.currency === invoice.currency && row.amount_paid === invoice.amount_paid) {
    facts.actualPaymentIntentId = stripeIdentity(row.payment.payment_intent) || undefined;
  }
}

export async function recoverPayment(task: PaymentTask) {
  if (task.kind === "invoice") return verifyInvoice(task, task.reference);
  let order = (await stripeOrderContext(task.reference))?.order;
  if (!order || order.stripeEnvironment && order.stripeEnvironment !== stripeSandboxEnvironment()) throw new RecoveryReview("ownership_unverified");
  if (order.status === "refunded" || order.historicalResolution) return;
  if (order.refundOperation) throw new RecoveryReview("refund_review");
  if (order.status === "pending" && !order.stripeCheckoutSessionId && !order.upgradeProration) {
    await recoverCheckout(order, task);
    order = (await stripeOrderContext(order.id))!.order;
    if (order.status === "canceled" || order.status === "failed") return;
  }
  if (order.upgradeProration && order.status === "pending") {
    const result = await manageOrderPayment(order.userId, order.id, "check", { recoverClosure: !task.operatorId });
    if (result.order.status === "pending") throw new Error("Payment pending.");
    return;
  }
  if (order.stripeInvoiceId && (order.status === "paid" || !order.stripeCheckoutSessionId)) {
    return verifyInvoice(task, order.stripeInvoiceId, order);
  }
  if (!order.stripeCheckoutSessionId) throw new RecoveryReview("payment_unverified");
  const session = await retrieveCheckoutForFulfilment(order.stripeCheckoutSessionId);
  verifySource(session);
  const meta = session.metadata;
  if (session.id !== order.stripeCheckoutSessionId || meta?.app !== "learning_guide" || meta.userId !== order.userId || meta.orderId !== order.id
    || meta.planId !== order.planId || meta.quoteId !== order.quoteId) throw new RecoveryReview("ownership_unverified");
  task.facts = { checkoutStatus: session.status ?? undefined, paymentStatus: session.payment_status };
  if (session.payment_status === "paid") {
    const actual = session.presentment_details;
    Object.assign(task.facts, { paymentConfirmed: true, actualCurrency: actual?.presentment_currency || session.currency,
      actualAmountMinor: actual?.presentment_amount ?? session.amount_total });
    if (task.facts.actualCurrency !== order.currency || session.currency !== order.currency
      || !order.upgradeCredit && task.facts.actualAmountMinor !== order.amountMinor) {
      await mismatchFacts(task, session, order);
      throw new RecoveryReview("payment_mismatch");
    }
    if (session.status !== "complete" || order.status === "canceled" || order.status === "failed") throw new RecoveryReview("duplicate_payment");
    if (order.kind === "upgrade" && !order.upgradeCredit && task.operatorId) throw new RecoveryReview("payment_unverified");
    const invoice = stripeIdentity(session.invoice);
    if (!invoice && order.kind !== "upgrade") throw new RecoveryReview("payment_unverified");
    if (order.status === "paid" && invoice && order.kind === "purchase") return verifyInvoice(task, invoice, order);
    const proof = invoice && order.status === "pending" ? await verifyInvoice(task, invoice, order) : undefined;
    if (order.status === "pending" && (!proof || proof.subscriptionId !== stripeIdentity(session.subscription)
      || proof.customerId !== stripeIdentity(session.customer) || proof.amountMinor !== session.amount_total)) throw new RecoveryReview("ownership_unverified");
    const result = await reconcileRetrievedCheckout({ id: "recovery:checkout:" + session.id, type: "checkout.session.completed" }, session);
    if ("categoryBuyerId" in result && result.categoryBuyerId && !await closeUpgradesAfterSecondCategory(result.categoryBuyerId)) throw new Error("Upgrade closure pending.");
    const updated = (await stripeOrderContext(order.id))?.order;
    if (updated?.status !== "paid") throw new Error("Payment pending.");
    if (proof && updated.kind === "purchase") await repairPaidPeriod(updated.id, proof);
    return;
  }
  if (order.status === "paid" || order.reconciliation?.paymentConfirmed) throw new RecoveryReview("payment_unverified");
  if (order.status !== "pending" && session.status === "expired") return;
  if (order.status !== "pending") throw new RecoveryReview("payment_unverified");
  await manageOrderPayment(order.userId, order.id, "check", { recoverClosure: !task.operatorId });
  const latest = (await stripeOrderContext(order.id))?.order;
  if (latest?.status === "pending") {
    if (latest.paymentReview?.reason === "identity_mismatch") throw new RecoveryReview("ownership_unverified");
    if (latest.paymentReview?.state === "unavailable" || latest.closureIntent) throw new Error("Payment pending.");
  }
}
