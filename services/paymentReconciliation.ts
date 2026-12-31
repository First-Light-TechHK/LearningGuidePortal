import { randomUUID } from "node:crypto";
import { BackofficeOrderProblem } from "@/contracts/backoffice-orders";
import type { ProductData, ProductOrder } from "@/contracts/product";
import type { PaymentIssue, PaymentQueue, PaymentTask } from "@/contracts/reconciliation";
import { editPaymentQueue, ownsTask, readPaymentQueue, runClaimed } from "@/repositories/paymentQueueRepository";
import { addOrderActivity, editProductData, readProductData } from "./productStore";
import { discoverHistory, discoverPayments, schedulePayment } from "./paymentDiscovery";
import { recoverPayment, RecoveryReview } from "./paymentRecovery";
import { portalRuntime } from "./portalRuntime";
import { paymentMode } from "./runtimeConfig";
import { stripeSandboxEnvironment } from "./stripeSandboxEnvironment";

const minute = 60000;
const day = 1440 * minute;
const delays = [1, 3, 5, 15, 30, 60];
const iso = (time: number) => new Date(time).toISOString();
const formal = (order: ProductOrder) => order.paymentMode === "stripe" && order.kind !== "trial_activation" && order.amountMinor > 0
  && (!order.stripeEnvironment || order.stripeEnvironment === stripeSandboxEnvironment());

const protectedPayment = (order: ProductOrder) => Boolean(order.historicalResolution ||
  order.reconciliation?.paymentConfirmed && order.reconciliation.errorCode === "duplicate_payment");

export async function requestOrderSync(orderId: string, operatorId: string): Promise<{ state: "queued" | "running" }> {
  const data = await readProductData();
  const order = data.orders.find(item => item.id === orderId && formal(item));
  if (!order) throw new BackofficeOrderProblem("order_not_found");
  if (order.status === "refunded" || order.refundOperation || protectedPayment(order)) throw new BackofficeOrderProblem("sync_conflict");
  if (paymentMode() !== "stripe") throw new BackofficeOrderProblem("orders_unavailable");
  const state = await editPaymentQueue(queue => {
    const matches = Object.values(queue.jobs).filter(task => task.orderId === orderId);
    if (matches.some(job => job.lease && job.lease.until > Date.now() || job.operatorId && !job.error)) return "running";
    const current = matches[0];
    if (queue.pausedUntil && queue.pausedUntil > Date.now()
      || data.orderActivities.some(item => item.orderId === orderId && item.action === "resynchronise"
        && item.actorRole === "operator" && Date.parse(item.createdAt) > Date.now() - 10000)) throw new BackofficeOrderProblem("sync_rate_limited");
    const job = current || schedulePayment(queue, "order", order.id, 0, order.id);
    Object.assign(job, { operatorId, previousStatus: order.status, priority: 0, due: Date.now(), review: false, error: undefined });
    return "queued";
  });
  if (state === "queued") await editProductData(async (current, read) => {
    const target = current.orders.find(item => item.id === orderId);
    if (!target || target.refundOperation || target.status === "refunded" || protectedPayment(target)) return;
    const pending = Object.values((await readPaymentQueue(read)).jobs).find(task => task.orderId === orderId && task.operatorId === operatorId);
    if (!pending || pending.error || current.orderActivities.some(activity => activity.orderId === orderId
      && activity.action === "resynchronise" && Date.parse(activity.createdAt) >= pending.due)) return;
    target.reconciliation = { retryCount: 0, ...target.reconciliation, state: "syncing", checkedAt: iso(Date.now()) };
    addOrderActivity(current, { orderId, operatorId, actorRole: "operator", action: "resynchronise", previousStatus: order.status,
      result: "processing", reason: null, providerReference: null });
  });
  if (state === "queued") host.__lgPaymentReconciliation?.wake();
  return { state };
}

export async function listReconciliationIssues(page: number, pageSize: number) {
  const queue = await readPaymentQueue();
  const issues: PaymentIssue[] = Object.values(queue.jobs).filter(job => job.error || job.attempts > delays.length)
    .map(job => ({
      id: job.key, orderId: job.orderId, reference: job.reference, createdAt: iso(job.created),
      amountMinor: job.facts?.actualAmountMinor, currency: job.facts?.actualCurrency, reason: job.error || "provider_unavailable",
      state: job.lease && job.lease.until > Date.now() ? "syncing" : job.review ? "review" : "retry",
      nextRetryAt: job.review ? undefined : iso(job.due),
    }));
  if (queue.historyGap) issues.push({ id: "history_gap", reference: "Stripe Events", createdAt: queue.historyGap, reason: "history_gap", state: "review" });
  issues.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  return { items: issues.slice((page - 1) * pageSize, page * pageSize), total: issues.length, page, pageSize };
}

export function planRecovery(queue: PaymentQueue, data: ProductData) {
  schedulePayment(queue, "scan", "events", 1);
  schedulePayment(queue, "history", "subscriptions", 3);
  const now = Date.now();
  const resolved = new Set(data.orders.filter(o => formal(o) && o.historicalResolution).map(o => o.id));
  for (const job of Object.values(queue.jobs)) {
    if (job.orderId && resolved.has(job.orderId) && (job.lease?.until || 0) <= now) delete queue.jobs[job.key];
  }
  for (const order of data.orders) {
    if (!formal(order) || order.refundOperation || order.status === "refunded" || protectedPayment(order)) continue;
    const checked = Date.parse(order.reconciliation?.checkedAt || order.paymentReview?.checkedAt || order.createdAt);
    let priority: number;
    if (order.status === "pending") {
      const urgent = !order.stripeCheckoutSessionId || order.closureIntent || order.paymentReview?.state === "synchronising"
        || order.reconciliation?.paymentConfirmed || order.paymentReview?.state === "unavailable";
      if (checked + (urgent ? minute : 5 * minute) > now && !(Date.parse(order.checkoutExpiresAt || "") <= now && checked < Date.parse(order.checkoutExpiresAt!))) continue;
      priority = order.reconciliation?.paymentConfirmed || order.paymentReview?.state === "synchronising" ? 0 : urgent ? 1 : 2;
    } else if (order.status === "paid" && (!order.stripeSubscriptionId || !order.servicePeriodEnd)
      && (order.stripeInvoiceId || order.stripeCheckoutSessionId) && order.kind === "purchase") {
      priority = 0;
    } else if (order.status === "paid" && order.stripeSubscriptionId && Date.parse(order.servicePeriodEnd || "") > now) {
      const sub = data.subscriptions.find(item => item.stripeSubscriptionId === order.stripeSubscriptionId);
      if (sub && (sub.supersededBy || sub.terminatedByRefundOrderId || sub.state === "grace" || sub.state === "expired"
        || Date.parse(sub.validTo) > Date.parse(order.servicePeriodEnd!)
        || data.entitlements.some(item => item.subscriptionId === sub.id && item.userId === order.userId && item.state === "active"
          && item.sourceOrderId === order.id && item.validTo === order.servicePeriodEnd))) continue;
      priority = 0;
    } else if (order.status === "failed" && order.stripeInvoiceId && checked + day <= now) priority = 3;
    else continue;
    const job = schedulePayment(queue, "order", order.id, priority, order.id);
    job.previousStatus ??= order.status;
  }
}

export function claimPayment(queue: PaymentQueue) {
  const now = Date.now();
  if ((queue.pausedUntil || 0) > now) return;
  const jobs = Object.values(queue.jobs);
  const busy = new Set(jobs.filter(job => (job.lease?.until || 0) > now).map(job => job.orderId).filter(Boolean));
  const job = jobs.filter(item => !item.review && item.due <= now && (item.lease?.until || 0) <= now
    && (!item.orderId || !busy.has(item.orderId))).sort((a,b) => a.priority - b.priority || a.due - b.due)[0];
  if (!job) return;
  job.started = now;
  job.lease = { token: randomUUID(), until: now + 10 * minute };
  return job;
}

export function recoveryFailure(error: unknown, attempts: number) {
  const provider = error as { statusCode?: number; headers?: Record<string,string>; message?: string };
  const message = provider?.message || "";
  const auth = [401,403].includes(provider?.statusCode || 0) || /not configured|requires a Stripe test key/.test(message);
  const limited = provider?.statusCode === 429;
  const review = error instanceof RecoveryReview ? error.message : error instanceof BackofficeOrderProblem && error.code === "refund_review" ? "payment_unverified"
    : /Duplicate|Closed checkout/.test(message) ? "duplicate_payment" : /Access cannot/.test(message) ? "access_unresolved"
    : /mismatch|conflict|Ambiguous/.test(message) ? "ownership_unverified" : undefined;
  const seconds = Number(provider?.headers?.["retry-after"]);
  const retry = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
  const delay = Math.max(retry, auth ? 60 * minute : (delays[attempts] || 360) * minute) + (limited ? Math.floor(Math.random() * 15000) : 0);
  return { code: review || (auth ? "provider_configuration" : limited ? "rate_limited" : /Payment pending/.test(message) ? "payment_pending" : "provider_unavailable"),
    due: Date.now() + delay, pause: auth || limited, review: Boolean(review) };
}

async function recordResult(task: PaymentTask, failure?: ReturnType<typeof recoveryFailure>) {
  if (!task.orderId) return;
  await editProductData(data => {
    const order = data.orders.find(item => item.id === task.orderId);
    if (!order || order.status === "refunded" || order.refundOperation || order.historicalResolution || !formal(order)) return;
    const previous = order.reconciliation;
    if (previous?.errorCode === "duplicate_payment" && previous.paymentConfirmed) return;
    const checkedAt = iso(Date.now());
    order.reconciliation = {
      ...previous, ...task.facts, checkedAt, retryCount: failure ? task.attempts + 1 : 0,
      state: failure ? failure.review ? "review" : "retry" : "synced",
      lastSuccessfulSyncAt: failure ? previous?.lastSuccessfulSyncAt : checkedAt,
      nextRetryAt: failure && !failure.review ? iso(failure.due) : undefined, errorCode: failure?.code,
    };
    if (failure && order.reconciliation.paymentConfirmed && Date.now() - Date.parse(order.reconciliation.actualPaidAt || iso(task.created)) >= 15 * minute) {
      console.warn(JSON.stringify({ type: "payment.activation_delayed", orderId: order.id, reason: failure.code }));
    }
    if (task.operatorId || failure || task.facts?.paymentConfirmed || previous?.errorCode) {
      addOrderActivity(data, { operatorId: task.operatorId || "payment-worker", orderId: order.id,
        actorRole: task.operatorId ? "operator" : undefined, action: "resynchronise", reason: failure?.code || null,
        previousStatus: task.previousStatus, newStatus: order.status,
        result: failure ? "failed" : "succeeded", providerReference: order.stripeInvoiceId || order.stripeCheckoutSessionId || null });
    }
  });
}

async function execute(task: PaymentTask) {
  let failure: ReturnType<typeof recoveryFailure> | undefined;
  let more = false;
  try {
    if (task.kind === "scan") more = await discoverPayments(task);
    else if (task.kind === "history") more = await discoverHistory(task);
    else await recoverPayment(task);
  } catch (error) {
    failure = recoveryFailure(error, task.attempts);
    if (task.facts?.paymentConfirmed && !failure.pause && !failure.review) failure.due = Math.min(failure.due, Date.now() + 5 * minute);
    if (task.checkoutScan && !failure.pause && !failure.review) failure.due = Math.min(failure.due, Date.now() + minute);
    if (failure.pause || failure.review || task.attempts >= delays.length) {
      console.warn(JSON.stringify({ type: "payment.recovery", kind: task.kind, code: failure.code }));
    }
  }
  await recordResult(task, failure);
  await editPaymentQueue(queue => {
    if (!ownsTask(queue, task)) return;
    const job = queue.jobs[task.key];
    delete job.lease;
    queue.lastRun = { at: Date.now(), key: task.key, result: failure?.code || "ok" };
    if (failure) {
      if (failure.pause) queue.pausedUntil = Math.max(queue.pausedUntil || 0, failure.due);
      Object.assign(job, { facts: task.facts, checkoutScan: task.checkoutScan, orderId: task.orderId, error: failure.code, review: failure.review,
        due: failure.due, attempts: task.attempts + 1 });
    } else if (task.kind === "scan" || task.kind === "history") {
      delete job.error;
      job.attempts = 0;
      job.due = Date.now() + (more ? 0 : task.kind === "scan" ? 15 * minute : day);
    } else delete queue.jobs[task.key];
  });
}

export async function reconcilePayments(retiring?: AbortSignal) {
  if (paymentMode() !== "stripe" || retiring?.aborted) return;
  const data = await readProductData();
  await editPaymentQueue(queue => { if (!retiring?.aborted) planRecovery(queue, data); });
  for (let count = 0; count < 20 && !retiring?.aborted; count += 2) {
    // A stop may arrive while waiting for the queue lock. Finish only already leased work.
    const batch = await editPaymentQueue(queue => retiring?.aborted ? []
      : [claimPayment(queue), claimPayment(queue)].filter((job): job is PaymentTask => !!job));
    if (!batch.length) break;
    const results = await Promise.allSettled(batch.map(task => runClaimed(task, () => execute(task))));
    const error = results.find(item => item.status === "rejected");
    if (error) throw error.reason;
  }
}

// Instrumentation and the order routes may be bundled separately in the same process.
const host = globalThis as typeof globalThis & {
  __lgPaymentReconciliation?: { wake: () => void; stop: () => Promise<void> };
};

export function startPaymentReconciliation() {
  if (portalRuntime()?.draining || paymentMode() !== "stripe" ||
      process.env.NEXT_PHASE === "phase-production-build" || process.env.NODE_ENV === "test") return;
  if (host.__lgPaymentReconciliation) return host.__lgPaymentReconciliation.stop;
  const retiring = new AbortController();
  let running: Promise<void> | undefined;
  const wake = () => {
    if (running || retiring.signal.aborted) return;
    running = reconcilePayments(retiring.signal)
      .catch(() => { console.error(JSON.stringify({ type: "payment.recovery", code: "worker_unavailable" })); })
      .finally(() => { running = undefined; });
  };
  const timer = setInterval(wake, minute);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    retiring.abort();
    if (host.__lgPaymentReconciliation?.stop === stop) delete host.__lgPaymentReconciliation;
    return running ?? Promise.resolve();
  };
  host.__lgPaymentReconciliation = { wake, stop };
  wake();
  return stop;
}
