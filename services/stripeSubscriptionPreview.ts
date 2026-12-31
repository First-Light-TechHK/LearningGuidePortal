import type Stripe from "stripe";
import { PaymentError, type StripePriceSnapshot, type StripeSubscriptionPreview } from "@/contracts/payment";
import { getStripe } from "./stripeClient";
import { assertStripeEnvironment } from "./stripeSandboxEnvironment";

// One licensed item, no trial, discount, tax or credit in the ordinary purchase flow.
export function readPurchasePreview(invoice: Stripe.Invoice, price: StripePriceSnapshot, live: boolean): StripeSubscriptionPreview {
  const line = invoice.lines?.data?.[0];
  const start = line?.period?.start, end = line?.period?.end;
  if (!price.billingPeriod || typeof live !== "boolean" || invoice.livemode !== live || invoice.currency !== price.currency ||
      invoice.amount_due !== price.amountMinor || invoice.total !== price.amountMinor ||
      invoice.lines?.has_more !== false || invoice.lines.data.length !== 1 ||
      line?.parent?.type !== "subscription_item_details" || line.parent.subscription_item_details?.proration !== false ||
      line.pricing?.price_details?.price !== price.stripePriceId || line.quantity !== 1 ||
      line.amount !== price.amountMinor || line.currency !== price.currency ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !(start > 0 && end > start) ||
      !Number.isFinite(new Date(end * 1000).getTime())) {
    throw new PaymentError("price_unavailable", 503);
  }
  assertStripeEnvironment(invoice);
  return { stripePriceId: price.stripePriceId, periodStart: start, periodEnd: end,
    amountDueMinor: invoice.amount_due, currency: price.currency };
}

export async function previewSubscriptionPurchase(price: StripePriceSnapshot, live: boolean) {
  try {
    // Quote requests already have a bounded retry policy. Never pin the Checkout anchor to this preview.
    const invoice = await getStripe().invoices.createPreview({
      currency: price.currency, subscription_details: { items: [{ price: price.stripePriceId, quantity: 1 }] },
    }, { timeout: 5000, maxNetworkRetries: 0 });
    return readPurchasePreview(invoice, price, live);
  } catch (error) {
    if (error instanceof PaymentError) throw error;
    const status = (error as { statusCode?: number } | null)?.statusCode;
    throw new PaymentError(status && status < 500 && status !== 408 && status !== 429
      ? "price_unavailable" : "payment_unavailable", 503);
  }
}
