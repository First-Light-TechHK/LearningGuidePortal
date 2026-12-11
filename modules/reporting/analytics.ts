import { analyticsConfigured, stableCourseId } from "./events";
import { registrationReport, type ReportingPeriod } from "./registrations";
import { query } from "@/services/persistence/db";
import { readPersistedProductSnapshot } from "@/services/productStore";

type Row = Record<string, unknown>;
type Query = (sql: string, params: unknown[]) => Promise<{ rows: Row[] }>;
// A plain period retains the fully verified contract. Only the reporting UI
// opts into observed counts with explicit coverage and gaps.
type Selection = ReportingPeriod | { period: ReportingPeriod; coverage: "observed" };

export function reportSelection(period: ReportingPeriod, request: Request): Selection {
  // Legacy clients cannot label gaps and must never present an incomplete total as complete.
  return new URL(request.url).searchParams.get("coverage") === "observed"
    ? { period, coverage: "observed" } : period;
}

function range(selection: Selection, now: Date) {
  const strict = typeof selection === "number";
  const period = strict ? selection : selection.period;
  const { startDate, endDate, timeZone, daily } = registrationReport([], period, now);
  const coverageStartDate = analyticsConfigured() ? process.env.REPORTING_ANALYTICS_START_DATE! : null;
  const through = process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH || "";
  const instant = Date.parse(`${through}T00:00:00Z`);
  const coverageVerifiedThrough = coverageStartDate && through >= coverageStartDate && through <= endDate &&
    /^\d{4}-\d{2}-\d{2}$/.test(through) && Number.isFinite(instant) && new Date(instant).toISOString().slice(0, 10) === through
    ? through : null;
  const complete = coverageStartDate && coverageStartDate <= startDate && coverageVerifiedThrough === endDate;
  if (strict && !complete) throw new Error("analytics coverage unavailable");

  const from = coverageStartDate && coverageStartDate <= endDate
    ? (coverageStartDate > startDate ? coverageStartDate : startDate) : null;
  const dates = daily.map(item => item.date);
  const verified = (date: string) => from !== null && coverageVerifiedThrough !== null && date >= from && date <= coverageVerifiedThrough;
  function coverage(hasEvents: boolean) {
    let coverageStatus = "unverified";
    if (complete) coverageStatus = "complete";
    else if (!from || (!hasEvents && !verified(from))) coverageStatus = "unavailable";
    else if (coverageVerifiedThrough === endDate) coverageStatus = "partial";
    return { coverageStartDate, coverageVerifiedThrough, coverageStatus };
  }
  // Only an attested absence of events is a zero. Unverified positive counts
  // are observations, never a claim that every event arrived.
  function count(value: number) {
    return value > 0 || verified(endDate) ? value : null;
  }
  function dailyCount(date: string, counts: Map<string, number>) {
    return counts.get(date) ?? (verified(date) ? 0 : null);
  }
  return { period, startDate, endDate, timeZone, dates, from, coverage, count, dailyCount };
}

const interval = "occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Hong_Kong') AND occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Hong_Kong')";
const day = "(occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date::text";
const numeric = (value: unknown) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid analytics count");
  return n;
};

/** Server-side SQL aggregation: no identifiers or raw events are returned. */
export async function visitorSummary(selection: Selection, q: Query = query, now = new Date()) {
  const r = range(selection, now);
  if (!r.from) {
    return { ...r.coverage(false), uniqueVisitors: null, daily: r.dates.map(date => ({ date, visitors: null })) };
  }
  const result = await q(`SELECT GROUPING(${day}) AS grouping, ${day} AS date, COUNT(DISTINCT visitor_id) AS n
    FROM reporting_page_events WHERE ${interval} AND event_type = 'visit'
    GROUP BY GROUPING SETS ((), (${day}))`, [r.from, r.endDate]);
  const totals = result.rows.filter(row => Number(row.grouping) === 1);
  if (totals.length !== 1) throw new Error("invalid analytics result");
  const byDay = new Map(result.rows.filter(row => Number(row.grouping) === 0).map(row => [String(row.date), numeric(row.n)]));
  const total = numeric(totals[0].n);
  return {
    ...r.coverage(total > 0),
    uniqueVisitors: r.count(total),
    daily: r.dates.map(date => ({ date, visitors: r.dailyCount(date, byDay) })),
  };
}

export async function courseSummary(selection: Selection, q: Query = query, now = new Date(), catalogue?: Array<{ id: string; adminCourseId?: string; title: string }>) {
  const r = range(selection, now);
  const window = { period: r.period, startDate: r.startDate, endDate: r.endDate, timeZone: r.timeZone };
  if (!r.from) {
    return {
      ...window, ...r.coverage(false), totalViews: null, uniqueViewers: null, coursesViewed: null,
      daily: r.dates.map(date => ({ date, views: null })), courses: [],
    };
  }
  const [aggregate, data] = await Promise.all([
    q(`SELECT GROUPING(${day}, course_id) AS grouping, ${day} AS date, course_id,
      COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS viewers, COUNT(DISTINCT course_id) AS courses
      FROM reporting_page_events WHERE ${interval} AND event_type IN ('course','lesson')
      GROUP BY GROUPING SETS ((), (${day}), (course_id))`, [r.from, r.endDate]),
    catalogue ? Promise.resolve(catalogue) : readPersistedProductSnapshot().then(x => x.courses).catch(() => []),
  ]);
  const totals = aggregate.rows.filter(row => Number(row.grouping) === 3);
  if (totals.length !== 1) throw new Error("invalid analytics result");
  const titles = new Map(data.map(item => [stableCourseId(item), item.title]));
  const byDay = new Map(aggregate.rows.filter(row => Number(row.grouping) === 1).map(row => [String(row.date), numeric(row.views)]));
  const ranking = aggregate.rows.filter(row => Number(row.grouping) === 2).map(row => {
    const courseId = String(row.course_id);
    const courseName = titles.get(courseId) || courseId;
    return { courseId, courseName, totalViews: numeric(row.views), uniqueViewers: numeric(row.viewers) };
  }).sort((a, b) => b.totalViews - a.totalViews || a.courseId.localeCompare(b.courseId));
  const totalViews = numeric(totals[0].views);
  const coursesViewed = numeric(totals[0].courses);
  const daily = r.dates.map(date => ({ date, views: r.dailyCount(date, byDay) }));
  if (daily.reduce((n, item) => n + (item.views ?? 0), 0) !== totalViews ||
    ranking.reduce((n, item) => n + item.totalViews, 0) !== totalViews || ranking.length !== coursesViewed) {
    throw new Error("analytics reconciliation failed");
  }
  return {
    ...window, ...r.coverage(totalViews > 0), totalViews: r.count(totalViews),
    uniqueViewers: r.count(numeric(totals[0].viewers)), coursesViewed: r.count(coursesViewed),
    daily, courses: ranking,
  };
}
