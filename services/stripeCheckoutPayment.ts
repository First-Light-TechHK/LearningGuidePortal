import { assertStripeMode, assertStripeReconciliationMode } from "./stripeMode";
import type Stripe from "stripe";
import { checkedPayment } from "./paymentEvidence";
import { readStripeInvoiceFact } from "./stripeInvoicePayment";
import type { CheckoutPaymentAttempt } from "@/contracts/payment";
import { applyVerifiedStripeEvent, stripeOrderContext, assertStripeUpgradeAllowed, listPendingStripeCategoryCheckouts } from "./productStore";
import { getStripe } from "./stripeClient";
import { reconcileCreditUpgradeCheckout } from "./stripeCreditUpgradePayment";

const identifier = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;
const iso = (value: number | null | undefined) => value ? new Date(value * 1000).toISOString() : undefined;

export async function reconcileStripeCheckoutAttempt(event: Stripe.PaymentIntentPaymentFailedEvent | Stripe.PaymentIntentProcessingEvent) {
  const stripe = getStripe();
  const incoming = event.data.object;
  const { data: sessions } = await stripe.checkout.sessions.list({ payment_intent: incoming.id, limit: 2 });
  const candidates = sessions.filter(session => session.metadata?.app === "learning_guide" && session.mode === "subscription");
  if (candidates.length === 0) return { ignored: true };
  if (candidates.length !== 1) throw new Error("Ambiguous Checkout payment attempt.");
  const candidate = candidates[0];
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
  assertStripeMode(event, session, intent);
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
    assertStripeMode(previous);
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
    attempt = { state: "failed", attemptedAt, paymentIntentId: intent.id, failureReason, canRetry: session.status === "open" };
  } else {
    if (intent.status !== "processing" && intent.status !== "succeeded") return { ignored: true };
    attempt = { state: intent.status === "succeeded" ? "synchronising" : "processing", attemptedAt, paymentIntentId: intent.id, canRetry: false };
  }
  return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "checkout_attempt", orderId: order.id, sessionId: session.id,
    checkoutAttempt: attempt, previousCheckoutAttemptId: order.checkoutPaymentAttempt?.eventId });
}

export async function reconcileStripeCheckout(event: { id: string; type: string; created?: number; livemode?: boolean }, sessionId: string, expectedSubscriptionId?: string) {
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["line_items", "subscription"] });
  assertStripeReconciliationMode(event, session);
  if (session.id !== sessionId || (expectedSubscriptionId && identifier(session.subscription) !== expectedSubscriptionId)) {
    throw new Error("Checkout subscription mismatch.");
  }
  if (session.metadata?.app !== "learning_guide") return { ignored: true };
  const context = await stripeOrderContext(session.metadata.orderId);
  if (!context) throw new Error("Order is not available yet.");
  if (context.order.upgradeCredit) return reconcileCreditUpgradeCheckout(event, sessionId, { session, order: context.order });
  const { order } = context;
  if (session.metadata.userId !== order.userId || session.metadata.quoteId !== order.quoteId || session.metadata.planId !== order.planId
    || (order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== session.id)) throw new Error("Checkout identity mismatch.");
  if ((order.status === "refunded" || order.status === "paid" && (order.kind === "upgrade" || order.kind === "trial_activation")) && order.stripeCheckoutSessionId === session.id) {
    return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "checkout", livemode: session.livemode,
      orderId: order.id, sessionId: session.id, subscriptionId: identifier(session.subscription) });
  }
  if (session.status === "expired" || event.type === "checkout.session.async_payment_failed" && session.payment_status !== "paid") {
    const paymentIntentId = identifier(session.payment_intent) || order.checkoutPaymentAttempt?.paymentIntentId;
    if (session.status !== "expired" && paymentIntentId) {
      const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
      assertStripeMode(intent);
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
  if (session.status !== "complete" || !["paid", "no_payment_required"].includes(session.payment_status)) return { pending: true };
  if (!order.price || session.currency !== order.currency || session.amount_total !== order.amountMinor) throw new Error("Checkout amount mismatch.");
  const lines = session.line_items;
  if (!lines || lines.has_more || lines.data.length !== 1 || lines.data[0].quantity !== 1) throw new Error("Checkout items mismatch.");
  let subscription: Stripe.Subscription;
  if (upgrade) {
    if (order.upgradePrice && (lines.data[0].price?.id !== order.upgradePrice.stripePriceId || order.amountMinor !== order.upgradePrice.amountMinor)) throw new Error("Upgrade price mismatch.");
    if (session.mode !== "payment" || session.payment_status !== "paid" || !context.source?.stripeSubscriptionId) throw new Error("Invalid upgrade payment.");
    await assertStripeUpgradeAllowed(order.id);
    subscription = await stripe.subscriptions.retrieve(context.source.stripeSubscriptionId);
    assertStripeMode(subscription);
    if (identifier(subscription.customer) !== context.source.stripeCustomerId || subscription.items.data.length !== 1) throw new Error("Upgrade subscription mismatch.");
    // Keep the existing renewal anchor; Checkout collects only the price difference.
    if (subscription.items.data[0].price.id !== order.price.stripePriceId) {
      subscription = await stripe.subscriptions.update(subscription.id, { items: [{ id: subscription.items.data[0].id, price: order.price.stripePriceId }], proration_behavior: "none" }, { idempotencyKey: "learning-guide-upgrade-subscription-" + order.id });
    }
  } else {
    if (session.mode !== "subscription" || lines.data[0].price?.id !== order.price.stripePriceId) throw new Error("Checkout price mismatch.");
    const subscriptionId = identifier(session.subscription);
    if (!subscriptionId) throw new Error("Checkout subscription missing.");
    subscription = typeof session.subscription === "object" && session.subscription ? session.subscription : await stripe.subscriptions.retrieve(subscriptionId);
    if (subscription.id !== subscriptionId || (session.customer && identifier(subscription.customer) !== identifier(session.customer))) {
      throw new Error("Checkout subscription owner mismatch.");
    }
  }
  assertStripeMode(subscription);
  if (subscription.items.data.length !== 1) throw new Error("Unexpected subscription items.");
  const item = subscription.items.data[0];
  // A delayed trial checkout may already show a paid or renewed current period.
  let periodStart = iso(order.kind === "trial_activation" ? subscription.trial_start ?? item.current_period_start : item.current_period_start);
  let periodEnd = iso(order.kind === "trial_activation" ? subscription.trial_end : item.current_period_end);
  if (order.kind === "trial_activation" && (!periodStart || !periodEnd || Date.parse(periodStart) >= Date.parse(periodEnd))) {
    throw new Error("Trial period unavailable.");
  }
  // Preserve the existing operational order date. Evidence eligibility below
  // exclusively uses the invoice's own paid_at, never this event fallback.
  let paidAt = iso(event.created);
  let paymentFact;
  const invoiceId = identifier(session.invoice);
  if (!upgrade && order.kind !== "trial_activation" && session.invoice) {
    const initialInvoice = typeof session.invoice === "string" ? await stripe.invoices.retrieve(session.invoice) : session.invoice;
    assertStripeMode(initialInvoice);
    const line = initialInvoice.lines.data.find(item => item.pricing?.price_details?.price === order.price!.stripePriceId);
    if (!line || initialInvoice.lines.has_more) throw new Error("Initial invoice period unavailable.");
    periodStart = iso(line.period.start);
    periodEnd = iso(line.period.end);
    paidAt = iso(initialInvoice.status_transitions?.paid_at) ?? paidAt;
    if (!checkedPayment(order) && invoiceId && session.payment_status === "paid"
      && session.id === sessionId && subscription.id === identifier(session.subscription)
      && subscription.metadata?.userId === order.userId && subscription.metadata.orderId === order.id
      && identifier(subscription.customer) === identifier(session.customer)) {
      paymentFact = await readStripeInvoiceFact(stripe, initialInvoice, {
        invoiceId, subscriptionId: subscription.id, customerId: identifier(subscription.customer) || "",
        amountMinor: order.amountMinor, currency: order.currency, live: session.livemode,
        paymentIntentId: identifier(session.payment_intent) || order.stripePaymentIntentId, orderId: order.id, userId: order.userId,
      });
    }
  }
  const result = await applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "checkout", livemode: session.livemode, orderId: order.id, sessionId: session.id,
    subscriptionId: subscription.id, customerId: identifier(subscription.customer), paymentIntentId: identifier(session.payment_intent),
    trial: order.kind === "trial_activation", subscriptionStatus: subscription.status, cancelAtPeriodEnd: subscription.cancel_at_period_end,
    periodStart, periodEnd, paidAt, invoiceId, paymentFact, paymentUserId: subscription.metadata?.userId });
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
