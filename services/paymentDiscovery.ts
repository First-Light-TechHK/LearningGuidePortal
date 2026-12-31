import type Stripe from "stripe";
import type { ProductData } from "@/contracts/product";
import type { PaymentQueue, PaymentTask } from "@/contracts/reconciliation";
import { editPaymentQueue, ownsTask, readPaymentQueue } from "@/repositories/paymentQueueRepository";
import { getStripe } from "./stripeClient";
import { isProductionEnvironment } from "./runtimeConfig";
import { stripeEnvironmentEvidence, stripeSandboxEnvironment } from "./stripeSandboxEnvironment";
import { invoiceSubscription } from "./stripeUpgradeProration";
import { readProductData } from "./productStore";

export function schedulePayment(queue: PaymentQueue, kind: PaymentTask["kind"], reference: string, priority: number, orderId?: string) {
  const key = kind + ":" + reference;
  const task = queue.jobs[key] ||= { key, kind, reference, priority, orderId, created: Date.now(), due: Date.now(), attempts: 0 };
  task.priority = Math.min(priority, task.priority);
  return task;
}

function discover(queue: PaymentQueue, data: ProductData, object: Stripe.Invoice | Stripe.Checkout.Session) {
  if (object.livemode !== isProductionEnvironment()) return;
  const invoice = object.object === "invoice" ? object : undefined;
  const subscription = invoice && invoiceSubscription(invoice);
  const reset = data.stripeResetReferences;
  if (reset && (reset.invoices.includes(object.id) || reset.sessions.includes(object.id)
    || subscription && reset.subscriptions.includes(subscription))) return;
  const meta = invoice?.parent?.subscription_details?.metadata || object.metadata;
  if (meta?.app && meta.app !== "learning_guide") return;
  const order = data.orders.find(item => item.paymentMode === "stripe" && (item.stripeInvoiceId === object.id
    || item.stripeCheckoutSessionId === object.id || (!invoice || invoice.billing_reason === "subscription_create") && item.id === meta?.orderId));
  const owner = subscription && data.subscriptions.find(item => item.stripeSubscriptionId === subscription);
  const bound = order || owner;
  const evidence = stripeEnvironmentEvidence();
  let source;
  try { source = evidence.inspect(object); }
  catch { return; }
  if (!bound && (meta?.app !== "learning_guide" || evidence.receiver && !source)) return;
  if (source && source !== evidence.receiver || bound && bound.stripeEnvironment && bound.stripeEnvironment !== evidence.receiver) return;
  if (bound && (meta?.userId && meta.userId !== bound.userId || meta?.planId && meta.planId !== bound.planId)) {
    const conflict = schedulePayment(queue, "event", object.id, 1);
    conflict.error = "ownership_unverified";
    conflict.review = true;
    return;
  }
  if (order?.kind === "trial_activation" || order?.status === "refunded" || order?.historicalResolution || invoice?.amount_paid === 0) return;
  if (order?.status === "paid" && order.stripeInvoiceId && (invoice ? order.stripeInvoiceId === invoice.id : order.stripeCheckoutSessionId === object.id)
    && !order.exceptionCode && !order.reconciliation?.errorCode && (!source || source === evidence.receiver)) return;
  if (order && (!source || source === evidence.receiver) && (invoice || !order.stripeCheckoutSessionId || order.stripeCheckoutSessionId === object.id)) {
    schedulePayment(queue, "order", order.id, 0, order.id);
    return;
  }
  const task = schedulePayment(queue, invoice ? "invoice" : "event", object.id, 1);
  if (invoice && bound && (!source || source === evidence.receiver)) return;
  task.error = bound ? "ownership_unverified" : "order_not_found";
  task.review = true;
  task.facts = { actualAmountMinor: object.object === "invoice" ? object.amount_paid : object.amount_total ?? undefined,
    actualCurrency: object.currency ?? undefined };
}

// Only provider object identities are retained. A signed webhook failure never changes the cursor.
export async function rememberPaymentEvent(event: Stripe.Event) {
  if (event.type !== "invoice.paid" && event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") return;
  const data = await readProductData();
  await editPaymentQueue(queue => discover(queue, data, event.data.object));
}

const day = 86400;
export async function discoverPayments(task: PaymentTask) {
  const queue = await readPaymentQueue();
  const data = await readProductData();
  const now = Math.floor(Date.now() / 1000);
  const from = (queue.checkpoint ?? now - day) - 300;
  const window = queue.scan && queue.scan.from >= now - 30 * day
    ? queue.scan : { from: Math.max(now - 30 * day + 600, from), to: now, after: undefined };
  const page = await getStripe().events.list({
    types: ["invoice.paid", "checkout.session.completed", "checkout.session.async_payment_succeeded"],
    created: { gte: window.from, lte: window.to }, limit: 100, starting_after: window.after,
  });
  if (page.has_more && !page.data.length) throw new Error("Empty events page.");
  await editPaymentQueue(current => {
    if (!ownsTask(current, task)) throw new Error("Recovery lease expired.");
    if (from < window.from && !current.historyGap) current.historyGap = new Date(from * 1000).toISOString();
    for (const event of page.data) {
      if (event.livemode !== isProductionEnvironment() || data.stripeEvents.some(item => item.id === event.id)) continue;
      if (event.type === "invoice.paid" || event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
        discover(current, data, event.data.object);
      }
    }
    if (page.has_more) current.scan = { ...window, after: page.data.at(-1)!.id };
    else { current.checkpoint = window.to; delete current.scan; }
  });
  return page.has_more;
}

export async function discoverHistory(task: PaymentTask) {
  const queue = await readPaymentQueue();
  const data = await readProductData();
  const environment = stripeSandboxEnvironment();
  const subscriptions = [...new Set(data.subscriptions.flatMap(item => item.stripeSubscriptionId
    && (!item.stripeEnvironment || item.stripeEnvironment === environment) ? [item.stripeSubscriptionId] : []))].sort();
  const cursor = queue.history;
  const subscription = subscriptions.find(id => !cursor || id >= cursor.subscription);
  if (!subscription) return false;
  const page = await getStripe().invoices.list({ subscription, status: "paid", limit: 100,
    starting_after: cursor?.subscription === subscription ? cursor.after : undefined });
  if (page.has_more && !page.data.length) throw new Error("Empty history page.");
  const next = subscriptions[subscriptions.indexOf(subscription) + 1];
  await editPaymentQueue(current => {
    if (!ownsTask(current, task)) throw new Error("Recovery lease expired.");
    for (const invoice of page.data) if (invoiceSubscription(invoice) === subscription) discover(current, data, invoice);
    current.history = page.has_more ? { subscription, after: page.data.at(-1)!.id } : next ? { subscription: next } : undefined;
  });
  return page.has_more || Boolean(next);
}
