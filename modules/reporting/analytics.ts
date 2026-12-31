import { reportRead, ReportReadTimeout } from "@/repositories/reportingRead";
import { analyticsConfigured } from "./events";
import { reportingWindow, type ReportingPeriod } from "./window";
import { courseCounts, visitorCounts, type Query } from "@/repositories/reportingEventsRepository";
import { courseNames, type CourseTitle } from "./courseNames";
import { StudentProblem } from "@/contracts/student-management";

type AnalyticsFailureCode = "ANALYTICS_COVERAGE_INCOMPLETE" | "ANALYTICS_QUERY_TIMEOUT" | "ANALYTICS_QUERY_FAILED" | "ANALYTICS_INVALID_RESULT";
export class AnalyticsFailure extends Error {
  constructor(readonly code: AnalyticsFailureCode, message: string) {
    super(message);
  }
}

// Only the query boundary can identify a failed read. Never expose database errors to the caller.
async function aggregate(read: (query: Query) => ReturnType<Query>, signal?: AbortSignal) {
  try {
    return await reportRead(read, undefined, signal);
  } catch (error) {
    if (error instanceof ReportReadTimeout) throw new AnalyticsFailure("ANALYTICS_QUERY_TIMEOUT", "analytics read timed out");
    throw new AnalyticsFailure("ANALYTICS_QUERY_FAILED", "analytics query failed");
  }
}

// A plain period retains the fully verified contract. Only the reporting UI
// opts into observed counts with explicit coverage and gaps.
export type Selection = ReportingPeriod | { period: ReportingPeriod; coverage: "observed"; window?: "through-today" };

export function reportSelection(period: ReportingPeriod, request: Request): Selection {
  // Legacy clients cannot label gaps and must never present an incomplete total as complete.
  const params = new URL(request.url).searchParams;
  const observed = params.get("coverage") === "observed";
  if (params.has("window")) {
    if (!observed || params.getAll("coverage").length !== 1 || params.getAll("window").length !== 1 || params.get("window") !== "through-today") {
      throw new StudentProblem("validation_failed", "Expected window=through-today with coverage=observed.", "window");
    }
    return { period, coverage: "observed", window: "through-today" };
  }
  return observed ? { period, coverage: "observed" } : period;
}

export function selectedWindow(selection: Selection, now: Date) {
  const period = typeof selection === "number" ? selection : selection.period;
  const mode = typeof selection === "number" ? undefined : selection.window;
  const window = reportingWindow(period, now, mode);
  const live = mode === "through-today" ? { window: mode, asOf: now.toISOString() } : undefined;
  return { period, ...window, live };
}

function range(selection: Selection, now: Date) {
  const strict = typeof selection === "number";
  const { period, startDate, endDate, timeZone, dates, todayDate, live } = selectedWindow(selection, now);
  const coverageStartDate = analyticsConfigured() ? process.env.REPORTING_ANALYTICS_START_DATE! : null;
  const missingStart = process.env.REPORTING_ANALYTICS_APPROVED === "true"
    ? "ANALYTICS_START_INVALID" : "ANALYTICS_DISABLED";
  const through = process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH || "";
  const instant = Date.parse(`${through}T00:00:00Z`);
  const coverageVerifiedThrough = coverageStartDate && through >= coverageStartDate && through < todayDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(through) && Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === through
    ? through : null;
  const complete = coverageStartDate && coverageStartDate <= startDate && coverageVerifiedThrough === endDate;
  if (strict && !complete) throw new AnalyticsFailure("ANALYTICS_COVERAGE_INCOMPLETE", "analytics coverage unavailable");

  const from = coverageStartDate && coverageStartDate <= endDate
    ? (coverageStartDate > startDate ? coverageStartDate : startDate) : null;
  const verified = (date: string) => from !== null && coverageVerifiedThrough !== null && date >= from && date <= coverageVerifiedThrough;
  function coverage(hasEvents: boolean) {
    let coverageStatus = "unverified";
    if (complete) coverageStatus = "complete";
    else if (!from || (!hasEvents && !verified(from))) coverageStatus = "unavailable";
    else if (coverageVerifiedThrough === endDate) coverageStatus = "partial";
    const coverageReason = !coverageStartDate ? missingStart
      : !from ? "ANALYTICS_OUTSIDE_WINDOW"
      : !hasEvents && !verified(endDate) ? "ANALYTICS_NO_VERIFIED_DATA"
      : undefined;
    return { coverageStartDate, coverageVerifiedThrough, coverageStatus, coverageReason };
  }
  // Only an attested absence of events is a zero. Unverified positive counts
  // are observations, never a claim that every event arrived.
  function count(value: number) {
    return value > 0 || verified(endDate) ? value : null;
  }
  function dailyCount(date: string, counts: Map<string, number>) {
    return counts.get(date) ?? (verified(date) ? 0 : null);
  }
  return { period, startDate, endDate, timeZone, dates, from, coverage, count, dailyCount, live };
}

const numeric = (value: unknown) => {
  // PostgreSQL bigint counts are decimal strings. A missing value must not coerce to zero.
  const n = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
    throw new AnalyticsFailure("ANALYTICS_INVALID_RESULT", "invalid analytics count");
  return n;
};

/** Server-side SQL aggregation: no identifiers or raw events are returned. */
export async function visitorSummary(selection: Selection, q?: Query, now = new Date(), signal?: AbortSignal) {
  const r = range(selection, now);
  if (!r.from) {
    return { ...r.coverage(false), uniqueVisitors: null, daily: r.dates.map(date => ({ date, visitors: null })) };
  }
  const result = await aggregate(query => visitorCounts(r.from!, r.endDate, q ?? query, r.live?.asOf), signal);
  const totals = result.rows.filter(row => Number(row.grouping) === 1);
  if (totals.length !== 1) throw new AnalyticsFailure("ANALYTICS_INVALID_RESULT", "invalid analytics result");
  const byDay = new Map(result.rows.filter(row => Number(row.grouping) === 0).map(row => [String(row.date), numeric(row.n)]));
  const total = numeric(totals[0].n);
  return {
    ...r.coverage(total > 0),
    uniqueVisitors: r.count(total),
    daily: r.dates.map(date => ({ date, visitors: r.dailyCount(date, byDay) })),
  };
}

export async function courseSummary(selection: Selection, q?: Query, now = new Date(), catalogue?: CourseTitle[], signal?: AbortSignal) {
  const r = range(selection, now);
  const startDate = r.live && r.from ? r.from : r.startDate;
  const window = { ...r.live, period: r.period, startDate, endDate: r.endDate, timeZone: r.timeZone };
  if (!r.from) {
    return {
      ...window, ...r.coverage(false), totalViews: null, uniqueViewers: null, coursesViewed: null,
      daily: r.dates.map(date => ({ date, views: null })), courses: [],
    };
  }
  const started = performance.now();
  const { rows } = await aggregate(query => courseCounts(r.from!, r.endDate, q ?? query, r.live?.asOf), signal);
  const totals = rows.filter(row => Number(row.grouping) === 3);
  if (totals.length !== 1) throw new AnalyticsFailure("ANALYTICS_INVALID_RESULT", "invalid analytics result");
  const byDay = new Map(rows.filter(row => Number(row.grouping) === 1).map(row => [String(row.date), numeric(row.views)]));
  const ranking = rows.filter(row => Number(row.grouping) === 2).map(row => {
    const courseId = String(row.course_id);
    return { courseId, totalViews: numeric(row.views), uniqueViewers: numeric(row.viewers) };
  }).sort((a, b) => b.totalViews - a.totalViews || a.courseId.localeCompare(b.courseId));
  const totalViews = numeric(totals[0].views);
  const coursesViewed = numeric(totals[0].courses);
  const daily = r.dates.filter(date => date >= startDate).map(date => ({ date, views: r.dailyCount(date, byDay) }));
  if (daily.reduce((n, item) => n + (item.views ?? 0), 0) !== totalViews ||
    ranking.reduce((n, item) => n + item.totalViews, 0) !== totalViews || ranking.length !== coursesViewed) {
    throw new AnalyticsFailure("ANALYTICS_INVALID_RESULT", "analytics reconciliation failed");
  }
  const names = await courseNames(ranking.map(({ courseId }) => courseId), performance.now() - started, catalogue, signal);
  return {
    ...window, ...r.coverage(totalViews > 0), totalViews: r.count(totalViews),
    uniqueViewers: r.count(numeric(totals[0].viewers)), coursesViewed: r.count(coursesViewed),
    daily, courseNamesReason: names.reason,
    courses: ranking.map(row => ({ ...row, courseName: names.titles.get(row.courseId) || row.courseId })),
  };
}
