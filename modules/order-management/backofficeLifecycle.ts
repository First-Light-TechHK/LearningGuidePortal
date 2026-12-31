import type { BackofficeOrder, BackofficeOrderDetail, BackofficeOrderQuery } from "@/contracts/backoffice-orders";
import type { ProductData, ProductOrder } from "@/contracts/product";
import { optionalStripeSandboxEnvironment } from "@/services/stripeSandboxEnvironment";
import { historicalPaymentOptions } from "@/services/historicalPayment";

// Legacy operator notes are free text. Only expose recognised recovery codes.
const activityErrors = new Set([
  "payment_mismatch", "ownership_unverified", "duplicate_payment", "provider_unavailable", "provider_configuration",
  "rate_limited", "payment_unverified", "access_unresolved", "history_gap", "refund_review", "order_not_found", "payment_pending",
]);

export function visibleStripeOrder(order: ProductOrder) {
  return order.paymentMode === "stripe" && order.kind !== "trial_activation" && order.amountMinor > 0 &&
    (!order.stripeEnvironment || order.stripeEnvironment === optionalStripeSandboxEnvironment());
}

function syncStatus(order: ProductOrder): NonNullable<BackofficeOrder["syncStatus"]> {
  if (order.reconciliation) return order.reconciliation.state;
  if (order.status === "pending" && (order.closureIntent || order.paymentReview?.state === "synchronising" ||
    order.checkoutPaymentAttempt?.state === "synchronising")) return "syncing";
  if (order.exceptionCode || order.paymentReview?.state === "unavailable") return "review";
  return order.lastSyncedAt ? "synced" : "unverified";
}

// Build this once per snapshot. A newer renewal, retirement or historical period is
// not evidence of a missing grant for the current order.
export function activationPending(data: ProductData) {
  const now = Date.now();
  const subscriptions = new Map(data.subscriptions.filter(item => item.source === "purchase" && item.stripeSubscriptionId &&
    (!item.stripeEnvironment || item.stripeEnvironment === optionalStripeSandboxEnvironment()))
    .map(item => [item.stripeSubscriptionId, item]));
  const activated = new Set<string>();
  const legacy = new Set<string>();
  for (const grant of data.entitlements) {
    if (grant.source !== "purchase" || grant.state !== "active" || Date.parse(grant.validTo) <= now) continue;
    if (grant.sourceOrderId) activated.add(JSON.stringify([grant.userId, grant.sourceOrderId, grant.validTo]));
    else if (grant.subscriptionId) legacy.add(JSON.stringify([grant.userId, grant.subscriptionId, grant.validTo]));
  }
  return (order: ProductOrder) => {
    if (order.status !== "paid" || !order.servicePeriodEnd || !(Date.parse(order.servicePeriodEnd) > now) ||
      !order.stripeSubscriptionId || order.refundOperation || order.refundConfirmedAt) return false;
    const sub = subscriptions.get(order.stripeSubscriptionId);
    if (!sub) return true;
    if (sub.userId !== order.userId || sub.planId !== order.planId || sub.supersededBy || sub.terminatedByRefundOrderId ||
      sub.state === "grace" || sub.state === "expired" || Date.parse(sub.validTo) > Date.parse(order.servicePeriodEnd)) return false;
    return !activated.has(JSON.stringify([order.userId, order.id, order.servicePeriodEnd])) &&
      !legacy.has(JSON.stringify([order.userId, sub.id, order.servicePeriodEnd]));
  };
}

function cancellationAtRisk(order: ProductOrder) {
  const task = order.upgradeCancellation;
  return task?.state === "pending" && (task.attempts >= 3 ||
    Boolean(order.upgradeCredit && order.upgradeCredit.sourcePeriodEnd * 1000 <= Date.now() + 40 * 60_000));
}

function displayedStatus(order: ProductOrder, payment: BackofficeOrder["status"], awaitingAccess: boolean): NonNullable<BackofficeOrder["orderStatus"]> {
  if (order.status === "refunded") return "refunded";
  const sync = order.reconciliation;
  const mismatch = sync?.actualCurrency && sync.actualCurrency.toLowerCase() !== order.currency.toLowerCase() ||
    sync?.actualAmountMinor != null && !order.upgradeCredit && sync.actualAmountMinor !== order.amountMinor;
  if ((mismatch && order.historicalResolution?.action !== "accept_historical") || sync?.state === "review" ||
    sync?.renewalRisk || cancellationAtRisk(order) || order.paymentReview?.paidMismatch || order.exceptionCode === "status_mismatch" ||
    payment === "paid" && (order.status === "canceled" || order.status === "failed")) return "review";
  if (order.status === "canceled") {
    return order.closureReason === "checkout_expired" ||
      !order.closureReason && !order.cancellation && order.lastStripeStatus === "expired" ? "expired" : "canceled";
  }
  if (order.status === "failed") return "failed";
  if (order.status === "paid") return awaitingAccess ? "paid_pending_activation" : "paid";
  if (payment === "paid" || order.checkoutPaymentAttempt?.state === "synchronising" ||
    order.paymentReview?.state === "synchronising" && payment === "processing") return "paid_pending_activation";
  if (order.closureIntent || !order.stripeCheckoutSessionId && !order.stripeInvoiceId && order.checkoutCreation ||
    order.paymentReview?.reason === "provider_unavailable" || order.paymentReview?.reason === "missing_payment") return "processing";
  if (syncStatus(order) === "review") return "review";
  if (payment === "processing") return "processing";
  if (payment === "failed" && order.checkoutPaymentAttempt?.canRetry === false) return "failed";
  return "pending";
}

export function lifecycle(order: ProductOrder, row: BackofficeOrder, awaitingAccess: boolean): BackofficeOrder {
  const renewal = order.stripeSubscriptionId && order.stripeInvoiceId && !order.stripeCheckoutSessionId &&
    order.quoteId === `invoice_${order.stripeInvoiceId}`;
  // A verified charge may still be waiting for local fulfilment. Never infer it from a retry or a check.
  const status = order.reconciliation?.paymentConfirmed && order.status !== "refunded" ? "paid" : row.status;
  const paymentDate = status === "paid" || status === "refunded" ? order.paidAt || order.reconciliation?.actualPaidAt || null : null;
  const state = syncStatus(order);
  const orderStatus = displayedStatus(order, status, awaitingAccess);
  return {
    ...row, status, paymentStatus: status, paymentDate, paidAt: paymentDate,
    canRetryPayment: orderStatus === "pending" && status === "failed" && !!order.checkoutPaymentAttempt?.canRetry &&
      !order.closureIntent && !["review", "retry", "syncing"].includes(state) &&
      (!order.checkoutExpiresAt || Date.parse(order.checkoutExpiresAt) > Date.now()),
    requiresReview: orderStatus === "review",
    paymentAttemptAt: paymentDate || order.checkoutPaymentAttempt?.attemptedAt || null,
    orderStatus,
    orderType: order.kind === "upgrade" ? "upgrade" : renewal ? "renewal" : "purchase",
    syncStatus: state, createdAt: order.createdAt, checkoutExpiresAt: order.checkoutExpiresAt,
    actualAmountMinor: order.reconciliation?.actualAmountMinor, actualCurrency: order.reconciliation?.actualCurrency,
  };
}

export function matchesOrder(query: BackofficeOrderQuery, order: ProductOrder, row: BackofficeOrder) {
  if (query.orderStatus && row.orderStatus !== query.orderStatus ||
    query.orderType && row.orderType !== query.orderType ||
    query.syncStatus && row.syncStatus !== query.syncStatus ||
    query.issuesOnly && !row.requiresReview && row.orderStatus !== "paid_pending_activation" &&
      row.syncStatus !== "review" && row.syncStatus !== "retry") return false;
  if (!query.search) return true;
  if (query.version === 2 && [order.stripeCheckoutSessionId, order.stripeInvoiceId, order.stripePaymentIntentId,
    order.checkoutPaymentAttempt?.paymentIntentId, order.stripeSubscriptionId, order.reconciliation?.actualInvoiceId,
    order.reconciliation?.actualSubscriptionId, order.reconciliation?.actualPaymentIntentId].includes(query.search)) return true;
  const term = query.search.toLowerCase();
  return order.id.toLowerCase().includes(term) || row.studentEmail?.toLowerCase().includes(term);
}

export function lifecycleDetail(data: ProductData, order: ProductOrder): Partial<BackofficeOrderDetail> {
  const sync = order.reconciliation;
  const subscriptions = data.subscriptions.filter(subscription => subscription.userId === order.userId && subscription.source === "purchase" &&
    subscription.stripeSubscriptionId && subscription.stripeSubscriptionId === order.stripeSubscriptionId &&
    (!subscription.stripeEnvironment || subscription.stripeEnvironment === optionalStripeSandboxEnvironment()));
  const subscription = subscriptions.length === 1 ? subscriptions[0] : undefined;
  const entitlements = data.entitlements.filter(grant => grant.userId === order.userId && grant.source === "purchase" &&
    (grant.sourceOrderId ? grant.sourceOrderId === order.id : subscription && grant.subscriptionId === subscription.id &&
      grant.validTo === order.servicePeriodEnd));
  // An older billing period, upgrade or refund must not be judged by today's subscription alone.
  const current = order.status === "paid" && order.servicePeriodEnd && Date.parse(order.servicePeriodEnd) > Date.now() &&
    subscription && subscription.validTo === order.servicePeriodEnd && !subscription.supersededBy &&
    subscription.planId === order.planId && (subscription.state === "active" || subscription.state === "cancel_at_period_end");
  const consistent = current && entitlements.some(grant => grant.state === "active" && grant.validTo === order.servicePeriodEnd &&
    (!grant.subscriptionId || grant.subscriptionId === subscription?.id));
  const related = data.orders.filter(item => item.id !== order.id && item.userId === order.userId &&
    visibleStripeOrder(item) && (item.id === order.replacementOrderId || item.replacementOrderId === order.id ||
      sync?.relatedOrderIds?.includes(item.id) || item.reconciliation?.relatedOrderIds?.includes(order.id)));
  const cancellation = cancellationAtRisk(order);
  const issueReason = sync?.errorCode === "duplicate_payment" ? "duplicate_payment"
    : cancellation ? "upgrade_cancellation_pending"
    : sync?.renewalRisk ? "renewal_risk"
    : order.paymentReview?.paidMismatch || sync?.errorCode === "payment_mismatch" ? "payment_mismatch" : undefined;
  return {
    ...historicalPaymentOptions(order),
    canConfirmRefund: order.status === "paid" && !order.historicalResolution,
    ...(related.length > 0 && { relatedOrderIds: related.map(item => item.id) }),
    ...(cancellation && { upgradeCancellationPending: true }),
    ...(issueReason && { issueReason }),
    renewalRisk: sync?.renewalRisk,
    renewalAt: sync?.renewalAt || (cancellation && order.upgradeCredit ? new Date(order.upgradeCredit.sourcePeriodEnd * 1000).toISOString() : undefined),
    renewalAmountMinor: sync?.renewalAmountMinor, renewalCurrency: sync?.renewalCurrency,
    studentId: order.userId, checkoutCreatedAt: order.checkoutCreatedAt,
    termMonths: (order.planSnapshot ?? data.plans.find(plan => plan.id === order.planId))?.termMonths,
    checkoutStatus: sync?.checkoutStatus, stripePaymentStatus: sync?.paymentStatus, invoiceStatus: sync?.invoiceStatus,
    consistency: syncStatus(order) === "review" || (current && !consistent) ? "review"
      : sync?.state === "synced" && consistent ? "passed" : "unverified",
    closedAt: order.closedAt || order.cancellation?.createdAt, closureReason: order.closureReason,
    replacementOrderId: related.find(item => item.id === order.replacementOrderId)?.id,
    stripeCheckoutSessionId: order.stripeCheckoutSessionId || undefined,
    stripeSubscriptionId: order.stripeSubscriptionId || sync?.actualSubscriptionId || undefined, lastStripeStatus: order.lastStripeStatus || undefined,
    subscription: subscription && { id: subscription.id, state: subscription.state,
      validFrom: subscription.validFrom, validTo: subscription.validTo },
    entitlements: entitlements.map(({ id, state, validTo, sourceOrderId }) => ({ id, state, validTo, sourceOrderId })),
    checkedAt: sync?.checkedAt || order.paymentReview?.checkedAt || order.lastSyncedAt || undefined,
    lastSuccessfulSyncAt: sync?.lastSuccessfulSyncAt || (syncStatus(order) === "synced" ? order.lastSyncedAt || undefined : undefined),
    retryCount: sync?.retryCount, nextRetryAt: sync?.nextRetryAt, errorCode: sync?.errorCode || order.exceptionCode || undefined,
    activities: data.orderActivities.filter(activity => activity.orderId === order.id)
      .map(({ createdAt, action, result, operatorId, actorRole, previousStatus, newStatus, reason }) => ({
        createdAt, action, result, previousStatus, newStatus, operatorId: actorRole === "learner" ? undefined : operatorId,
        errorCode: reason && activityErrors.has(reason) ? reason : undefined,
      })).sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
  };
}
