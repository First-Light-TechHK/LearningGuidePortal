import { createHash } from "node:crypto";
import type Stripe from "stripe";
import { PaymentError } from "@/contracts/payment";
import { paymentProtected } from "@/contracts/order-management";
import type { ProductQuote } from "@/contracts/product";
import type { PaymentTask } from "@/contracts/reconciliation";
import { attachStripeCheckoutSession, editProductData, getQuoteForUser, type ProductOrder } from "./productStore";
import { getStripe, isUsdCheckout } from "./stripeClient";
import { assertStripeEnvironment, stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import { validateCheckout } from "./checkoutIdentity";

const dayMs = 24 * 60 * 60 * 1000;

type Creation = NonNullable<ProductOrder["checkoutCreation"]>;
type RequestParams = Stripe.Checkout.SessionCreateParams;
const digestOf = (request: RequestParams) => createHash("sha256").update(JSON.stringify(request)).digest("hex");

function validateCreation(order: ProductOrder, current: ProductOrder, quote: ProductQuote | undefined,
  requestDigest: string, idempotencyKey: string) {
  if (current.id !== order.id || current.userId !== order.userId || current.status !== "pending" || current.paymentMode !== "stripe"
    || paymentProtected(current) || current.closureIntent || current.quoteId !== order.quoteId
    || !quote || quote.id !== order.quoteId || quote.userId !== order.userId || !(Date.parse(quote.expiresAt) > Date.now())) throw new PaymentError("quote_expired");
  const previous = current.checkoutCreation;
  if (current.stripeCheckoutSessionId) {
    // An identical concurrent purchase attached the Session after this request prepared.
    // Report the existing blocker without issuing another provider call.
    if (!order.stripeCheckoutSessionId && current.kind === "purchase" && previous?.state === "attached"
      && previous.idempotencyKey === idempotencyKey && previous.requestDigest === requestDigest) {
      throw new PaymentError("payment_pending", 409, undefined, current.id);
    }
    throw new PaymentError("quote_expired");
  }
  // The provider may prune keys after 24 hours. An old request must only be looked up.
  if (!(Date.parse(previous?.startedAt || current.createdAt) + dayMs > Date.now())
    || previous && (previous.requestDigest !== requestDigest || previous.idempotencyKey !== idempotencyKey)) {
    throw new PaymentError("payment_pending", 409, undefined, current.id);
  }
}

// Persist only evidence. The request may contain the customer's email and redirect URLs.
export function checkoutCreation(order: ProductOrder, quote: ProductQuote, request: RequestParams, idempotencyKey: string): Creation {
  const requestDigest = digestOf(request);
  validateCreation(order, order, quote, requestDigest, idempotencyKey);
  return { idempotencyKey, requestDigest, startedAt: new Date().toISOString(), state: "started" };
}

function onCreationFailure(order: ProductOrder, key: string, digest: string) {
  return async (rejected: boolean) => {
    await editProductData(data => {
      const current = data.orders.find(item => item.id === order.id && item.userId === order.userId);
      if (!current || current.status !== "pending" || current.stripeCheckoutSessionId ||
        current.checkoutCreation?.idempotencyKey !== key || current.checkoutCreation.requestDigest !== digest ||
        current.stripeInvoiceId || current.stripePaymentIntentId || current.stripeSubscriptionId ||
        current.checkoutPaymentAttempt || current.closureIntent || paymentProtected(current)) return;
      if (!rejected || current.checkoutStage !== "started") {
        current.checkoutStage = "uncertain";
        return;
      }
      current.checkoutStage = "rejected";
      current.status = "failed";
      current.closedAt = new Date().toISOString();
      current.closureReason = "payment_failed";
    });
  };
}

export function checkoutCreationHook(order: ProductOrder) {
  return async (request: RequestParams, idempotencyKey: string) => {
    const requestDigest = digestOf(request);
    await editProductData(data => {
      const current = data.orders.find(item => item.id === order.id && item.userId === order.userId);
      const quote = data.quotes.find(item => item.id === order.quoteId && item.userId === order.userId);
      if (!current) throw new PaymentError("quote_expired");
      validateCreation(order, current, quote, requestDigest, idempotencyKey);
      // A replay cannot prove that the first request was rejected.
      current.checkoutStage = current.checkoutCreation ? "uncertain" : "started";
      current.checkoutCreation ||= { idempotencyKey, requestDigest, startedAt: new Date().toISOString(), state: "started" };
    }, undefined, "create", order.kind === "purchase" ? { orderId: order.id } : undefined);
    return onCreationFailure(order, idempotencyKey, requestDigest);
  };
}

// Only the request that created the order in this transaction can use this path.
// Reread the committed marker, including cancellation or recovery that won the race.
export async function verifyReservedPurchase(order: ProductOrder, request: RequestParams, key: string) {
  const latest = await getQuoteForUser(order.userId, order.quoteId, undefined, false, true);
  const current = latest?.purchaseOrder;
  if (!current || current.kind !== "purchase" || !latest) throw new PaymentError("quote_expired");
  validateCreation(order, current, latest.quote, digestOf(request), key);
  if (current.checkoutCreation?.state !== "started" || current.checkoutCreation.startedAt !== order.checkoutCreation?.startedAt) {
    throw new PaymentError("payment_pending", 409, undefined, order.id);
  }
  return onCreationFailure(order, key, current.checkoutCreation.requestDigest);
}

export async function acceptCreatedCheckout(order: ProductOrder, created: Stripe.Checkout.Session, initialCreation?: Creation) {
  assertStripeEnvironment(created);
  if (!created.id || created.metadata?.orderId !== order.id || created.metadata.userId !== order.userId
    || created.metadata.quoteId !== order.quoteId || created.metadata.planId !== order.planId) throw new PaymentError("payment_unavailable", 503);
  // Stripe omits unexpanded items from the create response. Keep the parameters
  // compatible with requests in flight across deployment.
  const firstAttempt = !order.checkoutCreation || initialCreation === order.checkoutCreation;
  const session = created.line_items && firstAttempt ? created : await getStripe().checkout.sessions.retrieve(created.id, { expand: ["line_items"] });
  validateCheckout({ ...order, stripeCheckoutSessionId: created.id }, session);
  if (!isUsdCheckout(session) || order.stripeEnvironment && session.metadata?.environment !== order.stripeEnvironment
    || !(session.created > 0 && session.expires_at > session.created)) throw new PaymentError("payment_unavailable", 503);
  const initial = initialCreation && initialCreation === order.checkoutCreation && order.kind === "purchase" &&
    session.status === "open" && session.payment_status === "unpaid" && typeof session.url === "string" &&
    session.url.startsWith("https://checkout.stripe.com/") && session.expires_at * 1000 > Date.now() ? order : undefined;
  const attached = await attachStripeCheckoutSession(order.userId, order.id, session.id, session, initial, order.kind);
  if (attached.status !== "pending" || attached.closureIntent || paymentProtected(attached)
    || session.status !== "open" || !(session.payment_status === "unpaid"
      || order.kind === "trial_activation" && session.payment_status === "no_payment_required")
    || !session.url?.startsWith("https://checkout.stripe.com/") || !(session.expires_at * 1000 > Date.now())) {
    throw new PaymentError("payment_pending", 409, undefined, attached.id);
  }
  return { order: attached, checkoutUrl: session.url };
}

/** Read-only Stripe recovery. Never create a Checkout or jump to a URL while reconciling. */
export async function recoverCheckout(order: ProductOrder, task?: PaymentTask): Promise<void> {
  if (order.status !== "pending" || order.stripeCheckoutSessionId) return;
  if (order.paymentMode !== "stripe" || order.upgradeProration
    || order.stripeEnvironment && order.stripeEnvironment !== stripeSandboxEnvironment()) throw new Error("Checkout identity mismatch.");
  const start = Date.parse(order.checkoutCreation?.startedAt || order.createdAt);
  // Only new staged reservations have the invariant that a durable creation
  // marker precedes every Stripe call. Never infer it for a legacy order.
  if (!order.checkoutCreation && (order.checkoutStage === "reserved" || order.checkoutStage === "prepared")
    && Date.now() - start >= 60000) {
    await editProductData(data => {
      const current = data.orders.find(item => item.id === order.id && item.userId === order.userId);
      if (!current || current.status !== "pending" || current.checkoutCreation || current.stripeCheckoutSessionId
        || current.checkoutStage !== order.checkoutStage || current.stripePaymentIntentId || current.stripeSubscriptionId
        || current.stripeInvoiceId || current.checkoutPaymentAttempt || current.reconciliation?.paymentConfirmed
        || current.paymentReview?.paidMismatch || current.reconciliation?.state === "review") throw new Error("Payment pending.");
      current.status = "failed";
      current.closedAt = new Date().toISOString();
      current.closureReason = "payment_failed";
    });
    return;
  }
  const checkpoint = task?.checkoutScan?.start === start ? task.checkoutScan : undefined;
  const until = checkpoint?.end ?? Date.now();
  if (!Number.isFinite(start) || start > until) throw new Error("Checkout timestamp mismatch.");
  const created = { gte: Math.floor(start / 1000) - 300, lte: Math.floor(until / 1000) + 300 };
  const stripe = getStripe();
  let cursor = checkpoint?.after, match = checkpoint?.match;
  // Never treat an incomplete scan as proof that payment did not happen.
  for (let page = 0; ; page++) {
    if (page >= 10) {
      if (task) task.checkoutScan = { start, end: until, after: cursor, match };
      throw new Error("Checkout search incomplete.");
    }
    const batch = await stripe.checkout.sessions.list({ limit: 100, created, ...(cursor && { starting_after: cursor }) });
    for (const item of batch.data) {
      if (item.metadata?.orderId !== order.id && item.client_reference_id !== order.id) continue;
      if (match && match !== item.id) throw new Error("Ambiguous Checkout sessions.");
      match = item.id;
    }
    if (batch.has_more === false) break;
    cursor = batch.data.at(-1)?.id;
    if (!cursor) throw new Error("Checkout search incomplete.");
  }
  if (task) delete task.checkoutScan;
  if (!match) {
    if (until < start + dayMs) throw new Error("Payment pending: Checkout not found.");
    if (!order.checkoutCreation && order.checkoutOrigin) throw new Error("Checkout creation evidence conflict.");
    await editProductData(data => {
      const current = data.orders.find(item => item.id === order.id && item.userId === order.userId);
      if (!current || current.status !== "pending" || current.stripeCheckoutSessionId) return;
      if (current.checkoutCreation?.requestDigest !== order.checkoutCreation?.requestDigest
        || current.checkoutOrigin !== order.checkoutOrigin || current.reconciliation?.paymentConfirmed || current.reconciliation?.state === "review"
        || current.stripePaymentIntentId || current.stripeSubscriptionId || current.stripeInvoiceId
        || current.checkoutPaymentAttempt || current.paymentReview?.reason === "identity_mismatch") throw new Error("Checkout evidence conflict.");
      current.status = "canceled";
      current.closedAt = new Date().toISOString();
      current.closureReason = "checkout_expired";
      current.lastStripeStatus = "expired";
    });
    return;
  }
  const session = await stripe.checkout.sessions.retrieve(match, { expand: ["line_items"] });
  const meta = session.metadata, lines = session.line_items, credit = order.upgradeCredit;
  assertStripeEnvironment(session);
  if (session.id !== match || session.client_reference_id && session.client_reference_id !== order.id
    || meta?.app !== "learning_guide" || meta.orderId !== order.id || meta.userId !== order.userId
    || meta.planId !== order.planId || meta.quoteId !== order.quoteId
    || order.stripeEnvironment && meta.environment !== order.stripeEnvironment
    || session.mode !== "subscription" || !order.price || !lines || lines.has_more
    || lines.data.length !== 1 || lines.data[0].price?.id !== order.price.stripePriceId || lines.data[0].quantity !== 1
    || order.kind === "trial_activation" && meta.kind !== "trial_activation"
    || order.kind === "upgrade" && (!credit || meta.kind !== "upgrade_credit" || meta.source_order_id !== credit.sourceOrderId
      || meta.source_subscription_id !== credit.sourceStripeSubscriptionId
      || (typeof session.customer === "string" ? session.customer : session.customer?.id) !== credit.customerId)) {
    throw new Error("Checkout identity mismatch.");
  }
  // A uniquely attributable payment remains evidence even if its amount or
  // currency differs. Reconciliation records the difference without granting access.
  if (session.payment_status !== "paid") {
    validateCheckout({ ...order, stripeCheckoutSessionId: match }, session);
  }
  await attachStripeCheckoutSession(order.userId, order.id, match, session, undefined, order.kind);
}
