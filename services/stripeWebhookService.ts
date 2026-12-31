import { processLegacyStripeEvent } from "./stripeLegacyWebhookService";
import type Stripe from "stripe";
import { applyVerifiedStripeEvent, isLegacyStripeSubscription, isSnapshotStripeCheckout, readProductData, stripeCategoryOwner } from "./productStore";
import { getStripe } from "./stripeClient";
import { readStripeBillingPeriod } from "./stripePrices";
import { reconcileStripeUpgradeInvoice } from "./stripeUpgradePayment";
import { backofficeOrderIntegrationEnabled } from "./runtimeConfig";
import { reconcileStripeCheckout, reconcileStripeCheckoutAttempt } from "./stripeCheckoutPayment";
import { reconcileStripeRefund } from "./stripeRefundPayment";
import { closeUpgradesAfterSecondCategory } from "./orderPaymentService";
import { webhookEnvironment, type CheckWebhookEnvironment, type WebhookTrace } from "./stripeWebhookEnvironment";
import { rememberPaymentEvent } from "./paymentDiscovery";

const identifier = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;
const iso = (value: number | null | undefined) => value ? new Date(value * 1000).toISOString() : undefined;

// Only the initial, already fulfilled purchase can omit Checkout recovery. The invoice
// still goes through its own reconciliation, including refunds and duplicate handling.
async function alreadyFulfilled(session: Stripe.Checkout.Session, subscription: Stripe.Subscription, invoice: Stripe.Invoice) {
  const meta = session.metadata, line = invoice.lines?.data?.[0];
  const customer = identifier(subscription.customer);
  if (invoice.billing_reason !== "subscription_create" || invoice.status !== "paid" || invoice.currency !== "usd"
    || session.mode !== "subscription" || session.status !== "complete" || session.payment_status !== "paid"
    || !meta?.orderId || meta.app !== "learning_guide" || subscription.metadata.orderId !== meta.orderId
    || !customer || identifier(session.customer) !== customer || identifier(invoice.customer) !== customer
    || identifier(session.subscription) !== subscription.id || identifier(session.invoice) !== invoice.id
    || subscription.status !== "active" || subscription.items.has_more || subscription.items.data.length !== 1
    || !line || invoice.lines.has_more || invoice.lines.data.length !== 1) return false;
  const data = await readProductData();
  const order = data.orders.find(item => item.id === meta.orderId);
  const price = order?.price?.stripePriceId;
  if (!order || order.paymentMode !== "stripe" || order.status !== "paid" || !price
    || order.userId !== meta.userId || order.planId !== meta.planId || order.quoteId !== meta.quoteId
    || order.stripeCheckoutSessionId !== session.id || order.stripeSubscriptionId !== subscription.id
    || order.stripeInvoiceId && order.stripeInvoiceId !== invoice.id
    || order.currency !== invoice.currency || session.currency !== order.currency
    || session.amount_total !== order.amountMinor || invoice.amount_paid !== order.amountMinor
    || line.pricing?.price_details?.price !== price || subscription.items.data[0].price.id !== price
    || !line.period?.start || !line.period.end || order.servicePeriodStart !== iso(line.period.start) || order.servicePeriodEnd !== iso(line.period.end)
    || order.stripeEnvironment && order.stripeEnvironment !== meta.environment) return false;
  if (order.kind === "upgrade") {
    if (!order.upgradeCredit || order.upgradeCancellation?.state !== "completed" || order.stripeInvoiceId !== invoice.id
      || meta.kind !== "upgrade_credit" || meta.source_order_id !== order.upgradeCredit.sourceOrderId
      || meta.source_subscription_id !== order.upgradeCredit.sourceStripeSubscriptionId
      || order.upgradeCredit.customerId !== customer || session.total_details?.amount_discount !== order.upgradeCredit.creditMinor
      || invoice.total_discount_amounts?.reduce((sum, discount) => sum + discount.amount, 0) !== order.upgradeCredit.creditMinor) return false;
  } else if (order.kind !== "purchase" || meta.kind !== "purchase") return false;
  const local = data.subscriptions.find(item => item.stripeSubscriptionId === subscription.id);
  return Boolean(local && local.userId === order.userId && local.planId === order.planId && local.stripeCustomerId === customer
    && local.state === "active" && !local.supersededBy && !local.terminatedByRefundOrderId
    && data.entitlements.some(item => item.sourceOrderId === order.id && item.subscriptionId === local.id
      && item.userId === order.userId && item.state === "active"));
}

async function closeStaleUpgrades(categoryBuyerId: string | undefined) {
  if (categoryBuyerId && !await closeUpgradesAfterSecondCategory(categoryBuyerId)) throw new Error("Pending upgrade payment could not be closed yet.");
}

async function reconcileCheckout(event: { id: string; type: string; created?: number }, sessionId: string, check: CheckWebhookEnvironment, initialInvoice?: Stripe.Invoice) {
  const result = await reconcileStripeCheckout(event, sessionId, check, initialInvoice);
  if (!("categoryBuyerId" in result)) return result;
  const { categoryBuyerId, ...response } = result;
  await closeStaleUpgrades(categoryBuyerId);
  return response;
}

async function processLegacyPayment(event: Stripe.Event, subscriptionId?: string) {
  const result = await processLegacyStripeEvent(event);
  if (subscriptionId) await closeStaleUpgrades(await stripeCategoryOwner(subscriptionId));
  return result;
}

export async function processStripeWebhook(rawBody: string, signature: string, trace?: WebhookTrace) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) throw new Error("Webhook unavailable.");
  const stripe = getStripe();
  const event = stripe.webhooks.constructEvent(rawBody, signature, secret);
  if (trace) Object.assign(trace, { eventId: event.id, eventType: event.type });
  if (process.env.STRIPE_SANDBOX === "1" && event.livemode) throw new Error("Live events are not allowed in this sandbox.");
  try { return await dispatchVerifiedEvent(event, trace); }
  catch (error) {
    // Keep the retryable HTTP response even when a local recovery task could be persisted.
    await rememberPaymentEvent(event);
    throw error;
  }
}

async function dispatchVerifiedEvent(event: Stripe.Event, trace?: WebhookTrace) {
  const stripe = getStripe();
  // Reset Sandbox objects remain quarantined when old events are delivered after local cleanup.
  let localSnapshot;
  if (!event.livemode && process.env.APP_ENV === "DEV" && process.env.STORAGE_BACKEND === "local" && process.env.STRIPE_SANDBOX === "1") {
    localSnapshot = await readProductData();
    const references = localSnapshot.stripeResetReferences;
    if (references) {
      const resetIds = new Set([...references.sessions, ...references.subscriptions, ...references.invoices]);
      const item = event.data.object as unknown as { id: string; subscription?: string | { id: string }; parent?: { subscription_details?: { subscription?: string | { id: string } } } };
      if ([item.id, identifier(item.subscription), identifier(item.parent?.subscription_details?.subscription)].some(id => id && resetIds.has(id))) return { ignored: true, reset: true };
    }
  }
  const refund = ["charge.refunded", "charge.refund.updated", "refund.created", "refund.updated", "refund.failed"].includes(event.type);
  // In the manual workflow the Dashboard is the refund authority.
  if (refund && backofficeOrderIntegrationEnabled()) return { ignored: true, manualRefundConfirmation: true };
  if (!refund && !/^(checkout\.session\.|invoice\.|payment_intent\.|customer\.subscription\.)/.test(event.type)) return { ignored: true };
  const route = webhookEnvironment(localSnapshot, trace);
  const ignored = await route.check(event.data.object);
  if (ignored) return ignored;
  const object = event.data.object as unknown as { metadata?: Record<string, string> };
  if (event.type === "payment_intent.processing" || event.type === "payment_intent.payment_failed") return reconcileStripeCheckoutAttempt(event, route.check);
  if (refund) return reconcileStripeRefund(event, route.check);
  if (event.type.startsWith("checkout.session.") && object.metadata?.app !== "learning_guide" && !await isSnapshotStripeCheckout((event.data.object as Stripe.Checkout.Session).id)) {
    const session = event.data.object as Stripe.Checkout.Session;
    return processLegacyPayment(event, session.payment_status === "paid" ? identifier(session.subscription) : undefined);
  }
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed", "checkout.session.expired"].includes(event.type)) return reconcileCheckout(event, (event.data.object as Stripe.Checkout.Session).id, route.check);
  if (["invoice.paid", "invoice.payment_failed", "invoice.voided"].includes(event.type)) {
    const incoming = event.data.object as Stripe.Invoice;
    const incomingSubscription = identifier(incoming.parent?.subscription_details?.subscription) || identifier((incoming as unknown as { subscription?: string }).subscription);
    if (incomingSubscription && await isLegacyStripeSubscription(incomingSubscription)) return processLegacyPayment(event, event.type === "invoice.paid" ? incomingSubscription : undefined);
    let invoice: Stripe.Invoice;
    try {
      invoice = await stripe.invoices.retrieve((event.data.object as Stripe.Invoice).id);
    } catch {
      // An unclassified failure without a local subscription does not identify a Portal renewal.
      if (event.type === "invoice.payment_failed" && !incoming.billing_reason && incoming.metadata?.app !== "learning_guide") {
        const data = await readProductData();
        if (!incomingSubscription || ![...data.subscriptions, ...data.orders].some(item => item.stripeSubscriptionId === incomingSubscription)) {
          return { ignored: true };
        }
      }
      throw new Error("Invoice is not available yet.");
    }
    if (invoice.id !== incoming.id) throw new Error("Invoice identity mismatch.");
    const foreignInvoice = await route.check(invoice);
    if (foreignInvoice) return foreignInvoice;
    const upgraded = await reconcileStripeUpgradeInvoice(event, invoice);
    if (upgraded) return upgraded;
    if (event.type === "invoice.voided") return { ignored: true };
    const legacy = invoice as unknown as { subscription?: string | { id: string }; payment_intent?: string | { id: string } };
    const subscriptionId = identifier(invoice.parent?.subscription_details?.subscription) || identifier(legacy.subscription);
    if (!subscriptionId) return { ignored: true };
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    if (subscription.id !== subscriptionId) throw new Error("Subscription identity mismatch.");
    const foreignSubscription = subscription.metadata.app === "learning_guide" ? await route.check(subscription) : await route.subscription(subscription);
    if (foreignSubscription) return foreignSubscription;
    if (subscription.metadata.app !== "learning_guide") return processLegacyPayment(event, invoice.status === "paid" ? subscriptionId : undefined);
    if (invoice.status === "paid" && invoice.billing_reason !== "subscription_create" && invoice.billing_reason !== "subscription_cycle") {
      throw new Error("Invoice payment unverified.");
    }
    let paymentIntentId = identifier(legacy.payment_intent);
    if (!paymentIntentId && invoice.status === "paid") {
      const payments = await stripe.invoicePayments.list({ invoice: invoice.id, status: "paid", limit: 2 });
      const row = payments.data[0];
      if (!payments.has_more && payments.data.length === 1 && row.status === "paid" && identifier(row.invoice) === invoice.id
        && row.amount_paid === invoice.amount_paid && row.currency === invoice.currency) paymentIntentId = identifier(row.payment.payment_intent);
    }
    if (invoice.status === "paid" && invoice.billing_reason === "subscription_cycle"
      && (!paymentIntentId || invoice.amount_paid <= 0 || invoice.collection_method === "send_invoice"
        || invoice.amount_due != null && invoice.amount_due !== invoice.amount_paid)) throw new Error("Invoice payment unverified.");
    // An invoice can arrive before Checkout: reconcile the trusted Checkout first.
    const sessions = await stripe.checkout.sessions.list({ subscription: subscriptionId, limit: 1 });
    if (!sessions.data[0]) throw new Error("Checkout not available yet.");
    const foreignCheckout = await route.check(sessions.data[0]);
    if (foreignCheckout) return foreignCheckout;
    const session = sessions.data[0];
    if (invoice.currency !== "usd" && invoice.status === "paid" && invoice.billing_reason === "subscription_create"
      && !sessions.has_more && session.metadata?.orderId && session.payment_status === "paid" && paymentIntentId) {
      const resolved = (await readProductData()).orders.find(order => order.id === session.metadata?.orderId);
      const facts = resolved?.reconciliation;
      if (resolved?.historicalResolution && facts?.paymentConfirmed && resolved.stripeCheckoutSessionId === session.id
        && resolved.userId === session.metadata.userId && resolved.planId === session.metadata.planId
        && resolved.quoteId === session.metadata.quoteId && identifier(session.subscription) === subscriptionId
        && facts.actualSubscriptionId === subscriptionId && facts.actualCustomerId === identifier(subscription.customer)
        && facts.actualCustomerId === identifier(invoice.customer) && facts.actualCustomerId === identifier(session.customer)
        && facts.actualInvoiceId === invoice.id && identifier(session.invoice) === invoice.id
        && facts.actualPaymentIntentId === paymentIntentId && facts.actualCurrency === invoice.currency
        && session.currency === invoice.currency && facts.actualAmountMinor === invoice.amount_paid
        && session.amount_total === invoice.amount_paid) return { duplicate: true };
    }
    if (invoice.currency !== "usd" || identifier(session.subscription) !== subscriptionId
      || invoice.customer && identifier(invoice.customer) !== identifier(subscription.customer)) throw new Error("Invoice identity mismatch.");
    if (invoice.billing_reason === "subscription_create" && invoice.status === "paid" && session.metadata?.kind !== "trial_activation"
      && (session.invoice && identifier(session.invoice) !== invoice.id || session.amount_total !== invoice.amount_paid)) {
      throw new Error("Initial invoice identity mismatch.");
    }
    const settled = event.type === "invoice.paid" && !sessions.has_more && await alreadyFulfilled(session, subscription, invoice);
    if (!settled) {
      const initial = invoice.billing_reason === "subscription_create" && invoice.status === "paid" && session.metadata?.kind !== "trial_activation";
      const checkout = await reconcileCheckout({ id: "checkout:" + session.id, type: "checkout.session.completed" }, session.id, route.check, initial ? invoice : undefined);
      if ("reason" in checkout && checkout.reason === "different_environment") return checkout;
    }
    console.info(JSON.stringify({ type: "payment.invoice_review", checkoutRecovered: !settled }));
    const item = subscription.items.data[0];
    const matches = invoice.lines.data.filter(line => line.pricing?.price_details?.price === item?.price.id);
    const line = matches[0] || invoice.lines.data[0];
    if (!line || invoice.lines.has_more) throw new Error("Invoice period unavailable.");
    const invoicePrice = matches.length === 1 && subscription.items.data.length === 1 && !subscription.items.has_more && item.price.recurring
      ? { id: item.price.id, billingPeriod: readStripeBillingPeriod(item.price) } : undefined;
    const result = await applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "invoice", subscriptionId, invoiceId: invoice.id, invoicePrice,
      customerId: identifier(subscription.customer),
      amountMinor: invoice.amount_paid, amountDueMinor: invoice.amount_due, currency: invoice.currency, status: invoice.status || undefined, billingReason: invoice.billing_reason,
      paidAt: iso(invoice.status_transitions?.paid_at ?? undefined),
      subscriptionStatus: subscription.status, cancelAtPeriodEnd: subscription.cancel_at_period_end,
      paymentIntentId, periodStart: iso(line.period.start), periodEnd: iso(line.period.end) });
    if (invoice.status === "paid") await closeStaleUpgrades(await stripeCategoryOwner(subscriptionId));
    return result;
  }
  if (["customer.subscription.pending_update_applied", "customer.subscription.pending_update_expired"].includes(event.type)) {
    const subscription = await stripe.subscriptions.retrieve((event.data.object as Stripe.Subscription).id);
    const foreign = await route.subscription(subscription);
    if (foreign) return foreign;
    const invoiceId = identifier(subscription.latest_invoice);
    if (!invoiceId) return { ignored: true };
    const invoice = await stripe.invoices.retrieve(invoiceId);
    const foreignInvoice = await route.check(invoice);
    if (foreignInvoice) return foreignInvoice;
    return await reconcileStripeUpgradeInvoice(event, invoice) || { ignored: true };
  }
  if (["customer.subscription.updated", "customer.subscription.deleted"].includes(event.type)) {
    const subscription = await stripe.subscriptions.retrieve((event.data.object as Stripe.Subscription).id);
    const foreign = await route.subscription(subscription);
    if (foreign) return foreign;
    if (subscription.metadata.app !== "learning_guide") return processLegacyStripeEvent(event);
    return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "subscription", subscriptionId: subscription.id, status: subscription.status, cancelAtPeriodEnd: subscription.cancel_at_period_end });
  }
  return { ignored: true };
}
