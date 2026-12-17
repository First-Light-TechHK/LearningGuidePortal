export type ReportingPeriod = 1 | 7 | 30;

export const REPORTING_DAY_MS = 24 * 60 * 60 * 1000;
const HONG_KONG_OFFSET_MS = 8 * 60 * 60 * 1000;

export function hongKongDate(instant: number) {
  return new Date(instant + HONG_KONG_OFFSET_MS).toISOString().slice(0, 10);
}

/** The completed reporting window starts inclusively and ends at today's Hong Kong midnight. */
export function reportingWindow(period: ReportingPeriod, now: Date) {
  const todayStart = Math.floor((now.getTime() + HONG_KONG_OFFSET_MS) / REPORTING_DAY_MS) * REPORTING_DAY_MS - HONG_KONG_OFFSET_MS;
  const start = todayStart - period * REPORTING_DAY_MS;
  return {
    start,
    todayStart,
    timeZone: "Asia/Hong_Kong",
    startDate: hongKongDate(start),
    endDate: hongKongDate(todayStart - REPORTING_DAY_MS),
    todayDate: hongKongDate(todayStart),
    dates: Array.from({ length: period }, (_, i) => hongKongDate(start + i * REPORTING_DAY_MS)),
  };
}
