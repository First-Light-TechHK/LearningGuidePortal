import { stripeModeMatches } from "./stripeMode";
import type Stripe from "stripe";
import type { StripePaymentFact } from "@/contracts/paymentEvidence";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";

type ExpectedInvoice = {
  invoiceId: string;
  subscriptionId: string;
  customerId: string;
  amountMinor: number;
  currency: string;
  live: boolean;
  paymentIntentId?: string | null;
  orderId?: string;
  userId?: string;
};
type InvoicePayments = Pick<Stripe.ApiList<Stripe.InvoicePayment>, "data" | "has_more">;
const budgetMs = 1800;

type LegacyLine = Stripe.InvoiceLineItem & {
  type?: string;
  proration?: boolean;
  price?: string | { id: string } | null;
};

/** Use only the billed service line. The current subscription can already be
 * several periods (or a plan change) ahead when an old invoice is delivered. */
export function invoiceServicePeriod(invoice: Stripe.Invoice, subscriptionId: string, priceId?: string) {
  if (!subscriptionId || !Array.isArray(invoice.lines?.data) || invoice.lines.has_more) return;
  const owner = invoiceSubscription(invoice);
  if (owner && owner !== subscriptionId) return;
  const services = invoice.lines.data.filter((item: LegacyLine) => {
    if (!item || item.type === "invoiceitem" || item.proration || item.parent?.invoice_item_details
      || item.parent?.type === "invoice_item_details") return false;
    const details = item.parent?.subscription_item_details;
    const subscription = stripeIdentity(item.subscription);
    return !details?.proration && (!subscription || subscription === subscriptionId)
      && (!details?.subscription || details.subscription === subscriptionId);
  });
  const selected = services.length <= 1 ? services : services.filter((item: LegacyLine) =>
    priceId && priceId === stripeIdentity(item.pricing?.price_details?.price ?? item.price));
  if (selected.length !== 1) return;
  const period = selected[0].period;
  if (period && Number.isSafeInteger(period.start) && Number.isSafeInteger(period.end)
    && period.start > 0 && period.end > period.start && Number.isFinite(new Date(period.end * 1000).getTime())) return period;
}

export function stripePaidAt(seconds?: number | null) {
  if (!seconds || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > Math.floor(Date.now() / 1000) + 300) return;
  return new Date(seconds * 1000).toISOString();
}

function sameOwner(metadata: Stripe.Metadata | null | undefined, expected: ExpectedInvoice) {
  return (!metadata?.userId || !expected.userId || metadata.userId === expected.userId)
    && (!metadata?.orderId || !expected.orderId || metadata.orderId === expected.orderId);
}

/** Read only from server-retrieved objects. A manually settled invoice, credit,
 * partial/multiple payments or timeouts cannot prove a single Stripe receipt.
 * Evidence is optional and must never roll back the payment or its access grant. */
export async function readStripeInvoiceFact(stripe: Stripe, invoice: Stripe.Invoice, expected: ExpectedInvoice,
  payments?: InvoicePayments): Promise<StripePaymentFact | undefined> {
  const { invoiceId, subscriptionId, customerId, amountMinor, currency, live } = expected;
  const paidAt = stripePaidAt(invoice.status_transitions?.paid_at);
  if (!paidAt || !invoiceId || !subscriptionId || !customerId || !/^[a-z]{3}$/.test(currency)
    || !Number.isSafeInteger(amountMinor) || amountMinor <= 0 || typeof live !== "boolean"
    || invoice.id !== invoiceId || invoice.status !== "paid" || invoice.livemode !== live
    || !stripeModeMatches(live)
    || invoiceSubscription(invoice) !== subscriptionId || stripeIdentity(invoice.customer) !== customerId
    || invoice.amount_paid !== amountMinor || invoice.currency !== currency || !sameOwner(invoice.metadata, expected)) return;

  const until = Date.now() + budgetMs;
  const verify = async () => {
    const rows = payments ?? await stripe.invoicePayments.list(
      { invoice: invoiceId, status: "paid", limit: 2, expand: ["data.payment.payment_intent"] },
      { timeout: budgetMs, maxNetworkRetries: 0 });
    if (rows.has_more !== false || rows.data.length !== 1) return;
    const row = rows.data[0];
    const appliedAt = stripePaidAt(row.status_transitions?.paid_at);
    // An invoice closing on a different reporting day needs reconciliation.
    const paymentDay = (at: string) => Math.floor((Date.parse(at) + 8 * 3600000) / 86400000);
    if (row.status !== "paid" || row.payment.type !== "payment_intent" || row.livemode !== live
      || stripeIdentity(row.invoice) !== invoiceId || row.amount_paid !== amountMinor || row.currency !== currency
      || !appliedAt || paymentDay(paidAt) !== paymentDay(appliedAt)) return;
    const reference = row.payment.payment_intent, paymentIntentId = stripeIdentity(reference);
    const remaining = until - Date.now();
    if (!paymentIntentId || !/^pi_[A-Za-z0-9_]+$/.test(paymentIntentId) || remaining <= 0
      || expected.paymentIntentId && paymentIntentId !== expected.paymentIntentId) return;
    const intent = typeof reference === "string" ? await stripe.paymentIntents.retrieve(paymentIntentId,
      {}, { timeout: remaining, maxNetworkRetries: 0 }) : reference;
    if (!intent || intent.id !== paymentIntentId || intent.status !== "succeeded" || intent.livemode !== live
      || stripeIdentity(intent.customer) !== customerId || intent.amount_received !== amountMinor
      || intent.currency !== currency || !sameOwner(intent.metadata, expected)) return;
    return { paymentIntentId, live, paidAt, amountMinor, currency };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([verify(), new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), budgetMs);
    })]);
  } catch {
    // Provider read failed. Leave the receipt unverified for a later reconciliation.
    return;
  } finally { clearTimeout(timer); }
}
