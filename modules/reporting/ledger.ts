import { registrationReport, type ReportingPeriod } from "./registrations";

/** Only successful, canonical live transactions may be supplied by the existing payment system. */
export type ConfirmedPayment = { key: string; studentId: string; currency: string; amountMinor: number; successAt: string; live: boolean };
export type ConfirmedRefund = { key: string; currency: string; amountMinor: number; successAt: string; live: boolean };
function unique<T extends ConfirmedRefund>(rows: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const row of rows) {
    if (!row.key || !/^[A-Z]{3}$/.test(row.currency) || !Number.isSafeInteger(row.amountMinor) || row.amountMinor < 0 || !Number.isFinite(Date.parse(row.successAt)) || typeof row.live !== "boolean") throw new Error("invalid confirmed transaction");
    const previous = byKey.get(row.key);
    if (previous && (previous.currency !== row.currency || previous.amountMinor !== row.amountMinor || previous.successAt !== row.successAt || previous.live !== row.live || ("studentId" in previous ? previous.studentId : undefined) !== ("studentId" in row ? row.studentId : undefined))) throw new Error("conflicting transaction identity");
    byKey.set(row.key, row);
  }
  return [...byKey.values()];
}
/** No source adapter is assumed: callers must provide complete verified history for first-time payer counts. */
export function calculateLedger(payments: ConfirmedPayment[], refunds: ConfirmedRefund[], currency: string, period: ReportingPeriod, now = new Date()) {
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("invalid currency");
  const confirmed = unique(payments).filter(p => p.live);
  if (confirmed.some(p => !p.studentId)) throw new Error("missing student identity");
  const refundsLive = unique(refunds).filter(r => r.live);
  const dates = registrationReport([], period, now);
  const daily = dates.daily.map(d => ({ date: d.date, paidOrders: 0, netCollectedMinor: 0, paying: 0 }));
  const index = new Map(daily.map((d, i) => [d.date, i]));
  const localDate = (timestamp: string) => new Date(Date.parse(timestamp) + 8 * 3600000).toISOString().slice(0, 10);
  const first = new Map<string, ConfirmedPayment>();
  const currencies = new Set<string>();
  for (const p of confirmed) {
    const date = localDate(p.successAt), i = index.get(date);
    if (p.amountMinor > 0 && (!first.has(p.studentId) || Date.parse(p.successAt) < Date.parse(first.get(p.studentId)!.successAt))) first.set(p.studentId, p);
    if (i !== undefined) {
      currencies.add(p.currency);
      if (p.currency === currency) { daily[i].paidOrders++; daily[i].netCollectedMinor += p.amountMinor; }
    }
  }
  for (const r of refundsLive) {
    const i = index.get(localDate(r.successAt));
    if (i !== undefined) { currencies.add(r.currency); if (r.currency === currency) daily[i].netCollectedMinor -= r.amountMinor; }
  }
  for (const p of first.values()) { const i = index.get(localDate(p.successAt)); if (i !== undefined) daily[i].paying++; }
  const sum = (field: "paidOrders" | "netCollectedMinor" | "paying") => daily.reduce((n, d) => n + d[field], 0);
  const netCollectedMinor = sum("netCollectedMinor");
  if (!Number.isSafeInteger(netCollectedMinor) || daily.some(d => !Number.isSafeInteger(d.netCollectedMinor))) throw new Error("unsafe money total");
  return { currency, currencies: [...currencies].sort(), paidOrders: sum("paidOrders"), netCollectedMinor, newPayingStudents: sum("paying"), daily };
}
