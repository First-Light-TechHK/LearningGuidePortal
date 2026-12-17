import type Stripe from "stripe";
import { isDeepStrictEqual } from "node:util";
import type { ProductData, ProductOrder } from "@/contracts/product";
import type { StripePaymentFact } from "@/contracts/paymentEvidence";
import { bindReceipt } from "./stripeSettlement";
import { checkedPayment, paymentOwner } from "./paymentEvidence";
import { readStripeOrderReceipt, type ReceiptFailure } from "./stripeOrderReceipt";

type Store = Pick<ProductData, "orders" | "subscriptions">;
type Candidate = { orderId: string; binding: ReturnType<typeof binding>; invoiceId: string; fact: StripePaymentFact };

// Pin the entire input to the provider check, including nested upgrade
// calculations and every period used to resolve the owner. ORM hydration can
// reorder keys and rows, so compare values, not serialized JSON.
function binding(data: Store, order: ProductOrder) {
  const subscriptions = data.subscriptions.filter(s => s.stripeSubscriptionId === order.stripeSubscriptionId)
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { order, subscriptions };
}

export function needsPaymentCheck(row: ProductOrder) {
  return row.paymentMode === "stripe" && (row.status === "paid" || row.status === "refunded") &&
    row.amountMinor > 0 && row.currency === "usd" && row.kind !== "trial_activation" && !checkedPayment(row);
}

// No external reads inside the write transaction. No event replay or fulfilment.
export async function checkHistoricalPayment(stripe: Stripe, data: Store, order: ProductOrder, live: boolean): Promise<Candidate | ReceiptFailure> {
  if (!needsPaymentCheck(order)) return "unverified";
  const customer = paymentOwner(data.subscriptions, order);
  if (!customer) return "missing_link";
  const target = { orderId: order.id, binding: structuredClone(binding(data, order)) };
  const receipt = await readStripeOrderReceipt(stripe, target.binding.order, customer, live);
  if (typeof receipt === "string") return receipt;
  return { ...target, ...receipt };
}

/** Re-check local identity under the existing product lock, including concurrent changes. */
export function applyHistoricalPayment(data: Store, update: Candidate) {
  const matches = data.orders.filter(o => o.id === update.orderId);
  if (matches.length !== 1) return false;
  const order = matches[0];
  const customer = paymentOwner(data.subscriptions, order);
  if (!customer || !needsPaymentCheck(order) || !isDeepStrictEqual(binding(data, order), update.binding)) return false;
  return bindReceipt(data.orders, order, update.invoiceId, update.fact);
}
