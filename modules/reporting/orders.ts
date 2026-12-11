import { readPersistedProductSnapshot, type ProductOrder } from "@/services/productStore";
import { isLocalRenewalSubscription } from "@/contracts/subscription-records";
import { appEnvironment } from "@/services/runtimeConfig";
import { registrationReport, type ReportingPeriod } from "./registrations";

// This report presents the USD slice of the stored order records.
export const orderCurrency = "USD";
const orderCurrencies = new Set(Intl.supportedValuesOf("currency"));

type RecordedOrder = Pick<ProductOrder, "id" | "status" | "paymentMode" | "kind" | "amountMinor" | "paidAt"> & {
  currency: unknown;
  sourceSubscriptionId?: ProductOrder["sourceSubscriptionId"];
};

/** Only dated, positive Stripe payments appear on the original payment day.
 * A later refund leaves that record intact. Order status and cumulative refunds
 * cannot establish when money was returned or whether a transaction was live.
 */
export function recordedOrderSummary(orders: RecordedOrder[], period: ReportingPeriod, now = new Date()) {
  const { startDate, endDate, timeZone, daily: days } = registrationReport([], period, now);
  const start = Date.parse(startDate + "T00:00:00+08:00");
  const daily = days.map(({ date }) => ({
    date, recordedOrders: 0, paidOrders: null, netCollectedMinor: null,
  }));
  const seen = new Map<string, RecordedOrder>();
  let undatedOrders = 0;
  let recordedOrders = 0;
  let recordedAmountMinor = 0;
  for (const order of orders) {
    if (order.paymentMode !== "stripe" || isLocalRenewalSubscription(order.sourceSubscriptionId) || order.kind === "trial_activation" ||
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
    const day = daily[Math.floor((paidAt - start) / 86400000)];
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

export async function orderSummary(period: ReportingPeriod) {
  if (!orderRecordsAvailable()) throw new Error("Live payment reporting unavailable");
  const { orders } = await readPersistedProductSnapshot();
  if (!Array.isArray(orders)) throw new Error("Order records unavailable");
  return recordedOrderSummary(orders, period);
}
