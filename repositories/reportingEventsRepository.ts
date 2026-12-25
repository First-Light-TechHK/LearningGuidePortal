import { query } from "@/services/persistence/db";

type Row = Record<string, unknown>;
export type Query = (sql: string, params: unknown[]) => Promise<{ rows: Row[] }>;

export function insertReportingEvent(event: { id: string; visitorId: string; type: string; courseId: string | null; lessonId: string | null }, studentId: string | null, day: string) {
  // The database owns occurred_at. A verification spanning midnight must not
  // shift the observation into a different reporting interval.
  return query(`WITH cutoff AS (SELECT (now() AT TIME ZONE 'Asia/Hong_Kong')::date = $7::date AS valid),
    recorded AS (
      INSERT INTO reporting_page_events (event_id, visitor_id, event_type, course_id, lesson_id, student_id)
        SELECT $1::uuid, $2::uuid, $3, $4, $5, $6 FROM cutoff WHERE valid
        ON CONFLICT (event_id) DO NOTHING
    ) SELECT valid FROM cutoff`,
    [event.id, event.visitorId, event.type, event.courseId, event.lessonId, studentId, day]);
}

const interval = "occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Hong_Kong') AND occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Hong_Kong')";
// One statement gives both parts of the read model the same MVCC snapshot.
// A date may contain both old and new events. Never add distinct counts.
// A daily row cannot tell whether a hit happened before the live cutoff.
// Use only raw events for today and keep both historical storage formats
// disjoint, so an event is counted once even across the rollup migration.
function observations(asOf?: string) {
  const projectedEnd = asOf ? "($2::date - 1)" : "$2::date";
  const raw = asOf
    ? "(NOT in_daily OR occurred_at >= ($2::date::timestamp AT TIME ZONE 'Asia/Hong_Kong')) AND occurred_at <= $3::timestamptz"
    : "NOT in_daily";
  return `
  WITH observations AS (
    SELECT hk_day::text AS day, visitor_id, course_id, hits
      FROM reporting_daily_visitors WHERE hk_day BETWEEN $1::date AND ${projectedEnd}
    UNION ALL
    SELECT (occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date::text, visitor_id, course_id, 1
      FROM reporting_page_events WHERE ${raw} AND ${interval}
  )`;
}

export function visitorCounts(from: string, endDate: string, q: Query = query, asOf?: string) {
  return q(`${observations(asOf)}
    SELECT GROUPING(day) AS grouping, day AS date, COUNT(DISTINCT visitor_id) AS n
    FROM observations WHERE course_id IS NULL
    GROUP BY GROUPING SETS ((), (day))`, asOf ? [from, endDate, asOf] : [from, endDate]);
}

export function courseCounts(from: string, endDate: string, q: Query = query, asOf?: string) {
  return q(`${observations(asOf)}
    SELECT GROUPING(day, course_id) AS grouping, day AS date, course_id,
      COALESCE(SUM(hits), 0) AS views, COUNT(DISTINCT visitor_id) AS viewers, COUNT(DISTINCT course_id) AS courses
      FROM observations WHERE course_id IS NOT NULL
      GROUP BY GROUPING SETS ((), (day), (course_id))`, asOf ? [from, endDate, asOf] : [from, endDate]);
}
