import type Stripe from "stripe";
import { applyVerifiedStripeEvent, stripeEventProcessed, completeStripeEvent, fulfilStripeCheckout, markStripeSubscriptionGrace, markStripeTrialGrace, recordStripeCheckoutFailure, readProductData } from "@/services/productStore";
import { getStripe } from "@/services/stripeClient";
import { checkoutChargeSettlement, invoiceOrderSettlement, requireStripeObjectMode } from "./stripeOrderSettlement";
import { stripeIdentity } from "./stripeUpgradeProration";

const iso = (value?: number) => value ? new Date(value * 1000).toISOString() : undefined;

export async function reconcileLegacyStripeCheckout(event: { id: string; type: string; livemode?: boolean }, sessionId: string) {
  const stripe = getStripe();
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  const metadata = session.metadata;
  requireStripeObjectMode(session.livemode, event.livemode);
  if (session.id !== sessionId || !metadata?.userId || !metadata.quoteId || !metadata.planId) throw new Error("Legacy Checkout identity mismatch.");
  if (session.status !== "complete" || !["paid", "no_payment_required"].includes(session.payment_status)) return { pending: true };
  const subscriptionId = stripeIdentity(session.subscription);
  const customerId = stripeIdentity(session.customer);
  const paymentIntentId = stripeIdentity(session.payment_intent);
  const invoiceId = stripeIdentity(session.invoice);
  let settlement;
  if (metadata.kind === "trial_activation") {
    if (session.amount_total !== 0 || session.currency !== "usd" || !subscriptionId || !metadata.orderId
      || session.payment_status !== "no_payment_required") throw new Error("Trial Checkout amount or identity mismatch.");
    const stripeSubscription = await stripe.subscriptions.retrieve(subscriptionId);
    const order = (await readProductData()).orders.find(item => item.id === metadata.orderId);
    if (order?.userId !== metadata.userId || order?.planId !== metadata.planId || order?.quoteId !== metadata.quoteId
      || order.kind !== "trial_activation" || order.paymentMode !== "stripe" || order.stripeCheckoutSessionId !== session.id
      || stripeSubscription.status !== "trialing" || stripeSubscription.id !== subscriptionId
      || stripeSubscription.livemode !== session.livemode || stripeIdentity(stripeSubscription.customer) !== customerId)
      throw new Error("Trial Checkout identity mismatch.");
    return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "checkout", orderId: order.id, sessionId,
      subscriptionId, customerId, trial: true, subscriptionStatus: "trialing",
      periodStart: iso(stripeSubscription.items.data[0]?.current_period_start),
      periodEnd: iso(stripeSubscription.trial_end ?? undefined) });
  }
  if (typeof session.amount_total !== "number" || !Number.isSafeInteger(session.amount_total) || session.amount_total < 0)
    throw new Error("Legacy Checkout settlement amount unavailable.");
  if (session.amount_total > 0 && session.mode === "subscription") {
    if (!invoiceId || !subscriptionId) throw new Error("Legacy Checkout invoice settlement unavailable.");
    settlement = await invoiceOrderSettlement(await stripe.invoices.retrieve(invoiceId), { invoiceId, subscriptionId, customerId,
      amountMinor: session.amount_total, currency: session.currency || "", livemode: session.livemode });
  } else if (session.amount_total > 0) {
    settlement = await checkoutChargeSettlement(session);
  }
  return fulfilStripeCheckout({ eventId: event.id, eventType: event.type, sessionId, orderId: metadata.orderId,
    userId: metadata.userId, quoteId: metadata.quoteId, planId: metadata.planId, amountMinor: session.amount_total,
    currency: session.currency || undefined, subscriptionId, customerId, paymentIntentId: settlement?.paymentIntentId ?? paymentIntentId, invoiceId, settlement });
}

type LegacyInvoice = Stripe.Invoice & { subscription?: string | { id?: string } | null; payment_intent?: string | { id?: string } | null };

export async function processLegacyStripeEvent(event: Stripe.Event) {
    if (process.env.STRIPE_SANDBOX === "1" && event.livemode) throw new Error("Live events are not allowed in this sandbox.");
    if (["checkout.session.completed", "checkout.session.async_payment_succeeded"].includes(event.type)) {
        const session = event.data.object as { id: string; payment_status?: string; amount_total?: number; currency?: string; metadata?: Record<string, string>; subscription?: string | null; customer?: string | null; payment_intent?: string | null };
      const metadata = session.metadata || {};
      if (session.payment_status === "unpaid") return { ok: true, pending: true };
      if (!["paid", "no_payment_required"].includes(session.payment_status || "")) throw new Error("Checkout payment status is missing or unsupported.");
      if (metadata.userId && metadata.quoteId && metadata.planId) {
        const order = (await readProductData()).orders.find(item => item.userId === metadata.userId && item.quoteId === metadata.quoteId
          && item.planId === metadata.planId && item.paymentMode === "stripe");
        if (!order || order.stripeCheckoutSessionId && order.stripeCheckoutSessionId !== session.id)
          throw new Error("Checkout order or plan not found; retry this event.");
        if (session.amount_total !== order.amountMinor) throw new Error("Checkout amount does not match the order.");
        return reconcileLegacyStripeCheckout(event, session.id);
      }
    } else if (["checkout.session.expired", "checkout.session.async_payment_failed"].includes(event.type)) {
      const session = event.data.object as { id: string; metadata?: Record<string, string> };
      if (session.metadata?.orderId) await recordStripeCheckoutFailure({ eventId: event.id, eventType: event.type, orderId: session.metadata.orderId, sessionId: session.id, status: event.type === "checkout.session.expired" ? "canceled" : "failed" });
    } else if (["invoice.paid", "invoice.payment_failed"].includes(event.type)) {
      const incoming = event.data.object as LegacyInvoice;
      const reference = incoming.parent?.subscription_details?.subscription || incoming.subscription;
      const subscriptionId = typeof reference === "string" ? reference : reference?.id;
      const paidEvent = event.type === "invoice.paid";
      if (subscriptionId && (paidEvent || !await stripeEventProcessed(event.id))) {
        const failedRenewal = event.type === "invoice.payment_failed" && incoming.billing_reason === "subscription_cycle";
        const invoice = failedRenewal || paidEvent ? await getStripe().invoices.retrieve(incoming.id) as LegacyInvoice : incoming;
        if (failedRenewal || paidEvent) {
          const verifiedReference = invoice.parent?.subscription_details?.subscription || invoice.subscription;
          if ((typeof verifiedReference === "string" ? verifiedReference : verifiedReference?.id) !== subscriptionId) {
            throw new Error("Invoice subscription mismatch.");
          }
        }
        const invoicePeriod = invoice.lines?.data?.find(item => item.period?.start && item.period.end)?.period;
        const paymentIntentId = typeof invoice.payment_intent === "string" ? invoice.payment_intent : invoice.payment_intent?.id || null;
        if (paidEvent || invoice.status === "paid") {
          const remote = await getStripe().subscriptions.retrieve(subscriptionId);
          const local = (await readProductData()).subscriptions.find(item => item.stripeSubscriptionId === subscriptionId);
          if (!local || remote.id !== subscriptionId || local.stripeCustomerId && local.stripeCustomerId !== stripeIdentity(remote.customer))
            throw new Error("Legacy invoice subscription mismatch.");
          const settlement = await invoiceOrderSettlement(invoice, { invoiceId: incoming.id, subscriptionId,
            customerId: stripeIdentity(remote.customer), amountMinor: invoice.amount_paid, currency: invoice.currency, livemode: event.livemode });
          // A free trial invoice leaves the trial and entitlement as-is.
          if (remote.status === "trialing" && invoice.amount_paid === 0) return { ok: true, ignored: true };
          const previous = remote as unknown as { current_period_start?: number; current_period_end?: number };
          const start = invoicePeriod?.start || remote.items.data[0]?.current_period_start || previous.current_period_start;
          const end = invoicePeriod?.end || remote.items.data[0]?.current_period_end || previous.current_period_end;
          return applyVerifiedStripeEvent({ id: event.id, type: event.type, action: "invoice", subscriptionId, invoiceId: invoice.id,
            amountMinor: invoice.amount_paid, currency: invoice.currency, status: "paid", billingReason: invoice.billing_reason,
            paymentIntentId: settlement?.paymentIntentId ?? paymentIntentId ?? undefined, settlement, subscriptionStatus: remote.status,
            cancelAtPeriodEnd: remote.cancel_at_period_end, periodStart: iso(start), periodEnd: iso(end) });
        } else if (!failedRenewal || invoice.status === "open") {
          const trial = await markStripeTrialGrace(subscriptionId);
          const billingPeriodKey = invoicePeriod?.start ? new Date(invoicePeriod.start * 1000).toISOString() : invoicePeriod?.end ? new Date(invoicePeriod.end * 1000).toISOString() : undefined;
          const invoicePeriodEnd = invoicePeriod?.end ? new Date(invoicePeriod.end * 1000).toISOString() : undefined;
          const renewal = failedRenewal ? { currency: invoice.currency, paymentIntentId } : undefined;
          if (!trial && !await markStripeSubscriptionGrace(subscriptionId, invoice.amount_due, billingPeriodKey, invoice.id, invoicePeriodEnd, renewal)) return { ok: true, ignored: true };
        }
        await completeStripeEvent(event.id, event.type);
      }
    } else {
      return { ok: true, ignored: true };
    }
    return { ok: true };

}
