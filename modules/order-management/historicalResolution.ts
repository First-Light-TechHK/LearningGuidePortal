import { BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import type { ProductData, ProductOrder, ProductPlan } from "@/contracts/product";
import { historicalPaymentOptions, inspectHistoricalPayment, type HistoricalAction } from "@/services/historicalPayment";
import { addOrderActivity, editProductData, entitlementForPlan, readProductData,
  recordOrderActivity, subscriptionForPlan } from "@/services/productStore";
import { visibleStripeOrder } from "./backofficeLifecycle";
import { backofficeOrderDetail } from "./backofficeService";

type Evidence = Awaited<ReturnType<typeof inspectHistoricalPayment>>;

function requireMatch(value: unknown): asserts value {
  if (!value) throw new BackofficeOrderProblem("sync_conflict");
}

function reviewedOrder(data: ProductData, id: string, action: HistoricalAction, revision: string) {
  const order = data.orders.find(item => item.id === id && visibleStripeOrder(item));
  if (!order) throw new BackofficeOrderProblem("order_not_found");
  if (order.historicalResolution?.action === action && revision === order.historicalResolution.revision) return;
  const options = historicalPaymentOptions(order);
  requireMatch(revision === options.reviewRevision &&
    (action === "accept_historical" ? options.canAcceptHistoricalPayment : options.canVerifyMismatchedRefund));
  return order;
}

function overlaps(a: ProductPlan, b: ProductPlan, data: ProductData) {
  if (a.id === b.id || a.scope === "everything" || b.scope === "everything") return true;
  if (a.scope === "category" && b.scope === "category") return (a.scopeId || a.category) === (b.scopeId || b.category);
  if (a.scope !== "category" && b.scope !== "category")
    return (a.scopeId || a.courseId) === (b.scopeId || b.courseId) || a.courseId === "*" || b.courseId === "*";
  const [course, category] = a.scope === "category" ? [b, a] : [a, b];
  const target = data.courses.find(item => item.id === (course.scopeId || course.courseId));
  return !target || target.category === (category.scopeId || category.category);
}

function accept(data: ProductData, order: ProductOrder, proof: Evidence) {
  const { userId, planId } = order, plan = order.planSnapshot || data.plans.find(item => item.id === planId);
  requireMatch(plan && plan.id === planId && plan.termMonths === order.price?.termMonths &&
    !order.refundedAmountMinor && !order.stripeRefundChargeId && !order.closureIntent &&
    data.users.some(user => user.id === userId && user.status === "active"));
  const start = Date.parse(proof.start), end = Date.parse(proof.end);
  requireMatch(start <= Date.now());
  for (const item of data.subscriptions) {
    requireMatch(item.stripeSubscriptionId !== proof.subId);
    const through = item.state === "grace" ? item.graceEndsAt || item.validTo : item.validTo;
    if (item.userId !== userId || item.terminatedByRefundOrderId ||
      Date.parse(item.validFrom) >= end || Date.parse(through) <= start) continue;
    const other = data.plans.find(candidate => candidate.id === item.planId);
    requireMatch(other && !overlaps(plan, other, data));
  }
  for (const other of data.orders) {
    if (other.id === order.id || other.userId !== userId || other.status === "refunded" ||
      other.status !== "pending" && other.status !== "paid" && !other.reconciliation?.paymentConfirmed) continue;
    if (other.status === "paid" &&
      (Date.parse(other.servicePeriodEnd || "") <= start || Date.parse(other.servicePeriodStart || "") >= end)) continue;
    const otherPlan = other.planSnapshot || data.plans.find(item => item.id === other.planId);
    requireMatch(otherPlan && !overlaps(plan, otherPlan, data));
  }
  requireMatch(!data.entitlements.some(grant => grant.sourceOrderId === order.id));
  order.status = "paid";
  // Do not grant a new period starting on the operator's date.
  if (end <= Date.now()) return;
  const subscription = subscriptionForPlan(userId, plan, "purchase", proof.start, proof.end, {
    stripeEnvironment: order.stripeEnvironment, stripeSubscriptionId: proof.subId, stripeCustomerId: proof.customer,
    state: "cancel_at_period_end", cancelAtPeriodEnd: true,
  });
  data.subscriptions.unshift(subscription);
  data.entitlements.push(entitlementForPlan(userId, plan, "purchase", proof.end, subscription.id, order.id));
}

function confirmRefund(data: ProductData, order: ProductOrder, proof: Evidence, now: string) {
  const bound = data.subscriptions.filter(item => item.stripeSubscriptionId === proof.subId);
  const owned = data.entitlements.filter(item => item.sourceOrderId === order.id);
  requireMatch(bound.length <= 1 && owned.length <= 1);
  if (bound.length) {
    const sub = bound[0];
    requireMatch(order.historicalResolution?.action === "accept_historical" &&
      sub.userId === order.userId && sub.planId === order.planId && sub.stripeCustomerId === proof.customer &&
      sub.source === "purchase" && sub.validFrom === proof.start && sub.validTo === proof.end &&
      !sub.supersededBy && !sub.terminatedByRefundOrderId && owned.length === 1 && owned[0].subscriptionId === sub.id &&
      owned[0].userId === order.userId && owned[0].source === "purchase" && owned[0].validTo === proof.end &&
      !data.entitlements.some(item => item.subscriptionId === sub.id && item.sourceOrderId !== order.id));
    sub.terminatedByRefundOrderId = order.id;
    sub.state = "expired";
    owned[0].state = "revoked";
  } else requireMatch(!owned.length);
  order.status = "refunded";
  order.stripeRefundChargeId = proof.chargeId;
  order.refundedAmountMinor = proof.refundedMinor;
  order.refundConfirmedAt = now;
}

export async function resolveHistoricalPayment(id: string, operatorId: string, action: HistoricalAction, revision: string) {
  const candidate = reviewedOrder(await readProductData(), id, action, revision);
  if (candidate) {
    try {
      const proof = await inspectHistoricalPayment(candidate, action);
      await editProductData(data => {
        const order = reviewedOrder(data, id, action, revision);
        if (!order) return;
        requireMatch(!data.orders.some(item => item.id !== id && (item.stripeInvoiceId === proof.invoiceId ||
          item.stripeRefundChargeId === proof.chargeId || item.historicalResolution?.chargeId === proof.chargeId ||
          item.stripePaymentIntentId === proof.intentId || item.stripeCheckoutSessionId === order.stripeCheckoutSessionId ||
          item.reconciliation?.actualPaymentIntentId === proof.intentId || item.reconciliation?.actualInvoiceId === proof.invoiceId ||
          item.stripeSubscriptionId === proof.subId || item.reconciliation?.actualSubscriptionId === proof.subId)));
        const previousStatus = order.status, now = new Date().toISOString();
        if (action === "accept_historical") accept(data, order, proof);
        else confirmRefund(data, order, proof, now);
        order.historicalResolution = { action, resolvedAt: now, operatorId, revision, chargeId: proof.chargeId };
        order.stripeInvoiceId = proof.invoiceId;
        order.stripePaymentIntentId = proof.intentId;
        order.stripeSubscriptionId = proof.subId;
        order.paidAt = proof.paidAt;
        order.lastStripeStatus = "paid";
        order.servicePeriodStart = proof.start;
        order.servicePeriodEnd = proof.end;
        order.lastSyncedAt = now;
        order.exceptionCode = null;
        order.failureReason = null;
        delete order.paymentReview;
        delete order.closureIntent;
        order.reconciliation = { ...order.reconciliation, state: "synced", checkedAt: now, lastSuccessfulSyncAt: now,
          actualPaidAt: proof.paidAt, actualPaymentIntentId: proof.intentId, actualInvoiceId: proof.invoiceId,
          actualCustomerId: proof.customer, actualSubscriptionId: proof.subId,
          retryCount: 0, nextRetryAt: undefined, errorCode: undefined, renewalRisk: false, renewalAt: undefined,
          renewalAmountMinor: undefined, renewalCurrency: undefined };
        addOrderActivity(data, { orderId: id, operatorId, actorRole: "operator", action, reason: "payment_mismatch",
          previousStatus, newStatus: order.status, result: "succeeded", providerReference: proof.chargeId });
      });
    } catch (error) {
      await recordOrderActivity({ orderId: id, operatorId, actorRole: "operator", action, reason: "payment_unverified",
        result: "failed", providerReference: null });
      if (error instanceof BackofficeOrderProblem) throw new BackofficeOrderProblem("sync_conflict");
      throw error;
    }
  }
  return { order: await backofficeOrderDetail(id, 2) };
}
