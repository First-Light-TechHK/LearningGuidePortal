import { createHash, randomUUID } from "node:crypto";
import { BackofficeOrderProblem, type RefundImpact, type RefundPreview } from "@/contracts/backoffice-orders";
import { addOrderActivity, editProductData, finishRefund, readProductData, recordOrderActivity, refundContext } from "@/services/productStore";
import { inspectRefundPayment, inspectRefundSubscription, stopRefundedSubscription } from "@/services/stripeOrderRefund";

type Context = ReturnType<typeof refundContext>;

function snapshot({ order, grants, subscription, customer, historical }: Context) {
  return JSON.stringify([order.id, order.userId, order.planId, order.amountMinor, order.currency, order.status, order.servicePeriodStart,
    order.servicePeriodEnd, order.stripeInvoiceId, order.stripePaymentIntentId, order.stripeCheckoutSessionId, order.stripeSubscriptionId,
    subscription.id, customer, historical, grants.map(item => item.id).sort()]);
}

async function inspect(orderId: string) {
  const data = await readProductData();
  const context = refundContext(data, orderId);
  const { order, customer, historical, grants } = context;
  if (order.refundOperation?.completedAt) throw new BackofficeOrderProblem("order_not_paid");
  if (order.refundOperation && Date.parse(order.refundOperation.leaseUntil) > Date.now()) throw new BackofficeOrderProblem("refund_in_progress");
  try {
    const payment = await inspectRefundPayment(order, customer);
    const preview: RefundPreview = { result: payment.result, amountMinor: order.amountMinor, refundedMinor: payment.refundedMinor };
    const local = snapshot(context);
    if (payment.result === "full") {
      if (data.orders.some(item => item.id !== orderId && (item.stripeRefundChargeId === payment.chargeId
        || item.stripePaymentIntentId === payment.intentId
        || payment.invoiceId && item.stripeInvoiceId === payment.invoiceId))) throw new BackofficeOrderProblem("refund_review");
      const cancel = !historical && await inspectRefundSubscription(order, customer, payment.invoiceId, payment.live);
      const impact: RefundImpact = historical ? "historical" : cancel ? (order.status === "refunded" ? "repair" : "cancel")
        : grants.some(item => item.state === "active") ? "revoke" : "record";
      preview.impact = impact;
      preview.revision = createHash("sha256").update(JSON.stringify([local, payment.invoiceId, payment.intentId, payment.chargeId, impact])).digest("hex");
    }
    return { preview, context, local, payment };
  } catch (error) {
    if (error instanceof BackofficeOrderProblem) throw error;
    throw new BackofficeOrderProblem("refund_unavailable");
  }
}

export async function previewOrderRefund(orderId: string) {
  return (await inspect(orderId)).preview;
}

export async function executeOrderRefund(orderId: string, operatorId: string, revision: string) {
  const prior = (await readProductData()).orders.find(item => item.id === orderId)?.refundOperation;
  if (prior?.completedAt) return { duplicate: true };
  let check: Awaited<ReturnType<typeof inspect>>;
  try {
    check = await inspect(orderId);
    if (check.preview.result !== "full") throw new BackofficeOrderProblem("refund_unverified");
    if (check.preview.revision !== revision) throw new BackofficeOrderProblem("refund_changed");
  } catch (error) {
    if (error instanceof BackofficeOrderProblem && !["order_not_found", "refund_in_progress"].includes(error.code)) {
      await recordOrderActivity({ orderId, operatorId, actorRole: "operator", action: "confirm_refund", result: "failed",
        reason: error.code, providerReference: null, accessResult: "failed" });
    }
    throw error;
  }
  const { preview, payment, local, context } = check;
  const stopRenewal = preview.impact === "cancel" || preview.impact === "repair";
  const operationId = randomUUID();
  // The lease survives process loss. A retry always reads Stripe again before attempting cancellation.
  const claimed = await editProductData(data => {
    const current = refundContext(data, orderId);
    const { order, subscription, grants } = current;
    const existing = order.refundOperation;
    if (existing?.completedAt) return false;
    if (existing && Date.parse(existing.leaseUntil) > Date.now()) throw new BackofficeOrderProblem("refund_in_progress");
    if (snapshot(current) !== local || (existing && existing.chargeId !== payment.chargeId)) throw new BackofficeOrderProblem("refund_changed");
    order.refundOperation = { id: operationId, chargeId: payment.chargeId, subscriptionId: subscription.id,
      grantIds: grants.map(item => item.id), stopRenewal, startedAt: new Date().toISOString(), leaseUntil: new Date(Date.now() + 120_000).toISOString() };
    addOrderActivity(data, { orderId, operatorId, actorRole: "operator", action: "confirm_refund", result: "processing",
      reason: preview.impact!, providerReference: payment.chargeId, deduplicationKey: operationId });
    return true;
  });
  if (!claimed) return { duplicate: true };
  try {
    if (stopRenewal) await stopRefundedSubscription(context.order, context.customer, payment.invoiceId, payment.live);
    await editProductData(data => {
      if (snapshot(refundContext(data, orderId)) !== local) throw new BackofficeOrderProblem("refund_changed");
      finishRefund(data, orderId, operatorId, operationId, payment);
    });
    return { duplicate: false, impact: preview.impact };
  } catch {
    await editProductData(data => {
      const task = data.orders.find(item => item.id === orderId)?.refundOperation;
      if (task?.id !== operationId || task.completedAt) return;
      task.leaseUntil = new Date().toISOString();
      addOrderActivity(data, { orderId, operatorId, actorRole: "operator", action: "confirm_refund", result: "failed",
        reason: "refund_incomplete", providerReference: payment.chargeId, accessResult: "failed" });
    });
    throw new BackofficeOrderProblem("refund_incomplete");
  }
}
