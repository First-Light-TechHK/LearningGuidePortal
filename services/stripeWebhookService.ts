import { processLegacyStripeEvent } from "./stripeLegacyWebhookService";
import type Stripe from "stripe";
import { applyVerifiedStripeEvent, isLegacyStripeSubscription, isSnapshotStripeCheckout, readProductData, stripeCategoryOwner } from "./productStore";
import { getStripe } from "./stripeClient";
import { reconcileStripeUpgradeInvoice } from "./stripeUpgradePayment";
import { backofficeOrderIntegrationEnabled } from "./runtimeConfig";
import { reconcileStripeCheckout, reconcileStripeCheckoutAttempt } from "./stripeCheckoutPayment";
import { reconcileStripeRefund } from "./stripeRefundPayment";
import { closeUpgradesAfterSecondCategory } from "./orderPaymentService";
import { webhookEnvironment, type CheckWebhookEnvironment } from "./stripeWebhookEnvironment";

const identifier = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;
const iso = (value: number | null | undefined) => value ? new Date(value * 1000).toISOString() : undefined;

async function closeStaleUpgrades(categoryBuyerId: string | undefined) {
  if (categoryBuyerId && !await closeUpgradesAfterSecondCategory(categoryBuyerId)) throw new Error("Pending upgrade payment could not be closed yet.");
}

async function reconcileCheckout(event: { id: string; type: string; created?: number }, sessionId: string, check: CheckWebhookEnvironment) {
  const result = await reconcileStripeCheckout(event, sessionId, check);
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

export async function processStripeWebhook(rawBody: string, signature: string) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret) throw new Error("Webhook unavailable.");
  const stripe = getStripe();
  const event = stripe.webhooks.constructEvent(rawBody, signature, secret);
  if (process.env.STRIPE_SANDBOX === "1" && event.livemode) throw new Error("Live events are not allowed in this sandbox.");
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
  const route = webhookEnvironment(event, localSnapshot);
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
    const foreignInvoice = await route.check(invoice);
    if (foreignInvoice) return foreignInvoice;
    const upgraded = await reconcileStripeUpgradeInvoice(event, invoice);
    if (upgraded) return upgraded;
    if (event.type === "invoice.voided") return { ignored: true };
    const legacy = invoice as unknown as { subscription?: string | { id: string }; payment_intent?: string | { id: string } };
    const subscriptionId = identifier(invoice.parent?.subscription_details?.subscription) || identifier(legacy.subscription);
    if (!subscriptionId) return { ignored: true };
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const foreignSubscription = subscription.metadata.app === "learning_guide" ? await route.check(subscription) : await route.subscription(subscription);
    if (foreignSubscription) return foreignSubscription;
    if (subscription.metadata.app !== "learning_guide") return processLegacyPayment(event, invoice.status === "paid" ? subscriptionId : undefined);
    // An invoice can arrive before Checkout: reconcile the trusted Checkout first.
    const sessions = await stripe.checkout.sessions.list({ subscription: subscriptionId, limit: 1 });
    if (!sessions.data[0]) throw new Error("Checkout not available yet.");
    const foreignCheckout = await route.check(sessions.data[0]);
    if (foreignCheckout) return foreignCheckout;
    const checkout = await reconcileCheckout({ id: "checkout:" + sessions.data[0].id, type: "checkout.session.completed" }, sessions.data[0].id, route.check);
    if ("reason" in checkout && checkout.reason === "different_environment") return checkout;
    if (invoice.currency !== "usd") throw new Error("Invoice currency mismatch.");
    const line = invoice.lines.data.find(item => item.pricing?.price_details?.price === subscription.items.data[0]?.price.id) || invoice.lines.data[0];
    if (!line || invoice.lines.has_more) throw new Error("Invoice period unavailable.");
    const paymentIntentId = identifier(legacy.payment_intent) || (invoice.status === "paid" ? (await stripe.invoicePayments.list({ invoice: invoice.id, status: "paid", limit: 10 })).data
      .map(item => identifier(item.payment.payment_intent)).find(Boolean) : undefined);
    const result = await applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "invoice", subscriptionId, invoiceId: invoice.id,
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
