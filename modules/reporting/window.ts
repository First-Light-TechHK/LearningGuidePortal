export type ReportingPeriod = 1 | 7 | 30;

export const REPORTING_DAY_MS = 24 * 60 * 60 * 1000;
const HONG_KONG_OFFSET_MS = 8 * 60 * 60 * 1000;

export function hongKongDate(instant: number) {
  return new Date(instant + HONG_KONG_OFFSET_MS).toISOString().slice(0, 10);
}

export type ReportingWindowMode = "through-today" | "completed";

/** A live N-day window contains today and N-1 preceding Hong Kong dates.
 * Orders opt into this mode only for today. Other order periods use completed days. */
export function reportingWindow(period: ReportingPeriod, now: Date, mode: ReportingWindowMode = "completed") {
  const todayStart = Math.floor((now.getTime() + HONG_KONG_OFFSET_MS) / REPORTING_DAY_MS) * REPORTING_DAY_MS - HONG_KONG_OFFSET_MS;
  const endDay = mode === "through-today" ? todayStart : todayStart - REPORTING_DAY_MS;
  const start = endDay - (period - 1) * REPORTING_DAY_MS;
  const dates = Array.from({ length: period }, (_, i) => hongKongDate(start + i * REPORTING_DAY_MS));
  return {
    start,
    todayStart,
    timeZone: "Asia/Hong_Kong",
    startDate: dates[0],
    endDate: dates[period - 1],
    todayDate: hongKongDate(todayStart),
    dates,
  };
}
