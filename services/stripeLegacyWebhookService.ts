import { assertStripeEventMode, assertStripeMode } from "./stripeMode";
import type Stripe from "stripe";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";
import { invoiceServicePeriod, readStripeInvoiceFact, stripePaidAt } from "./stripeInvoicePayment";
import {
  applyStripePaidInvoice, applyVerifiedStripeEvent,
  fulfilStripeCheckout, readProductData, recordStripeCheckoutFailure,
} from "@/services/productStore";
import { legacyCheckoutOrder } from "./stripeSettlement";
import { getStripe } from "@/services/stripeClient";

type LegacyInvoice = Stripe.Invoice & { subscription?: string | { id?: string } | null; payment_intent?: string | { id?: string } | null };

async function applyPaidInvoice(event: Stripe.Event, invoice: LegacyInvoice, subscriptionId: string) {
  const stripe = getStripe();
  const remote = await stripe.subscriptions.retrieve(subscriptionId);
  assertStripeMode(remote);
  const customer = stripeIdentity(remote.customer);
  const invoiceCustomer = stripeIdentity(invoice.customer);
  const user = remote.metadata?.userId;
  const oldSubscription = typeof invoice.subscription === "string" ? invoice.subscription : invoice.subscription?.id;
  if ((remote.id && remote.id !== subscriptionId) || (oldSubscription && oldSubscription !== subscriptionId)
    || (customer && invoiceCustomer && customer !== invoiceCustomer)
    || (user && invoice.metadata?.userId && user !== invoice.metadata.userId)) {
    throw new Error("Invoice owner mismatch.");
  }
  if (!invoice.id || (invoice.status && invoice.status !== "paid") || !Number.isSafeInteger(invoice.amount_paid) || invoice.amount_paid < 0) {
    throw new Error("Paid invoice mismatch.");
  }
  // Never substitute the current subscription window for an old payment.
  // Thin legacy notifications can be completed from the exact invoice only.
  let billed = invoice;
  if (invoice.amount_paid > 0 && !invoice.lines && event.type === "invoice.paid") {
    billed = await stripe.invoices.retrieve(invoice.id, {}, { timeout: 1800, maxNetworkRetries: 0 }) as LegacyInvoice;
    assertStripeMode(billed);
    if (billed.id !== invoice.id || invoiceSubscription(billed) !== subscriptionId
      || billed.status !== "paid" || billed.amount_paid !== invoice.amount_paid || billed.currency !== invoice.currency
      || billed.billing_reason !== invoice.billing_reason
      || (billed.customer && stripeIdentity(billed.customer) !== (invoiceCustomer || customer))
      || (billed.metadata?.userId && billed.metadata.userId !== (invoice.metadata?.userId || user))) {
      throw new Error("Historical invoice mismatch.");
    }
  }
  const period = invoiceServicePeriod(billed, subscriptionId, remote.items?.data?.[0]?.price?.id);
  if (invoice.amount_paid > 0 && !period) throw new Error("Invoice period unavailable.");
  const paymentIntentId = typeof invoice.payment_intent === "string" ? invoice.payment_intent : invoice.payment_intent?.id;
  const paidAt = stripePaidAt(invoice.status_transitions?.paid_at);
  // Old subscriptions can receive invoices in the newer InvoicePayment format.
  // A matched payment enriches an older charge or supplies its missing intent.
  const paymentFact = invoice.billing_reason === "subscription_cycle" && invoice.amount_paid > 0
    && (!paymentIntentId || user) && customer && invoiceCustomer && paidAt && remote.status === "active"
    ? await readStripeInvoiceFact(stripe, invoice, { invoiceId: invoice.id, subscriptionId, customerId: customer,
      amountMinor: invoice.amount_paid, currency: invoice.currency, live: event.livemode, userId: user, paymentIntentId })
    : undefined;
  const applied = await applyStripePaidInvoice({
    eventId: event.id, eventType: event.type, livemode: event.livemode, subscriptionId,
    invoiceId: invoice.id, amountMinor: invoice.amount_paid, currency: invoice.currency, billingReason: invoice.billing_reason,
    customerId: customer && invoiceCustomer ? customer : undefined, paymentUserId: user ?? invoice.metadata?.userId,
    subscriptionStatus: remote.status, cancelAtPeriodEnd: remote.cancel_at_period_end, paidAt,
    paymentIntentId: paymentIntentId ?? paymentFact?.paymentIntentId, paymentFact,
    currentPeriodStart: period ? new Date(period.start * 1000).toISOString() : null,
    currentPeriodEnd: period ? new Date(period.end * 1000).toISOString() : null,
    invoicePeriodVerified: Boolean(period),
    trialPeriod: remote.trial_start && remote.trial_end ? {
      start: new Date(remote.trial_start * 1000).toISOString(), end: new Date(remote.trial_end * 1000).toISOString(),
    } : undefined,
  });
  if (!applied) throw new Error("Subscription is not ready for invoice processing; retry this event.");
  return "ignored" in applied && applied.ignored ? { ok: true, ignored: true } : { ok: true };
}

async function reconcileInvoice(event: Stripe.Event) {
  const incoming = event.data.object as LegacyInvoice;
  const subscriptionId = invoiceSubscription(incoming);
  if (!subscriptionId) return { ok: true, ignored: true };
  // This snapshot only filters unrelated deliveries. Writes, including a second
  // idempotency check, happen under the same lock as the new webhook path.
  const data = await readProductData();
  if (data.stripeEvents.some(row => row.id === event.id)) {
    // Only a settled charge that lacks evidence needs another provider read.
    const incomplete = event.type === "invoice.paid" && incoming.billing_reason === "subscription_cycle"
      && data.orders.some(row => row.stripeSubscriptionId === subscriptionId && row.stripeInvoiceId === incoming.id
        && row.amountMinor > 0 && !row.paymentEvidence && (row.status === "paid" || row.status === "refunded"));
    if (!incomplete) return { ok: true };
  }
  if (event.type === "invoice.paid") return applyPaidInvoice(event, incoming, subscriptionId);
  if (incoming.billing_reason !== "subscription_cycle") return { ok: true, ignored: true };

  const invoice = await getStripe().invoices.retrieve(incoming.id) as LegacyInvoice;
  assertStripeMode(invoice);
  if (invoice.id !== incoming.id || invoiceSubscription(invoice) !== subscriptionId) {
    throw new Error("Invoice subscription mismatch.");
  }
  // A failed attempt can arrive after the invoice has actually been paid.
  if (invoice.status === "paid") return applyPaidInvoice(event, invoice, subscriptionId);
  if (invoice.status !== "open" || invoice.billing_reason !== "subscription_cycle") return { ok: true, ignored: true };
  if (invoice.metadata?.app !== "learning_guide"
    && !data.subscriptions.some(row => row.stripeSubscriptionId === subscriptionId)
    && !data.orders.some(row => row.stripeSubscriptionId === subscriptionId || row.id === invoice.metadata?.orderId)) {
    return { ok: true, ignored: true };
  }
  const period = invoiceServicePeriod(invoice, subscriptionId);
  const result = await applyVerifiedStripeEvent({
    id: event.id, type: event.type, action: "invoice", status: invoice.status, billingReason: invoice.billing_reason,
    livemode: event.livemode, invoiceId: invoice.id, subscriptionId, customerId: stripeIdentity(invoice.customer),
    paymentUserId: invoice.metadata?.userId, currency: invoice.currency, amountDueMinor: invoice.amount_due,
    paymentIntentId: typeof invoice.payment_intent === "string" ? invoice.payment_intent : invoice.payment_intent?.id,
    periodStart: period && new Date(period.start * 1000).toISOString(),
    periodEnd: period && new Date(period.end * 1000).toISOString(),
    invoicePeriodVerified: Boolean(period),
  });
  return { ok: true, ...result };
}

async function reconcileLegacyCheckout(event: Stripe.Event, session: Stripe.Checkout.Session) {
  if (session.payment_status === "unpaid") return { ok: true, pending: true };
  if (!["paid", "no_payment_required"].includes(session.payment_status)) throw new Error("Checkout payment status is missing or unsupported.");
  const { userId, quoteId, planId, kind, orderId } = session.metadata || {};
  if (!userId || !quoteId || !planId) return { ok: true, ignored: true };
  const subscriptionId = stripeIdentity(session.subscription), customerId = stripeIdentity(session.customer);
  const common = { livemode: event.livemode, sessionId: session.id, subscriptionId, customerId };
  const order = legacyCheckoutOrder((await readProductData()).orders, { ...common, userId, planId, quoteId, orderId });
  if (kind && order.kind && kind !== order.kind) throw new Error("Checkout kind mismatch.");
  if (order.kind === "trial_activation" || kind === "trial_activation") {
    if (!subscriptionId || order.kind !== "trial_activation") throw new Error("Trial checkout mismatch.");
    const checkout = { ...common, id: event.id, type: event.type, action: "checkout" as const, orderId: order.id, trial: true };
    if (order.status === "paid" || order.status === "refunded") return applyVerifiedStripeEvent(checkout);
    const remote = await getStripe().subscriptions.retrieve(subscriptionId);
    assertStripeMode(remote);
    if (remote.id !== subscriptionId || !customerId || customerId !== stripeIdentity(remote.customer)
      || remote.metadata?.userId && remote.metadata.userId !== userId) throw new Error("Trial owner mismatch.");
    const start = remote.trial_start ?? remote.items?.data[0]?.current_period_start;
    if (!start || !remote.trial_end || start >= remote.trial_end) throw new Error("Trial period unavailable.");
    return applyVerifiedStripeEvent({ ...checkout, subscriptionStatus: remote.status, cancelAtPeriodEnd: remote.cancel_at_period_end,
      periodStart: new Date(start * 1000).toISOString(), periodEnd: new Date(remote.trial_end * 1000).toISOString() });
  }
  await fulfilStripeCheckout({ ...common, orderId: order.id, eventId: event.id, eventType: event.type, userId, quoteId, planId,
    amountMinor: session.amount_total ?? undefined, currency: session.currency ?? undefined,
    paymentIntentId: stripeIdentity(session.payment_intent), paidAt: stripePaidAt(event.created) });
  return { ok: true };
}

export async function processLegacyStripeEvent(event: Stripe.Event) {
  assertStripeEventMode(event);
  if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
    return reconcileLegacyCheckout(event, event.data.object as Stripe.Checkout.Session);
  }
  if (["checkout.session.expired", "checkout.session.async_payment_failed"].includes(event.type)) {
    const session = event.data.object as Stripe.Checkout.Session;
    if (session.metadata?.orderId) await recordStripeCheckoutFailure({ eventId: event.id, eventType: event.type,
      orderId: session.metadata.orderId, sessionId: session.id, status: event.type === "checkout.session.expired" ? "canceled" : "failed" });
    return { ok: true };
  }
  if (["invoice.paid", "invoice.payment_failed"].includes(event.type)) return reconcileInvoice(event);
  return { ok: true, ignored: true };
}
