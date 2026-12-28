import { readOrderReportFacts } from "@/repositories/reportingRepository";
import type { Fact } from "./projection";
import { appEnvironment } from "@/services/runtimeConfig";
import { REPORTING_DAY_MS, reportingWindow, type ReportingPeriod } from "./window";

// This report presents the USD slice of the stored order records.
export const orderCurrency = "USD";
const knownCurrencies = Intl.supportedValuesOf("currency");
const orderCurrencies = new Set(knownCurrencies);

type RecordedOrder = Pick<Fact<"orders">, "id" | "status" | "paymentMode" | "kind" | "amountMinor" | "paidAt"> & {
  currency: unknown;
};

/** Only dated, positive Stripe payments appear on the original payment day.
 * A later refund leaves that record intact. Order status and cumulative refunds
 * cannot establish when money was returned or whether a transaction was live.
 */
export function recordedOrderSummary(orders: RecordedOrder[], period: ReportingPeriod, now = new Date()) {
  return summarizeOrders(orders, period, reportingWindow(period, now));
}

function summarizeOrders(orders: RecordedOrder[], period: ReportingPeriod, window: ReturnType<typeof reportingWindow>) {
  const { start, startDate, endDate, timeZone, dates } = window;
  const daily = dates.map(date => ({
    date, recordedOrders: 0, paidOrders: null, netCollectedMinor: null,
  }));
  const seen = new Map<string, RecordedOrder>();
  let undatedOrders = 0;
  let recordedOrders = 0;
  let recordedAmountMinor = 0;
  for (const order of orders) {
    if (order.paymentMode !== "stripe" || order.kind === "trial_activation" ||
        (order.status !== "paid" && order.status !== "refunded") || order.amountMinor === 0) continue;
    if (typeof order.currency !== "string" || !/^[a-zA-Z]{3}$/.test(order.currency))
      throw new Error("Invalid order currency");
    const currency = order.currency.toUpperCase();
    if (!orderCurrencies.has(currency)) throw new Error("Invalid order currency");
    if (currency !== orderCurrency) continue;
    if (!order.id || !Number.isSafeInteger(order.amountMinor) || order.amountMinor < 0)
      throw new Error("Invalid order record");
    const previous = seen.get(order.id);
    if (previous) {
      if (previous.paidAt !== order.paidAt || previous.amountMinor !== order.amountMinor)
        throw new Error("Conflicting order records");
      continue;
    }
    seen.set(order.id, order);
    const paidAt = order.paidAt && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(order.paidAt) ? Date.parse(order.paidAt) : NaN;
    if (!Number.isFinite(paidAt)) {
      undatedOrders++;
      continue;
    }
    const day = daily[Math.floor((paidAt - start) / REPORTING_DAY_MS)];
    if (!day) continue;
    recordedOrders++;
    recordedAmountMinor += order.amountMinor;
    if (!Number.isSafeInteger(recordedAmountMinor)) throw new Error("Unsafe order amount total");
    day.recordedOrders++;
  }
  return {
    period, startDate, endDate, timeZone, currency: orderCurrency, currencies: [orderCurrency],
    scope: "order_records" as const, recordedOrders, recordedAmountMinor, undatedOrders,
    paidOrders: null, netCollectedMinor: null, daily,
  };
}

export function orderRecordsAvailable() {
  // A Stripe order alone does not prove live mode. Keep this operational view
  // confined to known test environments until per-transaction evidence exists.
  return ["DEV", "SIT", "UAT", "SANDBOX"].includes(appEnvironment());
}

export async function orderSummary(period: ReportingPeriod, signal?: AbortSignal) {
  if (!orderRecordsAvailable()) throw new Error("Live payment reporting unavailable");
  const window = reportingWindow(period, new Date());
  const orders = await readOrderReportFacts({
    start: window.start, end: window.todayStart, currency: orderCurrency, knownCurrencies,
  }, signal);
  return summarizeOrders(orders, period, window);
}
