import { assertStripeMode, assertStripeReconciliationMode } from "./stripeMode";
import { readStripeInvoiceFact, stripePaidAt } from "./stripeInvoicePayment";
import { validateInvoice } from "./stripeOrderReceipt";
import type Stripe from "stripe";
import { isDeepStrictEqual } from "node:util";
import { PaymentError } from "@/contracts/payment";
import { getStripe } from "./stripeClient";
import { applyVerifiedStripeEvent, assertStripeUpgradeAllowed, attachStripeUpgradeInvoice, createPendingStripeUpgradeOrderFromQuote,
  getQuoteForUser, prepareStripeCheckout, stripeUpgradeInvoiceContext } from "./productStore";
import { invoiceSubscription, previewStripeUpgrade, stripeIdentity, validateUpgradePeriod } from "./stripeUpgradeProration";
import { reconcilePendingStripeCategoryCheckouts } from "./stripeCheckoutPayment";

export { validateInvoice };

export async function reconcileStripeUpgradeInvoice(event: { id: string; type: string; livemode?: boolean }, invoice: Stripe.Invoice) {
  assertStripeReconciliationMode(event, invoice);
  const subscriptionId = invoiceSubscription(invoice);
  if (!subscriptionId || invoice.billing_reason !== "subscription_update") return null;
  const order = await stripeUpgradeInvoiceContext(invoice.id, subscriptionId, invoice.created);
  if (!order?.upgradeProration || !order.price) return null;
  const snapshot = order.upgradeProration;
  validateInvoice(invoice, snapshot);
  const settled = order.status === "paid" || order.status === "refunded";
  const stripe = getStripe();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  assertStripeMode(subscription);
  if (subscription.id !== subscriptionId || stripeIdentity(subscription.customer) !== snapshot.customerId
    || subscription.metadata?.app && subscription.metadata.app !== "learning_guide"
    || subscription.metadata?.userId && subscription.metadata.userId !== order.userId) throw new Error("Upgrade subscription mismatch.");
  // Validate the current plan only on first fulfilment. After renewal the
  // original invoice and its pinned proration period remain authoritative.
  if (!settled && ["void", "uncollectible"].includes(invoice.status || "") && subscription.pending_update) return { pending: true };
  if (invoice.status === "paid" && !settled) {
    validateUpgradePeriod(subscription, snapshot);
    if (subscription.pending_update || subscription.status !== "active"
      || subscription.items.data[0].price.id !== order.price.stripePriceId
      || invoice.amount_paid !== snapshot.amountDueMinor) throw new Error("Upgrade subscription is not applied yet.");
    await assertStripeUpgradeAllowed(order.id);
  }
  const paymentFact = invoice.status === "paid" && subscription.metadata?.userId === order.userId
    ? await readStripeInvoiceFact(stripe, invoice, { invoiceId: invoice.id, subscriptionId, customerId: snapshot.customerId,
      amountMinor: invoice.amount_due, currency: invoice.currency, live: subscription.livemode,
      orderId: order.id, userId: order.userId }) : undefined;
  return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "upgrade_invoice", livemode: invoice.livemode, orderId: order.id,
    invoiceId: invoice.id, subscriptionId, customerId: snapshot.customerId, currency: invoice.currency, amountMinor: invoice.amount_due,
    paidAt: stripePaidAt(invoice.status_transitions?.paid_at),
    paymentFact, paymentUserId: subscription.metadata?.userId,
    status: invoice.status || undefined, subscriptionStatus: subscription.status, cancelAtPeriodEnd: subscription.cancel_at_period_end, paymentIntentId: paymentFact?.paymentIntentId,
    periodStart: new Date(snapshot.periodStart * 1000).toISOString(), periodEnd: new Date(snapshot.periodEnd * 1000).toISOString() });
}

export async function startStripeUpgradePayment(userId: string, quoted: NonNullable<Awaited<ReturnType<typeof getQuoteForUser>>>, origin: string, locale: "en-GB" | "zh-CN") {
  const snapshot = quoted.quote.upgradeProration, price = quoted.quote.price, source = quoted.sourceSubscription;
  if (!snapshot || !price || !source || snapshot.subscriptionId !== source.stripeSubscriptionId || snapshot.customerId !== source.stripeCustomerId) throw new PaymentError("quote_expired");
  if (snapshot.sourceRecordedValidTo !== undefined && snapshot.sourceRecordedValidTo !== source.validTo) throw new PaymentError("quote_expired");
  const stripe = getStripe();
  const returnUrl = (orderId: string) => `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(orderId)}`;
  if (quoted.upgradeOrder?.status === "paid") return { order: quoted.upgradeOrder, checkoutUrl: returnUrl(quoted.upgradeOrder.id) };
  // An expired or completed Checkout can still be locally pending after a
  // missed webhook. Reuse the verified webhook path before reserving upgrade.
  await reconcilePendingStripeCategoryCheckouts(userId);
  // A lost response is recovered from the existing subscription's invoice before
  // retrying the same idempotent update. Never create a second proration invoice.
  let invoice: Stripe.Invoice | null = null;
  const existing = quoted.upgradeOrder;
  if (existing) {
    if (existing.status !== "pending") throw new PaymentError("quote_expired");
    if (existing.stripeInvoiceId) invoice = await stripe.invoices.retrieve(existing.stripeInvoiceId);
    else {
      const remote = await stripe.subscriptions.retrieve(snapshot.subscriptionId, { expand: ["latest_invoice"] });
      const latest = typeof remote.latest_invoice === "string" ? await stripe.invoices.retrieve(remote.latest_invoice) : remote.latest_invoice;
      if (latest?.billing_reason === "subscription_update" && latest.created >= Math.floor(Date.parse(existing.createdAt) / 1000)) invoice = latest;
    }
  }
  if (!invoice) {
    if (Date.parse(quoted.quote.expiresAt) <= Date.now()) throw new PaymentError("quote_expired");
    const preview = await previewStripeUpgrade({ subscriptionId: snapshot.subscriptionId, customerId: snapshot.customerId, sourcePriceId: snapshot.sourcePriceId,
      sourceValidTo: source.validTo, price, prorationDate: snapshot.prorationDate, verifiedLegacyCheckout: snapshot.sourceRecordedValidTo !== undefined, sourceVoidedUpgradeInvoiceId: snapshot.sourceVoidedUpgradeInvoiceId });
    // Persisted Quotes are hydrated from PostgreSQL JSONB, which can reorder
    // object keys. Compare every value strictly without depending on key order.
    if (!isDeepStrictEqual(preview, snapshot)) throw new PaymentError("quote_expired");
  }
  const pending = await createPendingStripeUpgradeOrderFromQuote(userId, quoted.quote.id);
  const order = await prepareStripeCheckout(userId, pending.order.id, origin, locale);
  if (order.status === "paid") return { order, checkoutUrl: returnUrl(order.id) };
  if (!invoice) {
    const remote = await stripe.subscriptions.update(snapshot.subscriptionId, { items: [{ id: snapshot.itemId, price: price.stripePriceId, quantity: 1 }],
      billing_cycle_anchor: "unchanged", proration_date: snapshot.prorationDate, proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete", expand: ["latest_invoice"] },
    { idempotencyKey: "learning-guide-prorated-upgrade-" + order.id });
    invoice = typeof remote.latest_invoice === "string" ? await stripe.invoices.retrieve(remote.latest_invoice) : remote.latest_invoice;
    if (!invoice) throw new PaymentError("payment_unavailable", 503);
  }
  validateInvoice(invoice, snapshot);
  const attached = await attachStripeUpgradeInvoice(userId, order.id, invoice.id, invoice.livemode);
  await reconcileStripeUpgradeInvoice({ id: `upgrade-invoice:${invoice.id}:${invoice.status}`, type: "upgrade.invoice.retrieved" }, invoice);
  if (invoice.status === "paid") return { order: { ...attached, status: "paid" as const }, checkoutUrl: returnUrl(order.id) };
  if (invoice.status !== "open" || !invoice.hosted_invoice_url) throw new PaymentError("quote_expired");
  return { order: attached, checkoutUrl: invoice.hosted_invoice_url };
}
