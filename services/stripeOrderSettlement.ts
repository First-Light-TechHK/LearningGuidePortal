import type Stripe from "stripe";
import type { StripeOrderSettlement } from "@/contracts/payment";
import { stripePaymentConfiguration } from "./runtimeConfig";
import { getStripe } from "./stripeClient";
import { invoiceSubscription, stripeIdentity } from "./stripeUpgradeProration";

export class StripeSettlementNeedsReview extends Error {
  constructor(readonly reason: "out_of_band" | "unsupported_payment" | "split_payment") {
    super("Stripe settlement requires review.");
  }
}

export class StripeInvoicePaymentMissing extends Error {
  constructor() { super("Stripe invoice payment allocation is unavailable."); }
}

type InvoiceReference = {
  invoiceId: string;
  subscriptionId: string;
  customerId?: string;
  amountMinor: number;
  currency: string;
  livemode?: boolean;
};

function providerDate(timestamp: number | null | undefined) {
  if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp <= 0) return undefined;
  const time = new Date(timestamp * 1000);
  return Number.isFinite(time.getTime()) ? time.toISOString() : undefined;
}

export function requireStripeObjectMode(livemode: boolean, expected?: boolean) {
  const mode = livemode ? "live" : "test";
  if (typeof livemode !== "boolean" || expected !== undefined && livemode !== expected || stripePaymentConfiguration().mode !== mode)
    throw new Error("Stripe settlement mode mismatch.");
  return mode;
}

async function capturedPayment(intentId: string, amountMinor: number, livemode: boolean, customerId?: string) {
  const stripe = getStripe();
  const intent = await stripe.paymentIntents.retrieve(intentId, { expand: ["latest_charge.balance_transaction"] });
  requireStripeObjectMode(intent.livemode, livemode);
  const charge = typeof intent.latest_charge === "string" ? await stripe.charges.retrieve(intent.latest_charge, { expand: ["balance_transaction"] }) : intent.latest_charge;
  if (intent.object !== "payment_intent" || intent.id !== intentId || intent.status !== "succeeded" || intent.currency !== "usd" || intent.amount_received !== amountMinor
    || customerId && stripeIdentity(intent.customer) !== customerId || !charge || charge.object !== "charge"
    || typeof charge.id !== "string" || !charge.id.trim() || typeof intent.latest_charge === "string" && charge.id !== intent.latest_charge
    || stripeIdentity(charge.payment_intent) !== intentId
    || charge.status !== "succeeded" || !charge.paid || !charge.captured || charge.currency !== "usd" || charge.amount_captured !== amountMinor
    || stripeIdentity(charge.customer) !== stripeIdentity(intent.customer)) throw new Error("Stripe payment does not match a captured charge.");
  requireStripeObjectMode(charge.livemode, livemode);
  if (!charge.payment_method_details?.type) throw new Error("Stripe payment method evidence is unavailable.");
  if (charge.payment_method_details.type === "customer_balance") throw new StripeSettlementNeedsReview("unsupported_payment");
  return charge;
}

export async function invoiceOrderSettlement(invoice: Stripe.Invoice, reference: InvoiceReference): Promise<StripeOrderSettlement | undefined> {
  const { invoiceId, subscriptionId, customerId, amountMinor, currency, livemode } = reference;
  const mode = requireStripeObjectMode(invoice.livemode, livemode);
  const invoiceCustomerId = stripeIdentity(invoice.customer);
  if (invoice.id !== invoiceId || invoiceSubscription(invoice) !== subscriptionId
    || customerId && invoiceCustomerId !== customerId
    || invoice.status !== "paid" || invoice.currency !== currency || currency !== "usd"
    || !Number.isSafeInteger(amountMinor) || amountMinor < 0 || invoice.amount_paid !== amountMinor) {
    throw new Error("Stripe invoice settlement mismatch.");
  }
  if (amountMinor === 0) return undefined;
  const legacy = invoice as Stripe.Invoice & { payment_intent?: string | Stripe.PaymentIntent | null; paid_out_of_band?: boolean };
  if (legacy.paid_out_of_band) throw new StripeSettlementNeedsReview("out_of_band");
  const invoiceSettledAt = providerDate(invoice.status_transitions?.paid_at);
  if (!invoiceSettledAt) throw new Error("Stripe invoice settlement time is unavailable.");
  if (!customerId || !invoiceCustomerId || invoice.amount_remaining !== undefined && invoice.amount_remaining !== 0)
    throw new Error("Stripe invoice payment evidence is unavailable.");
  const stripe = getStripe();
  const legacyIntentId = stripeIdentity(legacy.payment_intent);
  const payments = legacyIntentId ? null : await stripe.invoicePayments.list({ invoice: invoiceId, status: "paid", limit: 10 });
  const payment = payments?.data[0];
  if (payments && !payment && !payments.has_more) throw new StripeInvoicePaymentMissing();
  if (payments && (payments.has_more || payments.data.length > 1)) throw new StripeSettlementNeedsReview("split_payment");
  if (payment && payment.payment.type !== "payment_intent") throw new StripeSettlementNeedsReview("unsupported_payment");
  if (payment?.status === "paid" && typeof payment.amount_paid === "number" && payment.amount_paid > 0 && payment.amount_paid < amountMinor)
    throw new StripeSettlementNeedsReview("split_payment");
  const paymentIntentId = legacyIntentId || (payment?.payment.type === "payment_intent" ? stripeIdentity(payment.payment.payment_intent) : undefined);
  const receivedAt = providerDate(payment?.status_transitions?.paid_at);
  if (!paymentIntentId || (payments && (payments.has_more || payments.data.length !== 1 || !payment?.id
    || stripeIdentity(payment.invoice) !== invoiceId || payment.status !== "paid" || payment.amount_paid !== amountMinor
    || payment.currency !== currency || payment.livemode !== invoice.livemode || !receivedAt))) {
    throw new Error("Stripe invoice payment evidence is unavailable.");
  }
  const charge = await capturedPayment(paymentIntentId, amountMinor, invoice.livemode, customerId);
  const paidAt = receivedAt || (await capturedBalanceTransaction(charge, amountMinor)).paidAt;
  return { kind: "invoice_payment", mode, invoiceId, ...(payment ? { invoicePaymentId: payment.id } : {}), paymentIntentId,
    chargeId: charge.id, amountMinor, currency, paidAt, invoiceSettledAt };
}

async function capturedBalanceTransaction(charge: Stripe.Charge, amountMinor: number) {
  const stripe = getStripe();
  const balance = typeof charge.balance_transaction === "string"
    ? await stripe.balanceTransactions.retrieve(charge.balance_transaction) : charge.balance_transaction;
  const paidAt = providerDate(balance?.created);
  if (!balance || typeof balance.id !== "string" || !balance.id.trim()
    || typeof charge.balance_transaction === "string" && balance.id !== charge.balance_transaction)
    throw new Error("Stripe charge settlement record is unavailable.");
  const validBookingAmount = balance.currency === charge.currency ? balance.amount === amountMinor
    : Number.isSafeInteger(balance.amount) && balance.amount > 0 && typeof balance.exchange_rate === "number"
      && Number.isFinite(balance.exchange_rate) && balance.exchange_rate > 0;
  if (!paidAt || stripeIdentity(balance.source) !== charge.id || !validBookingAmount
    || !["charge", "payment"].includes(balance.type)) throw new Error("Stripe charge settlement record is unavailable.");
  return { balance, paidAt };
}

export async function checkoutChargeSettlement(session: Stripe.Checkout.Session): Promise<StripeOrderSettlement> {
  const intentId = stripeIdentity(session.payment_intent);
  const amountMinor = session.amount_total;
  const mode = requireStripeObjectMode(session.livemode);
  if (session.mode !== "payment" || session.status !== "complete" || session.payment_status !== "paid"
    || !intentId || session.currency !== "usd" || typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor <= 0)
    throw new Error("Stripe Checkout settlement evidence is unavailable.");
  const charge = await capturedPayment(intentId, amountMinor, session.livemode, stripeIdentity(session.customer));
  const { balance, paidAt } = await capturedBalanceTransaction(charge, amountMinor);
  return { kind: "stripe_charge", mode, amountMinor, currency: "usd", paidAt, paymentIntentId: intentId,
    chargeId: charge.id, balanceTransactionId: balance.id };
}
