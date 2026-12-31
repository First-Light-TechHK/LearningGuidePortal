import { readOrderLinks, type OrderLink } from "@/repositories/reportingOrderLinks";
import { REPORT_READ_MS } from "@/repositories/reportingRead";
import { getStripe } from "@/services/stripeClient";
import { appEnvironment, paymentMode } from "@/services/runtimeConfig";
import { stripeSandboxEnvironment } from "@/services/stripeSandboxEnvironment";
import { requireFact, stripeReceipts, type Interval } from "./stripeReceipts";
import { hongKongDate } from "./window";

type Source = ReturnType<typeof stripeReceipts>;
type Gross = {
  daily: { date: string; recordedOrders: number }[];
  recordedAmountMinor: number; recordedOrders: number; undatedOrders: number;
};

async function bounded<T, U>(values: T[], resolve: (v: T) => Promise<U>) {
  const results: U[] = [];
  for (let i = 0; i < values.length; i += 4) {
    results.push(...await Promise.all(values.slice(i, i + 4).map(resolve)));
  }
  return results;
}

async function paymentFor(order: OrderLink, source: Source) {
  let intent = order.stripePaymentIntentId, invoice = order.stripeInvoiceId;
  if (!intent && !invoice && order.stripeCheckoutSessionId) {
    const session = await source.checkout(order.stripeCheckoutSessionId, order.amountMinor);
    intent = session.intent;
    invoice = session.invoice;
  }
  if (!intent && invoice) intent = await source.invoice(invoice, order.amountMinor);
  requireFact(intent);
  const receipt = await source.payment(intent);
  requireFact(receipt.amount === order.amountMinor && (!order.stripeRefundChargeId || receipt.charge === order.stripeRefundChargeId));
  return receipt;
}

// Payment day is the verified original order's paidAt. Refund day is the
// provider's success transition, which may belong to a different HK period.
export async function reconcileNet(
  gross: Gross, range: Interval, environment: string, source: Source, signal: AbortSignal,
  links = readOrderLinks,
) {
  requireFact(gross.undatedOrders === 0);
  const refunds = await source.read(range);
  const scope = { ...range, intentIds: refunds.map(r => r.intent), chargeIds: refunds.map(r => r.charge) };
  let orders = await links(scope, signal);
  const known = new Set(orders.map(o => o.stripePaymentIntentId));
  const charges = new Set(orders.map(o => o.stripeRefundChargeId));
  const unresolved = new Set(refunds.filter(r => !known.has(r.intent) && !charges.has(r.charge)).map(r => r.intent));
  const foreignKeys = new Map<string, string>();
  if (unresolved.size) {
    const refs = await bounded([...unresolved], intent => source.references(intent));
    const intentKeys = [...unresolved];
    for (const [i, ref] of refs.entries()) {
      for (const key of [ref.invoice, ref.checkout]) {
        if (!key) continue;
        requireFact(!foreignKeys.has(key));
        foreignKeys.set(key, intentKeys[i]);
      }
    }
    orders = await links({ ...scope, invoiceIds: refs.flatMap(r => r.invoice ? [r.invoice] : []),
      checkoutIds: refs.flatMap(r => r.checkout ? [r.checkout] : []) }, signal);
  }
  const intentSet = new Set(scope.intentIds), chargeSet = new Set(scope.chargeIds);
  const selected = orders.filter(order => {
    const time = Date.parse(order.paidAt ?? "");
    requireFact(Number.isFinite(time) && order.paymentMode === "stripe" && order.kind !== "trial_activation" &&
      (order.status === "paid" || order.status === "refunded") && order.currency.toUpperCase() === "USD" &&
      order.id && (!order.stripeEnvironment || order.stripeEnvironment === environment));
    return (time >= range.start && time < range.end) || (order.stripePaymentIntentId && intentSet.has(order.stripePaymentIntentId))
      || (order.stripeRefundChargeId && chargeSet.has(order.stripeRefundChargeId))
      || foreignKeys.has(order.stripeInvoiceId ?? "") || foreignKeys.has(order.stripeCheckoutSessionId ?? "");
  });
  const payments = await bounded(selected, o => paymentFor(o, source));
  const amounts = new Map(gross.daily.map(d => [d.date, { paid: 0, net: 0 }]));
  const owners = new Map<string, number>(), chargeIds = new Set<string>(), orderIds = new Set<string>();
  let original = 0, count = 0;
  for (const [i, payment] of payments.entries()) {
    const order = selected[i];
    requireFact(!owners.has(payment.id) && !chargeIds.has(payment.charge) && !orderIds.has(order.id));
    for (const key of [order.stripeInvoiceId, order.stripeCheckoutSessionId]) {
      if (key && foreignKeys.has(key)) requireFact(foreignKeys.get(key) === payment.id);
    }
    owners.set(payment.id, i);
    chargeIds.add(payment.charge);
    orderIds.add(order.id);
    const at = Date.parse(order.paidAt!);
    if (at < range.start || at >= range.end) continue;
    // For payments in this period, every subsequent successful refund must
    // be covered through now, even if it falls outside this report. A local
    // cumulative amount is a lower bound only, never a refund date.
    const minimum = order.status === "refunded" ? payment.amount : (order.refundedAmountMinor ?? 0);
    const confirmed = source.verifiedRefunds(payment.id);
    requireFact(Number.isSafeInteger(minimum) && minimum >= 0 && confirmed >= minimum && confirmed <= payment.amount);
    const day = amounts.get(hongKongDate(at));
    requireFact(day);
    day.net += payment.amount;
    day.paid++;
    count++;
    original += payment.amount;
  }
  requireFact(count === gross.recordedOrders && original === gross.recordedAmountMinor && Number.isSafeInteger(original));
  const refunded = new Map<string, number>();
  let net = original;
  for (const refund of refunds) {
    const index = owners.get(refund.intent);
    if (index === undefined) {
      requireFact(!chargeIds.has(refund.charge));
      continue; // No matching order in this application's database.
    }
    const payment = payments[index];
    requireFact(refund.charge === payment.charge && refund.at !== undefined &&
      refund.at >= range.start && refund.at < range.end &&
      refund.at + 999 >= Date.parse(selected[index].paidAt!));
    const total = (refunded.get(refund.intent) ?? 0) + refund.amount;
    requireFact(total <= payment.amount);
    refunded.set(refund.intent, total);
    const day = amounts.get(hongKongDate(refund.at));
    requireFact(day);
    day.net -= refund.amount;
    net -= refund.amount;
    requireFact(Number.isSafeInteger(day.net) && Number.isSafeInteger(net));
  }
  signal.throwIfAborted();
  return { netSource: "stripe_test" as const, netCollectedMinor: net, daily: gross.daily.map(d => {
    const day = amounts.get(d.date);
    requireFact(day && day.paid === d.recordedOrders);
    return { ...d, netCollectedMinor: day.net };
  }) };
}

export async function orderNet(gross: Gross, range: Interval, now: number, started: number, parent?: AbortSignal) {
  const environment = appEnvironment();
  const remaining = Math.floor(REPORT_READ_MS - (performance.now() - started));
  if (remaining <= 0 || gross.undatedOrders || !["DEV", "SIT", "UAT", "SANDBOX"].includes(environment)
    || paymentMode() !== "stripe" || !process.env.STRIPE_SECRET_KEY?.trim().startsWith("sk_test_")) return;
  const deadline = AbortSignal.timeout(remaining);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  try {
    signal.throwIfAborted();
    const source = stripeReceipts(getStripe(), signal, now);
    return await Promise.race([
      reconcileNet(gross, range, stripeSandboxEnvironment() ?? environment, source, signal),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ]);
  } catch {
    parent?.throwIfAborted();
    // Net is optional. Preserve the independently verified original totals.
    return undefined;
  }
}
