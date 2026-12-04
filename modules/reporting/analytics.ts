import { analyticsConfigured, stableCourseId } from "./events";
import { registrationReport, type ReportingPeriod } from "./registrations";
import { query } from "@/services/persistence/db";
import { readPersistedProductSnapshot } from "@/services/productStore";

type Row = Record<string, unknown>;
type Query = (sql: string, params: unknown[]) => Promise<{ rows: Row[] }>;
function range(period: ReportingPeriod, now = new Date()) {
  const r = registrationReport([], period, now);
  // Operations must attest monitoring and complete ingestion through the last requested day.
  // A reachable database alone does not prove that browser events were not lost.
  const verifiedThrough = process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH || "";
  const verifiedDate = Date.parse(`${verifiedThrough}T00:00:00Z`);
  if (!analyticsConfigured() || !/^\d{4}-\d{2}-\d{2}$/.test(verifiedThrough) || !Number.isFinite(verifiedDate) || new Date(verifiedDate).toISOString().slice(0, 10) !== verifiedThrough || verifiedThrough > r.endDate || r.startDate < (process.env.REPORTING_ANALYTICS_START_DATE || "") || r.endDate > verifiedThrough) throw new Error("analytics coverage unavailable");
  return { ...r, coverageStartDate: process.env.REPORTING_ANALYTICS_START_DATE! };
}
const interval = "occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Hong_Kong') AND occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Hong_Kong')";
const day = "(occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date::text";
const numeric = (value: unknown) => {
  const n = Number(value); if (!Number.isSafeInteger(n) || n < 0) throw new Error("invalid analytics count"); return n;
};

/** Server-side SQL aggregation: no identifiers or raw events are returned. */
export async function visitorSummary(period: ReportingPeriod, q: Query = query, now = new Date()) {
  const r = range(period, now), params = [r.startDate, r.endDate];
  const result = await q(`SELECT GROUPING(${day}) AS grouping, ${day} AS date, COUNT(DISTINCT visitor_id) AS n
    FROM reporting_page_events WHERE ${interval} AND event_type = 'visit'
    GROUP BY GROUPING SETS ((), (${day}))`, params);
  const totals = result.rows.filter(row => Number(row.grouping) === 1);
  if (totals.length !== 1) throw new Error("invalid analytics result");
  const byDay = new Map(result.rows.filter(row => Number(row.grouping) === 0).map(row => [String(row.date), numeric(row.n)]));
  return { coverageStartDate: r.coverageStartDate, uniqueVisitors: numeric(totals[0].n), daily: r.daily.map(item => ({ date: item.date, visitors: byDay.get(item.date) ?? 0 })) };
}
export async function courseSummary(period: ReportingPeriod, q: Query = query, now = new Date(), catalogue?: Array<{ id: string; adminCourseId?: string; title: string }>) {
  const r = range(period, now), params = [r.startDate, r.endDate];
  const [aggregate, data] = await Promise.all([
    q(`SELECT GROUPING(${day}, course_id) AS grouping, ${day} AS date, course_id,
      COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS viewers, COUNT(DISTINCT course_id) AS courses
      FROM reporting_page_events WHERE ${interval} AND event_type IN ('course','lesson')
      GROUP BY GROUPING SETS ((), (${day}), (course_id))`, params),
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
  const result = { period, startDate: r.startDate, endDate: r.endDate, timeZone: r.timeZone, coverageStartDate: r.coverageStartDate,
    totalViews: numeric(totals[0].views), uniqueViewers: numeric(totals[0].viewers), coursesViewed: numeric(totals[0].courses),
    daily: r.daily.map(item => ({ date: item.date, views: byDay.get(item.date) ?? 0 })), courses: ranking };
  if (result.daily.reduce((n, item) => n + item.views, 0) !== result.totalViews || ranking.reduce((n, item) => n + item.totalViews, 0) !== result.totalViews || ranking.length !== result.coursesViewed) throw new Error("analytics reconciliation failed");
  return result;
}
