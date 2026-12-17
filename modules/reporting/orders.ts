import { readReportFacts } from "@/repositories/reportingRepository";
import { stripePaymentMode } from "@/services/runtimeConfig";
import type { projectReceipt } from "@/services/reportOrderProjection";
import { REPORTING_DAY_MS, reportingWindow, type ReportingPeriod, type ReportingWindowMode } from "./window";

export const orderCurrency = "USD";
const orderCurrencies = new Set(Intl.supportedValuesOf("currency"));
type RecordedOrder = ReturnType<typeof projectReceipt>;

export function orderRecordsAvailable() {
  return stripePaymentMode() !== null;
}

function paymentTime(value: unknown) {
  return typeof value === "string" && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? Date.parse(value) : NaN;
}

// Quarantine conflicting copies before choosing a window. A second copy of a
// payment outside the requested period must not move it onto another date.
function distinctPayments(orders: RecordedOrder[]) {
  const rows = new Map<string, RecordedOrder>();
  const intents = new Map<string, string>();
  const conflicts = new Set<string>();
  let invalid = 0;
  for (const row of orders) {
    if (row.kind === "trial_activation" || (row.status !== "paid" && row.status !== "refunded") || row.amountMinor === 0) continue;
    if (typeof row.id !== "string" || !row.id.trim() || typeof row.currency !== "string" ||
      !orderCurrencies.has(row.currency.toUpperCase()) || !Number.isSafeInteger(row.amountMinor) || row.amountMinor < 0 ||
      (row.paymentMode !== "stripe" && row.paymentMode !== "demo")) {
      invalid++;
      continue;
    }
    if (row.currency.toUpperCase() !== orderCurrency) continue;
    if (row.receipt) {
      const key = String(row.receipt.live) + "/" + row.receipt.key;
      const prior = intents.get(key);
      if (prior && prior !== row.id) { conflicts.add(prior); conflicts.add(row.id); }
      intents.set(key, row.id);
    }
    const previous = rows.get(row.id);
    if (previous && (previous.paidAt !== row.paidAt || previous.amountMinor !== row.amountMinor ||
        previous.paymentMode !== row.paymentMode || previous.receipt?.key !== row.receipt?.key ||
        previous.receipt?.live !== row.receipt?.live)) conflicts.add(row.id);
    else rows.set(row.id, row);
  }
  return { valid: [...rows.values()].filter(row => !conflicts.has(row.id)), invalidOrders: invalid + conflicts.size };
}

/** Refunds preserve the original gross payment. No net or settlement claim
 * is possible until the refund source provides authoritative success events. */
export function recordedOrderSummary(orders: RecordedOrder[], period: ReportingPeriod, now = new Date(),
  window: ReportingWindowMode = "completed") {
  const mode = stripePaymentMode();
  if (!mode) throw new Error("Unknown payment reporting environment");
  const { start, startDate, endDate, timeZone, dates, todayDate } = reportingWindow(period, now, window);
  const daily = dates.map(date => ({ date, recordedOrders: 0, paidOrders: null, netCollectedMinor: null }));
  const { valid, invalidOrders } = distinctPayments(orders);
  const evidence = { mode, unverifiedOrders: 0,
    demoOrders: 0, otherModeOrders: 0, invalidOrders, undatedDemoOrders: 0 };
  let undatedOrders = 0;
  let recordedOrders = 0;
  let recordedAmountMinor = 0;
  for (const row of valid) {
    const fact = row.receipt;
    const paidAt = paymentTime(row.paidAt);
    if (!Number.isFinite(paidAt)) {
      if (row.paymentMode === "demo") evidence.undatedDemoOrders++;
      else undatedOrders++;
      continue;
    }
    const day = daily[Math.floor((paidAt - start) / REPORTING_DAY_MS)];
    if (!day || paidAt > now.getTime()) continue;
    if (row.paymentMode === "demo") { evidence.demoOrders++; continue; }
    if (!fact) { evidence.unverifiedOrders++; continue; }
    if (fact.live !== (mode === "live")) { evidence.otherModeOrders++; continue; }
    recordedOrders++;
    recordedAmountMinor += row.amountMinor;
    if (!Number.isSafeInteger(recordedAmountMinor)) throw new Error("Unsafe order amount total");
    day.recordedOrders++;
  }
  return {
    period, startDate, endDate, timeZone, currency: orderCurrency, currencies: [orderCurrency], window, evidence,
    ...(window === "through-today" ? { todayDate, asOf: now.toISOString() } : {}),
    scope: "order_records" as const, recordedOrders, recordedAmountMinor, undatedOrders,
    paidOrders: null, netCollectedMinor: null, daily,
  };
}

export async function orderSummary(period: ReportingPeriod, window: ReportingWindowMode = "completed", verified = false) {
  if (!orderRecordsAvailable() || (stripePaymentMode() === "live" && !verified)) throw new Error("Payment reporting unavailable");
  const report = recordedOrderSummary(await readReportFacts("orders"), period, new Date(), window);
  // A pre-upgrade consumer cannot display the reason for an unknown amount.
  if (!verified && (report.evidence.unverifiedOrders || report.evidence.invalidOrders))
    throw new Error("Client must support verified payment evidence");
  return report;
}
