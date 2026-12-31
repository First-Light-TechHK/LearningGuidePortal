import type Stripe from "stripe";
import { OrderManagementError, paymentFeedback, paymentProtected, type ManagedOrder, type OrderAction, type OrderActionResult, type PaymentReview } from "@/contracts/order-management";
import { PaymentError } from "@/contracts/payment";
import { getStripe, isUsdCheckout } from "./stripeClient";
import { recoverCheckout } from "./checkoutRecovery";
import { IdentityMismatch, PaidAmountMismatch, validateCheckout } from "./checkoutIdentity";
import { readOrderStatus } from "@/repositories/learnerReads";
import { reconcileRetrievedCheckout, retrieveCheckoutForFulfilment } from "./stripeCheckoutPayment";
import { reconcileStripeUpgradeInvoice, validateInvoice } from "./stripeUpgradePayment";
import { applyVerifiedStripeEvent, getOrderForUser, listOrdersForUser, recordOrderPaymentReview, updateDemoOrderStatus, attachStripeUpgradeInvoice,
  authorizeCheckoutAction, listPendingUpgradesAfterSecondCategory, listStripeCheckoutConflicts, matchesStripeCheckoutQuote,
  type ProductOrder, type ProductPlan, type ProductQuote } from "./productStore";

type OwnedOrder = ProductOrder & { plan: ProductPlan | null };
const identity = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;
const deadline = (seconds: number | null | undefined) => seconds && Number.isFinite(seconds) ? new Date(seconds * 1000).toISOString() : null;

export function projectManagedOrder(order: OwnedOrder): ManagedOrder {
  const review = order.paymentReview;
  const sync = order.reconciliation;
  const pending = order.status === "pending";
  const deadlines = [order.checkoutExpiresAt, review?.expiresAt].filter((value): value is string => Boolean(value));
  const expiresAt = pending ? deadlines.sort()[0] || null : null;
  const pendingState = sync?.paymentConfirmed ? "synchronising" : sync?.state === "review" ? "unavailable" : review?.state || "unverified";
  const state = order.status === "pending" ? pendingState
    : order.status === "canceled" && !order.cancellation && !order.closureIntent && order.lastStripeStatus === "expired" ? "expired" : order.status;
  const actionable = pending && state === "awaiting_payment" && !paymentProtected(order)
    && (!expiresAt || Date.parse(expiresAt) > Date.now());
  return { id: order.id, feedback: paymentFeedback(order), name: order.price?.productName || order.plan?.name || order.planId,
    kind: order.kind || "purchase", status: order.status, state, amountMinor: order.amountMinor, currency: order.currency,
    termMonths: order.price?.termMonths || order.plan?.termMonths || null, createdAt: order.createdAt,
    expiresAt, checkedAt: review?.checkedAt || order.lastSyncedAt || null,
    reason: order.status === "pending" ? review?.reason || null : null,
    ...(pending && sync?.paymentConfirmed && { paymentConfirmed: true }),
    ...(pending && sync?.state === "retry" && sync.nextRetryAt && { recoveryScheduled: true }),
    ...(actionable && order.checkoutPaymentAttempt?.state === "failed" && order.checkoutPaymentAttempt.canRetry && { paymentDeclined: true }),
    canResume: actionable && !review?.checkoutCurrencyUnconfirmed && !order.closureIntent, canCancel: actionable };
}

export async function listManagedOrders(userId: string) {
  return (await listOrdersForUser(userId)).map(projectManagedOrder);
}

export async function returnOrderStatus(userId: string, orderId: string) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(orderId)) throw new OrderManagementError("invalid_request", 400);
  const order = await readOrderStatus(userId, orderId);
  if (!order) throw new OrderManagementError("not_found", 404);
  return order;
}

// Coalesce only concurrent learner checks. Never cache a completed Stripe response
// or throttle signed deliveries, operator actions, cancellations or internal recovery.
const checks = new Map<string, { since: number; pending?: Promise<OrderActionResult> }>();
const learners = new Map<string, number[]>();
const checkWindowMs = 10000;
export function checkLearnerOrder(userId: string, orderId: string) {
  const key = JSON.stringify([userId, orderId]);
  const existing = checks.get(key);
  if (existing?.pending) return existing.pending;
  const now = performance.now();
  const attempts = (learners.get(userId) ?? []).filter(time => time > now - checkWindowMs);
  if ((existing && now - existing.since < 1500) || attempts.length >= 8 || checks.size >= 4096) {
    throw new OrderManagementError("payment_unavailable", 429);
  }
  attempts.push(now);
  learners.set(userId, attempts);
  const entry: { since: number; pending?: Promise<OrderActionResult> } = { since: now };
  entry.pending = manageOrderPayment(userId, orderId, "check").finally(() => {
    entry.pending = undefined;
    if (performance.now() - now >= checkWindowMs && checks.get(key) === entry) checks.delete(key);
  });
  checks.set(key, entry);
  setTimeout(() => {
    if (checks.get(key) === entry && !entry.pending) checks.delete(key);
    if (learners.get(userId) === attempts) learners.delete(userId);
  }, checkWindowMs).unref();
  return entry.pending;
}

function hostedUrl(value: string | null | undefined, kind: "checkout" | "invoice") {
  if (!value) throw new IdentityMismatch();
  let url: URL;
  try { url = new URL(value); } catch { throw new IdentityMismatch(); }
  if (url.origin !== (kind === "checkout" ? "https://checkout.stripe.com" : "https://invoice.stripe.com") || url.username || url.password) throw new IdentityMismatch();
  return value;
}

export async function invoiceProcessing(invoiceId: string) {
  const stripe = getStripe();
  const payments = await stripe.invoicePayments.list({ invoice: invoiceId, limit: 10 });
  if (payments.has_more) throw new IdentityMismatch();
  if (payments.data.some(row => row.status === "paid")) return true;
  if (payments.data.some(row => row.status !== "canceled" && !identity(row.payment.payment_intent))) throw new IdentityMismatch();
  const intents = payments.data.filter(payment => payment.status !== "canceled").map(payment => identity(payment.payment.payment_intent)).filter((id): id is string => Boolean(id));
  const states = await Promise.all(intents.map(id => stripe.paymentIntents.retrieve(id)));
  if (states.some((payment, index) => payment.id !== intents[index])) throw new IdentityMismatch();
  return states.some(payment => ["processing", "succeeded", "requires_capture"].includes(payment.status));
}

async function checkoutProcessing(session: Stripe.Checkout.Session) {
  const stripe = getStripe();
  const payment = typeof session.payment_intent === "string" ? await stripe.paymentIntents.retrieve(session.payment_intent) : session.payment_intent;
  if (payment && ["processing", "succeeded", "requires_capture"].includes(payment.status)) return true;
  if (!session.subscription || session.mode !== "subscription") return false;
  const subscription = typeof session.subscription === "string" ? await stripe.subscriptions.retrieve(session.subscription) : session.subscription;
  const invoice = typeof subscription.latest_invoice === "string" ? await stripe.invoices.retrieve(subscription.latest_invoice) : subscription.latest_invoice;
  if (!invoice) throw new IdentityMismatch();
  return invoice.status === "paid" || await invoiceProcessing(invoice.id);
}

/** These actions always operate on the account-owned provider identity, never a Quote or client price. */
export async function manageOrderPayment(userId: string, orderId: string, action: OrderAction,
  options?: { locale?: "en-GB" | "zh-CN"; actor?: { id: string; role: "operator" }; resumeOnly?: boolean; replaceUnlocked?: boolean;
    closureReason?: NonNullable<ProductOrder["closureIntent"]>["reason"]; replacementQuoteId?: string; recoverClosure?: boolean }): Promise<OrderActionResult> {
  const actor = options?.actor;
  let order = await getOrderForUser(userId, orderId);
  if (!order) throw new OrderManagementError("not_found", 404);
  if (order.status !== "pending") return { order: projectManagedOrder(order) };
  // Never let a stale provider read dismiss confirmed payment evidence or
  // resolve a manual review through a learner's resume/cancel action.
  if (order.paymentReview?.paidMismatch || order.reconciliation?.paymentConfirmed || order.reconciliation?.state === "review") {
    return { order: projectManagedOrder(order) };
  }
  const previousIntent = options?.recoverClosure ? order.closureIntent : undefined;
  if (previousIntent) action = "cancel";
  let closureReason = options?.closureReason;
  if (order.checkoutPaymentAttempt?.state === "processing" && order.status === "pending"
    && order.stripeCheckoutSessionId && order.checkoutPaymentAttempt.paymentIntentId) {
    try { order = await refreshProcessingAttempt(order); }
    catch (error) {
      // No action can be authorised on a failed lookup. Still reconcile a payment
      // which won the race with the earlier attempt.
      if (!(error instanceof IdentityMismatch || error instanceof PaidAmountMismatch)) {
        await recordOrderPaymentReview(userId, orderId, { state: "unavailable", reason: "provider_unavailable",
          checkedAt: new Date().toISOString(), expiresAt: null, providerStatus: null }, "check");
        return { order: projectManagedOrder(await getOrderForUser(userId, orderId) ?? order) };
      }
      action = "check";
    }
    if (order.status !== "pending") return { order: projectManagedOrder(order) };
  }
  if (paymentProtected(order)) action = "check";
  else if (order.kind === "upgrade" && action !== "cancel" && (await listPendingUpgradesAfterSecondCategory(userId)).some(item => item.id === orderId)) {
    if (options?.resumeOnly) return { order: { ...projectManagedOrder(order), canResume: false, canCancel: false } };
    closureReason = "upgrade_no_longer_eligible";
    action = "cancel";
  }
  const actorId = previousIntent?.actorId || actor?.id || userId;
  const actorRole = previousIntent?.actorRole || (actor ? "operator" : "learner");
  const requestClosure = (current: ProductOrder) => authorizeCheckoutAction(current, previousIntent || {
    actorId, actorRole, requestedAt: new Date().toISOString(), replacementQuoteId: options?.replacementQuoteId,
    reason: closureReason || (options?.replacementQuoteId ? "replaced_by_new_order" : "customer_canceled"),
  });
  const review: PaymentReview = { state: "unavailable", checkedAt: new Date().toISOString(), expiresAt: null, providerStatus: null, reason: null };
  let checkoutUrl: string | undefined;
  let closureRequested = false;
  let categoryBuyerId: string | undefined;
  try {
    if (order.paymentMode === "stripe" && !order.upgradeProration && !order.stripeCheckoutSessionId && order.checkoutCreation) {
      await recoverCheckout(order);
      order = await getOrderForUser(userId, orderId);
      if (!order) throw new OrderManagementError("not_found", 404);
      if (order.status !== "pending") return { order: projectManagedOrder(order) };
    }
    if (order.paymentMode === "demo") {
      if (action === "cancel") { closureRequested = true; await updateDemoOrderStatus(userId, orderId, "canceled", "customer_canceled"); }
      review.state = "awaiting_payment";
      review.providerStatus = "demo";
      if (action === "resume") checkoutUrl = `/${options?.locale === "zh-CN" ? "zh-CN" : "en-GB"}/portal/payment/checkout?orderId=${encodeURIComponent(order.id)}`;
    } else if (order.upgradeProration) {
      const stripe = getStripe(), snapshot = order.upgradeProration;
      const subscription = await stripe.subscriptions.retrieve(snapshot.subscriptionId);
      if (!subscription || subscription.id !== snapshot.subscriptionId || identity(subscription.customer) !== snapshot.customerId) throw new IdentityMismatch();
      let invoiceId = order.stripeInvoiceId;
      // Recover a response lost after Stripe created the upgrade Invoice. Never create another one.
      if (!invoiceId) {
        const candidateId = identity(subscription.latest_invoice);
        const candidate = candidateId ? await stripe.invoices.retrieve(candidateId) : null;
        if (candidate && candidate.created >= Math.floor(Date.parse(order.createdAt) / 1000)) {
          validateInvoice(candidate, snapshot);
          await attachStripeUpgradeInvoice(userId, orderId, candidate.id);
          invoiceId = candidate.id;
          order.stripeInvoiceId = invoiceId;
        }
      }
      if (!invoiceId) { review.reason = "missing_payment"; }
      else {
        let invoice = await stripe.invoices.retrieve(invoiceId);
        if (!invoice || invoice.id !== invoiceId) throw new IdentityMismatch();
        try { validateInvoice(invoice, snapshot); } catch { throw new IdentityMismatch(); }
        if (invoice.status === "open" && subscription.pending_update
          && subscription.items.data.length === 1 && subscription.items.data[0].price.id === snapshot.sourcePriceId) {
          // A PaymentIntent processing in the background cannot be safely canceled/retried.
          const processing = await invoiceProcessing(invoice.id);
          review.state = processing ? "processing" : "awaiting_payment";
          review.expiresAt = deadline(subscription.pending_update.expires_at);
          if (!processing && action === "cancel" && await requestClosure(order)) {
            closureRequested = true;
            try { await stripe.invoices.voidInvoice(invoice.id, {}, { idempotencyKey: `learning-guide-order-cancel-${order.id}` }); }
            catch { /* A concurrent payment may have won; retrieve before deciding. */ }
            invoice = await stripe.invoices.retrieve(invoice.id);
            if (invoice.status === "open" && await invoiceProcessing(invoice.id)) review.state = "processing";
          } else if (!processing && action === "resume" && await authorizeCheckoutAction(order)) checkoutUrl = hostedUrl(invoice.hosted_invoice_url, "invoice");
        } else review.state = invoice.status === "paid" ? "synchronising" : "processing";
        review.providerStatus = invoice.status;
        try {
          await reconcileStripeUpgradeInvoice({ id: `order-review:${order.id}:${invoice.id}:${invoice.status}`, type: "order.invoice.retrieved" }, invoice);
        } catch {
          if (invoice.status !== "paid") throw new IdentityMismatch();
          review.state = "synchronising"; review.reason = "fulfilment_pending";
        }
      }
    } else if (order.stripeCheckoutSessionId) {
      const stripe = getStripe();
      const fulfilmentCheck = action === "check" && (order.kind === "purchase" || Boolean(order.upgradeCredit));
      let session = fulfilmentCheck ? await retrieveCheckoutForFulfilment(order.stripeCheckoutSessionId)
        : await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId, { expand: ["line_items", "payment_intent"] });
      validateCheckout(order, session);
      review.providerStatus = session.status;
      review.expiresAt = deadline(session.expires_at);
      const openForTrial = order.kind === "trial_activation" && order.amountMinor === 0 && session.payment_status === "no_payment_required";
      if (session.status === "open" && (session.payment_status === "unpaid" || openForTrial) && !await checkoutProcessing(session)) {
        review.state = "awaiting_payment";
        if (!isUsdCheckout(session)) review.checkoutCurrencyUnconfirmed = true;
        // Only a confirmed purchase can retire a verified unpaid Session with no usable payment link.
        if (action === "resume" && options?.replaceUnlocked && !options.resumeOnly && (review.checkoutCurrencyUnconfirmed || !session.url && order.kind !== "trial_activation")) action = "cancel";
        if (action === "cancel" && await requestClosure(order)) {
          closureRequested = true;
          try { await stripe.checkout.sessions.expire(session.id, {}, { idempotencyKey: `learning-guide-order-cancel-${order.id}` }); }
          catch { /* A concurrent completion/expiration is reconciled below. */ }
          session = await stripe.checkout.sessions.retrieve(session.id, { expand: ["line_items", "payment_intent"] });
          validateCheckout(order, session);
          review.providerStatus = session.status;
          if (session.status !== "open" || session.payment_status !== "unpaid") review.state = session.status === "complete" && session.payment_status !== "unpaid" ? "synchronising" : "processing";
          // Re-read a processing intent if completion started while cancellation was in flight.
          if (session.status === "open" && await checkoutProcessing(session)) review.state = "processing";
        } else if (action === "resume" && !review.checkoutCurrencyUnconfirmed && session.url) hostedUrl(session.url, "checkout");
      } else review.state = session.status === "complete" && session.payment_status !== "unpaid" ? "synchronising" : "processing";
      try {
        // A still-open Session can change while checking a payment attempt or cancelling.
        if (session.status !== "expired" && !(fulfilmentCheck && session.status === "complete" && session.payment_status === "paid")) {
          session = await retrieveCheckoutForFulfilment(session.id);
          validateCheckout(order, session);
        }
        if (session.status === "expired" && (session.payment_status === "paid" || await checkoutProcessing(session))) throw new IdentityMismatch();
        if (session.status === "open" && review.state === "awaiting_payment") {
          if (!isUsdCheckout(session)) review.checkoutCurrencyUnconfirmed = true;
          if (session.payment_status !== "unpaid" && !(openForTrial && session.payment_status === "no_payment_required")
            || await checkoutProcessing(session)) review.state = "processing";
          else if (action === "resume" && !review.checkoutCurrencyUnconfirmed && session.url && await authorizeCheckoutAction(order)) {
            checkoutUrl = hostedUrl(session.url, "checkout");
          }
        }
        review.providerStatus = session.status;
        const event = { id: `order-review:${order.id}:${session.id}:${session.status}:${session.payment_status}`, type: "order.checkout.retrieved" };
        const result = await reconcileRetrievedCheckout(event, session);
        if ("categoryBuyerId" in result && typeof result.categoryBuyerId === "string") categoryBuyerId = result.categoryBuyerId;
      } catch (error) {
        if (error instanceof PaidAmountMismatch) throw error;
        if (session.status !== "complete" || session.payment_status === "unpaid") throw error;
        review.state = "synchronising"; review.reason = "fulfilment_pending";
      }
    } else { review.reason = "missing_payment"; }
  } catch (error) {
    review.state = "unavailable";
    if (error instanceof PaidAmountMismatch) review.paidMismatch = true;
    review.reason = error instanceof IdentityMismatch ? "identity_mismatch" : "provider_unavailable";
    checkoutUrl = undefined;
  }
  review.checkedAt = new Date().toISOString();
  await recordOrderPaymentReview(userId, orderId, review, action, actorId, actorRole, closureRequested);
  order = await getOrderForUser(userId, orderId);
  if (!order) throw new OrderManagementError("not_found", 404);
  if (categoryBuyerId) await closeUpgradesAfterSecondCategory(categoryBuyerId);
  const projected = projectManagedOrder(order);
  return { order: projected, ...(checkoutUrl && projected.canResume ? { checkoutUrl } : {}) };
}

export async function closeUpgradesAfterSecondCategory(userId: string) {
  const results = await Promise.all((await listPendingUpgradesAfterSecondCategory(userId))
    .map(order => manageOrderPayment(userId, order.id, "cancel", { closureReason: "upgrade_no_longer_eligible" })));
  return results.every(({ order }) => order.status !== "pending");
}

async function refreshProcessingAttempt(order: OwnedOrder) {
  const attempt = order.checkoutPaymentAttempt!;
  const stripe = getStripe(), intentId = attempt.paymentIntentId!;
  const session = await stripe.checkout.sessions.retrieve(order.stripeCheckoutSessionId!, { expand: ["line_items"] });
  if (session.status !== "open" || session.payment_status !== "unpaid" || !isUsdCheckout(session)) return order;
  validateCheckout(order, session);
  const bound = identity(session.payment_intent);
  if (bound && bound !== intentId) return order;
  if (!bound) {
    const links = await stripe.checkout.sessions.list({ payment_intent: intentId, limit: 2 });
    if (links.has_more || links.data.length !== 1 || links.data[0].id !== session.id) return order;
  }
  const intent = await stripe.paymentIntents.retrieve(intentId);
  if (intent.id !== intentId || intent.currency !== order.currency || intent.amount !== order.amountMinor ||
    intent.livemode !== session.livemode || !["requires_payment_method", "requires_action"].includes(intent.status)) return order;
  // Compare the previous event in the write transaction so a newer attempt always wins.
  await applyVerifiedStripeEvent({ id: "recheck:" + attempt.eventId, type: "order.attempt.retrieved",
    action: "checkout_attempt", sessionId: session.id, orderId: order.id, previousCheckoutAttemptId: attempt.eventId,
    checkoutAttempt: { state: "failed", attemptedAt: attempt.attemptedAt, paymentIntentId: intentId, canRetry: true,
      ...(intent.status === "requires_payment_method" && { failureReason: "payment_failed" as const }) } });
  return await getOrderForUser(order.userId, order.id) ?? order;
}

function closedUnpaid(order: ManagedOrder) {
  return order.status === "canceled" || order.status === "failed";
}

/** Resolve owned conflicts using Stripe before the store reserves a new order. */
export async function resolvePendingStripePayment(userId: string, quote: ProductQuote, plan: ProductPlan,
  ownOrder: ProductOrder | undefined, locale: "en-GB" | "zh-CN", resumeOnly = false, fresh = false) {
  const paidResult = (order: ProductOrder) => ({ order, checkoutUrl: `/${locale}/account/my-learning/subscription?orderId=${encodeURIComponent(order.id)}` });
  if (ownOrder?.status === "paid") return paidResult(ownOrder);
  const conflicts = await listStripeCheckoutConflicts(userId, quote, plan, fresh && !resumeOnly && !ownOrder);
  const blockingError = (id: string, current?: ManagedOrder) => new PaymentError(
    quote.kind === "upgrade" ? "upgrade_in_progress" : "payment_pending", 409, undefined, id,
    current?.feedback === "review" || current?.state === "processing" || current?.state === "synchronising",
  );
  if (ownOrder && ownOrder.status !== "pending") throw new PaymentError("quote_expired");
  const pending = ownOrder ? [ownOrder, ...conflicts] : conflicts;
  const matching = pending.find(order => matchesStripeCheckoutQuote(order, quote));
  const superseded = pending.filter(order => order.id !== matching?.id);
  if (resumeOnly && (!(matching?.stripeCheckoutSessionId || matching?.checkoutCreation) || superseded.length)) return null;

  const open = [];
  for (const order of superseded) {
    const checked = (await manageOrderPayment(userId, order.id, "check")).order;
    if (closedUnpaid(checked)) continue;
    if (checked.status === "paid" || checked.status === "refunded") throw new PaymentError("quote_expired", 409, undefined, order.id);
    if (checked.state !== "awaiting_payment" || !checked.canCancel) throw blockingError(order.id, checked);
    open.push(order);
  }

  let resume: Awaited<ReturnType<typeof manageOrderPayment>> | undefined;
  if (matching?.stripeCheckoutSessionId || matching?.checkoutCreation && (resumeOnly || matching.id !== ownOrder?.id)) {
    resume = await manageOrderPayment(userId, matching.id, "resume", { locale, resumeOnly,
      replaceUnlocked: !resumeOnly && Date.parse(quote.expiresAt) > Date.now(), replacementQuoteId: quote.id });
    if (resume.order.status === "paid") {
      const paid = await getOrderForUser(userId, matching.id);
      if (paid) return paidResult(paid);
    }
    if (resumeOnly && !resume.checkoutUrl && resume.order.state === "awaiting_payment") return null;
    if (!resume.checkoutUrl && matching.id === ownOrder?.id && !(Date.parse(quote.expiresAt) > Date.now())
      && (closedUnpaid(resume.order) || resume.order.state === "awaiting_payment")) throw new PaymentError("quote_expired");
    if (!resume.checkoutUrl && !closedUnpaid(resume.order)) throw blockingError(matching.id, resume.order);
    if (!resume.checkoutUrl && matching.id === ownOrder?.id && (resumeOnly || resume.order.state !== "canceled")) throw new PaymentError("quote_expired");
  } else if (matching && matching.id !== ownOrder?.id) {
    throw blockingError(matching.id);
  }

  for (const order of open) {
    const closed = (await manageOrderPayment(userId, order.id, "cancel", {
      replacementQuoteId: quote.id, closureReason: order.planId === quote.planId ? "price_changed" : "replaced_by_new_order",
    })).order;
    if (closed.status === "paid" || closed.status === "refunded") throw new PaymentError("quote_expired", 409, undefined, order.id);
    if (!closedUnpaid(closed)) throw blockingError(order.id, closed);
  }
  if (resume?.checkoutUrl && matching) {
    const order = await getOrderForUser(userId, matching.id);
    if (order?.status === "paid") return paidResult(order);
    if (order?.status === "pending" && projectManagedOrder(order).canResume && await authorizeCheckoutAction(order)) return { order, checkoutUrl: resume.checkoutUrl };
    throw new PaymentError("quote_expired");
  }
  return null;
}
