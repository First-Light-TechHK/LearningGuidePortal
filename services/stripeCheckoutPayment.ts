import type Stripe from "stripe";
import type { CheckoutPaymentAttempt } from "@/contracts/payment";
import { applyVerifiedStripeEvent, stripeOrderContext, assertStripeUpgradeAllowed, listPendingStripeCategoryCheckouts } from "./productStore";
import { getStripe, isUsdCheckout } from "./stripeClient";
import { assertStripeEnvironment } from "./stripeSandboxEnvironment";
import { assertPurchasedPeriod } from "./stripePrices";
import type { CheckWebhookEnvironment } from "./stripeWebhookEnvironment";
import { reconcileCreditUpgradeCheckout } from "./stripeCreditUpgradePayment";

const identifier = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;
const iso = (value: number | null | undefined) => value ? new Date(value * 1000).toISOString() : undefined;

export async function reconcileStripeCheckoutAttempt(event: Stripe.PaymentIntentPaymentFailedEvent | Stripe.PaymentIntentProcessingEvent, check: CheckWebhookEnvironment) {
  const stripe = getStripe();
  const incoming = event.data.object;
  const { data: sessions } = await stripe.checkout.sessions.list({ payment_intent: incoming.id, limit: 2 });
  const candidates = sessions.filter(session => session.metadata?.app === "learning_guide" && session.mode === "subscription");
  if (candidates.length === 0) return { ignored: true };
  if (candidates.length !== 1) throw new Error("Ambiguous Checkout payment attempt.");
  const candidate = candidates[0];
  const foreign = await check(candidate);
  if (foreign) return foreign;
  const orderId = candidate.metadata?.orderId;
  if (!orderId) return { ignored: true };
  const context = await stripeOrderContext(orderId);
  if (!context) throw new Error("Checkout order is not available yet.");
  const { order } = context;
  if (order.kind === "trial_activation" || order.kind === "upgrade" || !order.amountMinor || order.status !== "pending") return { ignored: true };
  const [session, intent] = await Promise.all([
    stripe.checkout.sessions.retrieve(candidate.id, { expand: ["line_items"] }),
    stripe.paymentIntents.retrieve(incoming.id),
  ]);
  const ignored = await check(session) || await check(intent);
  if (ignored) return ignored;
  const metadata = session.metadata;
  const line = session.line_items?.data[0];
  const sessionIntent = identifier(session.payment_intent);
  if (session.id !== order.stripeCheckoutSessionId || metadata?.app !== "learning_guide" || metadata.orderId !== order.id
    || metadata.userId !== order.userId || metadata.quoteId !== order.quoteId || metadata.planId !== order.planId
    || session.mode !== "subscription" || (sessionIntent && sessionIntent !== intent.id)
    || session.currency !== order.currency || session.amount_total !== order.amountMinor
    || intent.id !== incoming.id || intent.livemode !== event.livemode || session.livemode !== event.livemode
    || intent.currency !== order.currency || intent.amount !== order.amountMinor
    || !order.price || session.line_items?.has_more || session.line_items?.data.length !== 1
    || line?.quantity !== 1 || line.price?.id !== order.price.stripePriceId) throw new Error("Checkout payment attempt mismatch.");
  if (session.status === "expired") return { ignored: true };
  const previousIntentId = order.checkoutPaymentAttempt?.paymentIntentId;
  if (!sessionIntent && previousIntentId && previousIntentId !== intent.id) {
    const previous = await stripe.paymentIntents.retrieve(previousIntentId);
    if (intent.created <= previous.created) return { ignored: true };
  }

  const attemptedAt = new Date(event.created * 1000).toISOString();
  let attempt: Omit<CheckoutPaymentAttempt, "eventId">;
  if (event.type === "payment_intent.payment_failed") {
    const error = intent.last_payment_error;
    const charge = identifier(incoming.latest_charge);
    if (intent.status !== "requires_payment_method" || !error || session.payment_status === "paid"
      || (charge && charge !== identifier(intent.latest_charge))) return { ignored: true };
    const failureReason = error.decline_code === "insufficient_funds" ? "insufficient_funds"
      : error.code === "card_declined" ? "card_declined" : "payment_failed";
    attempt = { state: "failed", attemptedAt, paymentIntentId: intent.id, failureReason, canRetry: session.status === "open" && isUsdCheckout(session) };
  } else {
    if (intent.status !== "processing" && intent.status !== "succeeded") return { ignored: true };
    attempt = { state: intent.status === "succeeded" ? "synchronising" : "processing", attemptedAt, paymentIntentId: intent.id, canRetry: false };
  }
  return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "checkout_attempt", orderId: order.id, sessionId: session.id,
    checkoutAttempt: attempt, previousCheckoutAttemptId: order.checkoutPaymentAttempt?.eventId });
}

type CheckoutEvent = { id: string; type: string; created?: number };

export async function retrieveCheckoutForFulfilment(sessionId: string) {
  const started = performance.now();
  const session = await getStripe().checkout.sessions.retrieve(sessionId, { expand: ["line_items", "subscription", "invoice"] });
  if (session.id !== sessionId) throw new Error("Checkout identity mismatch.");
  console.info(JSON.stringify({ type: "payment.checkout_retrieved", durationMs: Math.round(performance.now() - started) }));
  return session;
}

export async function reconcileStripeCheckout(event: CheckoutEvent, sessionId: string, check?: CheckWebhookEnvironment, initialInvoice?: Stripe.Invoice) {
  const session = await retrieveCheckoutForFulfilment(sessionId);
  // Invoice may arrive before the Checkout retrieval includes its initial invoice.
  if (initialInvoice) {
    if (session.invoice && identifier(session.invoice) !== initialInvoice.id) throw new Error("Initial invoice identity mismatch.");
    return reconcileRetrievedCheckout(event, { ...session, invoice: initialInvoice }, check);
  }
  return reconcileRetrievedCheckout(event, session, check);
}

// Only reuse a fresh server-side retrieval, never a browser or webhook payload.
export async function reconcileRetrievedCheckout(event: CheckoutEvent, session: Stripe.Checkout.Session, check?: CheckWebhookEnvironment) {
  const stripe = getStripe();
  const sessionId = session.id;
  if (check) {
    const ignored = await check(session);
    if (ignored) return ignored;
  } else assertStripeEnvironment(session);
  if (session.metadata?.app !== "learning_guide") return { ignored: true };
  const context = await stripeOrderContext(session.metadata.orderId);
  if (!context) throw new Error("Order is not available yet.");
  if (context.order.historicalResolution && context.order.stripeCheckoutSessionId === session.id) return { duplicate: true };
  if (session.status === "expired" && session.payment_status === "paid") throw new Error("Checkout status mismatch.");
  if (session.payment_status === "paid" && session.presentment_details
    && (session.presentment_details.presentment_currency !== context.order.currency
      || session.presentment_details.presentment_amount !== session.amount_total)) throw new Error("Checkout presentment mismatch.");
  if (context.order.upgradeCredit) return reconcileCreditUpgradeCheckout(event, session, context.order);
  const { order } = context;
  if (session.metadata.userId !== order.userId || session.metadata.quoteId !== order.quoteId || session.metadata.planId !== order.planId
    || (order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== session.id)) throw new Error("Checkout identity mismatch.");
  if (session.status === "expired" || event.type === "checkout.session.async_payment_failed" && session.payment_status !== "paid") {
    const paymentIntentId = identifier(session.payment_intent) || order.checkoutPaymentAttempt?.paymentIntentId;
    if (session.status !== "expired" && paymentIntentId) {
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      if (["processing", "succeeded", "requires_capture"].includes(intent.status)) return { pending: true };
    }
    return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "failed_checkout", orderId: order.id, sessionId: session.id,
      status: session.status === "expired" ? "expired" : "failed", attemptedAt: iso(event.created), paymentIntentId,
      previousCheckoutAttemptId: order.checkoutPaymentAttempt?.eventId });
  }
  const upgrade = order.kind === "upgrade";
  if (session.status === "complete" && session.payment_status === "unpaid") {
    await applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "processing_checkout", orderId: order.id, attemptedAt: iso(event.created) });
    return { pending: true };
  }
  if (session.status !== "complete") return { pending: true };
  if (session.payment_status !== "paid" && !(order.kind === "trial_activation" && order.amountMinor === 0 && session.payment_status === "no_payment_required")) {
    throw new Error("Checkout payment status mismatch.");
  }
  if (!order.price || session.currency !== order.currency || session.amount_total !== order.amountMinor) throw new Error("Checkout amount mismatch.");
  const lines = session.line_items;
  if (!lines || lines.has_more || lines.data.length !== 1 || lines.data[0].quantity !== 1) throw new Error("Checkout items mismatch.");
  if (order.status === "refunded" && order.refundConfirmedAt && order.kind === "purchase"
    && order.stripeCheckoutSessionId === session.id && order.stripeSubscriptionId && order.stripeSubscriptionId === identifier(session.subscription)
    && session.mode === "subscription" && session.payment_status === "paid" && lines.data[0].price?.id === order.price.stripePriceId
    && (!order.stripeInvoiceId || order.stripeInvoiceId === identifier(session.invoice))) {
    return { duplicate: true };
  }
  let subscription: Stripe.Subscription;
  if (upgrade) {
    if (order.upgradePrice && (lines.data[0].price?.id !== order.upgradePrice.stripePriceId || order.amountMinor !== order.upgradePrice.amountMinor)) throw new Error("Upgrade price mismatch.");
    if (session.mode !== "payment" || session.payment_status !== "paid" || !context.source?.stripeSubscriptionId) throw new Error("Invalid upgrade payment.");
    await assertStripeUpgradeAllowed(order.id);
    subscription = await stripe.subscriptions.retrieve(context.source.stripeSubscriptionId);
    assertStripeEnvironment(subscription);
    if (identifier(subscription.customer) !== context.source.stripeCustomerId || subscription.items.data.length !== 1) throw new Error("Upgrade subscription mismatch.");
    // Keep the existing renewal anchor; Checkout collects only the price difference.
    if (subscription.items.data[0].price.id !== order.price.stripePriceId) {
      subscription = await stripe.subscriptions.update(subscription.id, { items: [{ id: subscription.items.data[0].id, price: order.price.stripePriceId }], proration_behavior: "none" }, { idempotencyKey: "learning-guide-upgrade-subscription-" + order.id });
    }
  } else {
    if (session.mode !== "subscription" || lines.data[0].price?.id !== order.price.stripePriceId) throw new Error("Checkout price mismatch.");
    const subscriptionId = identifier(session.subscription);
    if (!subscriptionId) throw new Error("Checkout subscription missing.");
    const expanded = typeof session.subscription === "string" ? null : session.subscription;
    if (expanded) assertStripeEnvironment(expanded);
    const item = expanded?.items?.data?.[0];
    subscription = expanded?.customer && expanded.status && !expanded.items?.has_more && item?.price?.id
      && item.current_period_start && item.current_period_end ? expanded : await stripe.subscriptions.retrieve(subscriptionId);
    if (subscription.id !== subscriptionId) throw new Error("Checkout subscription identity mismatch.");
  }
  assertStripeEnvironment(subscription);
  if (subscription.items.has_more || subscription.items.data.length !== 1) throw new Error("Unexpected subscription items.");
  const item = subscription.items.data[0];
  if (!upgrade && order.status !== "paid") assertPurchasedPeriod(item.price, order.price);
  if (order.kind === "purchase" && order.status === "pending" &&
    (identifier(subscription.customer) !== identifier(session.customer) || !identifier(subscription.customer)
      || item.price.id !== order.price.stripePriceId || subscription.status !== "active")) {
    throw new Error("Checkout subscription mismatch.");
  }
  let periodStart = iso(item.current_period_start);
  let periodEnd = iso(order.kind === "trial_activation" ? subscription.trial_end : item.current_period_end);
  let paidAt = iso(event.created);
  if (!upgrade && order.kind !== "trial_activation" && session.invoice) {
    const expanded = typeof session.invoice === "string" ? null : session.invoice;
    if (expanded) assertStripeEnvironment(expanded);
    const invoiceId = identifier(session.invoice)!;
    const complete = expanded?.lines?.data?.length && !expanded.lines.has_more &&
      expanded.lines.data.every(line => line.pricing?.price_details?.price && line.period?.start && line.period.end);
    const initialInvoice = expanded && complete ? expanded : await stripe.invoices.retrieve(invoiceId);
    if (initialInvoice.id !== invoiceId
      || (initialInvoice.customer && identifier(initialInvoice.customer) !== identifier(subscription.customer))
      || (initialInvoice.parent?.subscription_details?.subscription && identifier(initialInvoice.parent.subscription_details.subscription) !== subscription.id)
      || (initialInvoice.currency && initialInvoice.currency !== order.currency)
      || (initialInvoice.status && initialInvoice.status !== "paid")
      || (initialInvoice.amount_paid != null && initialInvoice.amount_paid !== order.amountMinor)) throw new Error("Initial invoice identity mismatch.");
    if (initialInvoice !== expanded) assertStripeEnvironment(initialInvoice);
    const matches = initialInvoice.lines.data.filter(item => item.pricing?.price_details?.price === order.price!.stripePriceId);
    if (order.price.billingPeriod && matches.length !== 1) throw new Error("Initial invoice price mismatch.");
    const line = matches[0];
    if (!line || initialInvoice.lines.has_more || !line.period?.start || !(line.period.end > line.period.start)) throw new Error("Initial invoice period unavailable.");
    periodStart = iso(line.period.start);
    periodEnd = iso(line.period.end);
    paidAt = iso(initialInvoice.status_transitions?.paid_at) ?? paidAt;
  }
  if (order.status !== "paid" && (!periodStart || !periodEnd || Date.parse(periodEnd) <= Date.parse(periodStart))) throw new Error("Checkout period unavailable.");
  const started = performance.now();
  const result = await applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "checkout", orderId: order.id, sessionId: session.id,
    subscriptionId: subscription.id, customerId: identifier(subscription.customer), paymentIntentId: identifier(session.payment_intent),
    trial: order.kind === "trial_activation", subscriptionStatus: subscription.status, cancelAtPeriodEnd: subscription.cancel_at_period_end,
    periodStart, periodEnd, paidAt });
  console.info(JSON.stringify({ type: "payment.checkout_committed", source: event.type, durationMs: Math.round(performance.now() - started) }));
  return context.plan?.scope === "category" && order.kind === "purchase"
    ? { ...result, categoryBuyerId: order.userId } : result;
}

// Refresh only the signed-in user's recorded Checkouts. Provider state, rather
// than quote age or a browser cancellation, decides whether a reservation ends.
export async function reconcilePendingStripeCategoryCheckouts(userId: string) {
  for (const order of await listPendingStripeCategoryCheckouts(userId)) {
    await reconcileStripeCheckout({ id: `checkout-retrieved:${order.stripeCheckoutSessionId}`, type: "checkout.session.retrieved" }, order.stripeCheckoutSessionId!);
  }
}
