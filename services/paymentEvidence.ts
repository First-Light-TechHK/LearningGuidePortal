import type { StripePaymentFact, PaymentEvidence, PaymentReceipt } from "@/contracts/paymentEvidence";
import type { ProductOrder, ProductSubscription } from "@/contracts/product";
import { appEnvironment } from "./runtimeConfig";

type PaymentRow = Pick<ProductOrder, "id" | "amountMinor" | "paymentMode" | "status" | "kind" | "paidAt">
  & Partial<Pick<ProductOrder, "userId" | "paymentEvidence" | "stripePaymentIntentId" | "stripeLivemode">> & { currency: unknown };

// Only a payment service observation can be staged. JSON imports, ORM overlays
// and product snapshots cannot serialise object identity. The durable source is
// the independent receipt table, committed atomically with the order.
const staged = new WeakMap<PaymentEvidence, PaymentReceipt>();

// Only provider adapters supply this observation. A missing mode means an
// older local record. Never infer its mode from the current deployment.
export function observeStripeMode(order: ProductOrder, live: boolean | undefined) {
  if (live === undefined) return;
  if (order.paymentMode !== "stripe" || typeof live !== "boolean"
    || (order.stripeLivemode !== undefined && order.stripeLivemode !== live)
    || (order.paymentEvidence && order.paymentEvidence.live !== live)) {
    throw new Error("Stripe order mode mismatch.");
  }
  order.stripeLivemode = live;
}

function eligible(row: PaymentRow, intent: string, live: boolean) {
  return row.paymentMode === "stripe" && (row.status === "paid" || row.status === "refunded")
    && row.kind !== "trial_activation" && typeof row.id === "string" && !!row.id
    && typeof row.userId === "string" && !!row.userId && typeof live === "boolean"
    && (row.stripeLivemode === undefined || row.stripeLivemode === live)
    && typeof intent === "string" && /^pi_[A-Za-z0-9_]+$/.test(intent)
    && (!row.stripePaymentIntentId || row.stripePaymentIntentId === intent)
    && Number.isSafeInteger(row.amountMinor) && row.amountMinor > 0
    && typeof row.currency === "string" && /^[a-z]{3}$/i.test(row.currency)
    && typeof row.paidAt === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(row.paidAt)
    && Number.isFinite(Date.parse(row.paidAt)) && Date.parse(row.paidAt) > 0;
}

export function matchesReceipt(row: PaymentRow, receipt: PaymentReceipt) {
  return eligible(row, receipt.paymentIntentId, receipt.live)
    && receipt.environment === appEnvironment() && row.id === receipt.orderId
    && row.userId === receipt.userId && (row.kind ?? "purchase") === receipt.kind
    && row.amountMinor === receipt.amountMinor && typeof row.currency === "string"
    && row.currency.toLowerCase() === receipt.currency && Date.parse(row.paidAt!) === Date.parse(receipt.paidAt);
}

/** Called only by provider reconciliation, before the order transaction commits. */
export function attachPaymentEvidence(order: ProductOrder, fact: StripePaymentFact | undefined): void {
  if (!fact || typeof fact.currency !== "string") return;
  const receipt = Object.freeze({ ...fact, currency: fact.currency.toLowerCase(), environment: appEnvironment(),
    orderId: order.id, userId: order.userId, kind: order.kind ?? "purchase" });
  if (!matchesReceipt(order, receipt)) return;
  const existing = checkedPayment(order);
  if (existing && (existing.paymentIntentId !== fact.paymentIntentId || existing.live !== fact.live)) return;
  observeStripeMode(order, fact.live);
  const evidence = Object.freeze({ paymentIntentId: fact.paymentIntentId, live: fact.live });
  staged.set(evidence, receipt);
  order.paymentEvidence = evidence;
}

export function checkedPayment(row: PaymentRow): PaymentReceipt | undefined {
  const receipt = row.paymentEvidence && staged.get(row.paymentEvidence);
  if (receipt && matchesReceipt(row, receipt)) return receipt;
}

// Plan changes may retain several local periods for one Stripe subscription.
// Accept those only if every period names the same owner and Stripe customer.
export function paymentOwner(subscriptions: ProductSubscription[], order: ProductOrder) {
  if (!order.stripeSubscriptionId || !order.userId) return;
  const matches = subscriptions.filter(s => s.stripeSubscriptionId === order.stripeSubscriptionId);
  const customer = matches[0]?.stripeCustomerId;
  if (customer && matches.every(s => s.userId === order.userId && s.stripeCustomerId === customer)) return customer;
}
