import { analyticsConfigured } from "./events";
import { registrationReport, type ReportingPeriod } from "./registrations";
import { query } from "@/services/persistence/db";
import { readProductData } from "@/services/productStore";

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
  const [total, daily] = await Promise.all([
    q(`SELECT COUNT(DISTINCT visitor_id) AS n FROM reporting_page_events WHERE ${interval} AND event_type = 'visit'`, params),
    q(`SELECT ${day} AS date, COUNT(DISTINCT visitor_id) AS n FROM reporting_page_events WHERE ${interval} AND event_type = 'visit' GROUP BY 1 ORDER BY 1`, params),
  ]);
  if (total.rows.length !== 1) throw new Error("invalid analytics result");
  const byDay = new Map(daily.rows.map(row => [String(row.date), numeric(row.n)]));
  return { coverageStartDate: r.coverageStartDate, uniqueVisitors: numeric(total.rows[0].n), daily: r.daily.map(item => ({ date: item.date, visitors: byDay.get(item.date) ?? 0 })) };
}
export async function courseSummary(period: ReportingPeriod, q: Query = query, now = new Date(), catalogue?: Array<{ id: string; title: string }>) {
  const r = range(period, now), params = [r.startDate, r.endDate];
  const [total, daily, courses, data] = await Promise.all([
    q(`SELECT COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS viewers, COUNT(DISTINCT course_id) AS courses FROM reporting_page_events WHERE ${interval} AND event_type IN ('course','lesson')`, params),
    q(`SELECT ${day} AS date, COUNT(*) AS views FROM reporting_page_events WHERE ${interval} AND event_type IN ('course','lesson') GROUP BY 1 ORDER BY 1`, params),
    q(`SELECT course_id, COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS viewers FROM reporting_page_events WHERE ${interval} AND event_type IN ('course','lesson') GROUP BY course_id ORDER BY views DESC, course_id`, params),
    catalogue ? Promise.resolve(catalogue) : readProductData().then(x => x.courses),
  ]);
  if (total.rows.length !== 1) throw new Error("invalid analytics result");
  const titles = new Map(data.map(item => [item.id, item.title]));
  const byDay = new Map(daily.rows.map(row => [String(row.date), numeric(row.views)]));
  const ranking = courses.rows.map(row => {
    const courseId = String(row.course_id), courseName = titles.get(courseId);
    if (!courseName) throw new Error("course catalogue entry unavailable");
    return { courseId, courseName, totalViews: numeric(row.views), uniqueViewers: numeric(row.viewers) };
  });
  const result = { period, startDate: r.startDate, endDate: r.endDate, timeZone: r.timeZone, coverageStartDate: r.coverageStartDate,
    totalViews: numeric(total.rows[0].views), uniqueViewers: numeric(total.rows[0].viewers), coursesViewed: numeric(total.rows[0].courses),
    daily: r.daily.map(item => ({ date: item.date, views: byDay.get(item.date) ?? 0 })), courses: ranking };
  if (result.daily.reduce((n, item) => n + item.views, 0) !== result.totalViews || ranking.reduce((n, item) => n + item.totalViews, 0) !== result.totalViews || ranking.length !== result.coursesViewed) throw new Error("analytics reconciliation failed");
  return result;
}
