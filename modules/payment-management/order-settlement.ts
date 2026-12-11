import { isDeepStrictEqual } from "node:util";
import type { StripeOrderSettlement } from "@/contracts/payment";

type SettlementOrder = {
  amountMinor: number;
  currency: string;
  paidAt?: string;
  settlement?: StripeOrderSettlement;
  paymentMode: "demo" | "stripe";
  stripePaymentIntentId?: string | null;
  stripeRefundChargeId?: string | null;
};

type SettlementReference = {
  amountMinor: number | undefined;
  currency: string | undefined;
  invoiceId?: string;
  paymentIntentId?: string;
  mode: StripeOrderSettlement["mode"] | undefined;
};

export function requireStripeOrderSettlement(fact: StripeOrderSettlement | undefined, expected: SettlementReference) {
  const { amountMinor, currency, invoiceId, paymentIntentId, mode } = expected;
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor) || amountMinor < 0)
    throw new Error("Stripe settlement amount is unavailable.");
  if (amountMinor === 0 && !fact) return null;
  if (!fact || amountMinor === 0) throw new Error("Stripe settlement evidence is unavailable.");
  if (fact.amountMinor !== amountMinor || fact.currency !== currency || fact.currency !== "usd"
    || !["test", "live"].includes(fact.mode) || mode && fact.mode !== mode
    || !validIso(fact.paidAt) || !validIdentity(fact.paymentIntentId) || !validIdentity(fact.chargeId)
    || (invoiceId
      ? fact.kind !== "invoice_payment" || fact.invoiceId !== invoiceId || !validIdentity(fact.invoiceId)
        || fact.invoicePaymentId !== undefined && !validIdentity(fact.invoicePaymentId)
        || !validIso(fact.invoiceSettledAt) || paymentIntentId !== undefined && fact.paymentIntentId !== paymentIntentId
      : fact.kind !== "stripe_charge" || !paymentIntentId || fact.paymentIntentId !== paymentIntentId
        || !validIdentity(fact.balanceTransactionId))) {
    throw new Error("Stripe settlement does not match the order.");
  }
  return fact;
}

function validIdentity(value: unknown) {
  return typeof value === "string" && value.trim().length > 0;
}

function validIso(value: string) {
  if (typeof value !== "string") return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}

export function saveStripeOrderSettlement(orders: SettlementOrder[], order: SettlementOrder, fact: StripeOrderSettlement | null) {
  if (!fact) return;
  if (order.amountMinor !== fact.amountMinor || order.currency !== fact.currency
    || order.settlement && !isDeepStrictEqual(order.settlement, fact)
    || order.paidAt && order.paidAt !== fact.paidAt
    || order.stripePaymentIntentId && order.stripePaymentIntentId !== fact.paymentIntentId
    || order.stripeRefundChargeId && order.stripeRefundChargeId !== fact.chargeId) {
    throw new Error("Conflicting Stripe settlement evidence.");
  }
  if (orders.some(other => other !== order && other.paymentMode === "stripe" && (
    other.stripePaymentIntentId === fact.paymentIntentId || other.stripeRefundChargeId === fact.chargeId
    || other.settlement?.paymentIntentId === fact.paymentIntentId || other.settlement?.chargeId === fact.chargeId))) {
    throw new Error("Stripe settlement is already assigned to another order.");
  }
  order.stripePaymentIntentId = fact.paymentIntentId;
  order.settlement = fact;
  order.paidAt = fact.paidAt;
}
