import { query } from "@/services/persistence/db";

type Row = Record<string, unknown>;
export type Query = (sql: string, params: unknown[]) => Promise<{ rows: Row[] }>;

const interval = "occurred_at >= ($1::date::timestamp AT TIME ZONE 'Asia/Hong_Kong') AND occurred_at < (($2::date + 1)::timestamp AT TIME ZONE 'Asia/Hong_Kong')";
const day = "(occurred_at AT TIME ZONE 'Asia/Hong_Kong')::date::text";

export function visitorCounts(from: string, endDate: string, q: Query = query) {
  return q(`SELECT GROUPING(${day}) AS grouping, ${day} AS date, COUNT(DISTINCT visitor_id) AS n
    FROM reporting_page_events WHERE ${interval} AND event_type = 'visit'
    GROUP BY GROUPING SETS ((), (${day}))`, [from, endDate]);
}

export function courseCounts(from: string, endDate: string, q: Query = query) {
  return q(`SELECT GROUPING(${day}, course_id) AS grouping, ${day} AS date, course_id,
      COUNT(*) AS views, COUNT(DISTINCT visitor_id) AS viewers, COUNT(DISTINCT course_id) AS courses
      FROM reporting_page_events WHERE ${interval} AND event_type IN ('course','lesson')
      GROUP BY GROUPING SETS ((), (${day}), (course_id))`, [from, endDate]);
}
