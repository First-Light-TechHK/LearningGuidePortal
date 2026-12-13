import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { visitorSummary, courseSummary } from "@/modules/reporting/analytics";
import { postgresSsl } from "@/services/persistence/db";

test("Postgres event uniqueness and Hong Kong distinct counts reconcile", { skip: process.env.REPORTING_TEST_PG !== "1" }, async () => {
  const databaseUrl = process.env.DATABASE_URL;
  const client = new Client(databaseUrl ? { connectionString: databaseUrl, ssl: postgresSsl(databaseUrl) } : undefined);
  await client.connect();
  const schema = `reporting_test_${randomUUID().replaceAll("-", "")}`;
  const previousApproved = process.env.REPORTING_ANALYTICS_APPROVED, previousStart = process.env.REPORTING_ANALYTICS_START_DATE, previousVerified = process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH;
  process.env.REPORTING_ANALYTICS_APPROVED = "true"; process.env.REPORTING_ANALYTICS_START_DATE = "2026-11-27"; process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-03";
  try {
    await client.query(`CREATE SCHEMA ${schema}`); await client.query(`SET search_path TO ${schema}`);
    await client.query(await readFile("db/migrations/030_reporting_events.sql", "utf8"));
    await client.query(await readFile("db/migrations/031_reporting_daily.sql", "utf8"));
    const columns = await client.query("SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2", [schema, "reporting_page_events"]);
    assert.ok(columns.rows.some(row => row.column_name === "student_id"));
    const a = randomUUID(), b = randomUUID(), first = randomUUID();
    const insert = "INSERT INTO reporting_page_events(event_id,visitor_id,event_type,course_id,lesson_id,occurred_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_id) DO NOTHING";
    const firstRow = [first, a, "visit", null, null, "2026-12-01T16:00:00Z"];
    await client.query(insert, firstRow); await client.query(insert, firstRow);
    await client.query(insert, [randomUUID(), a, "visit", null, null, "2026-12-02T16:00:00Z"]);
    await client.query(insert, [randomUUID(), a, "course", "c1", null, "2026-12-02T00:00:00Z"]);
    await client.query(insert, [randomUUID(), a, "lesson", "c2", "l1", "2026-12-02T16:00:00Z"]);
    await client.query(insert, [randomUUID(), b, "course", "c1", null, "2026-12-02T16:00:00Z"]);
    const q = async (sql: string, args: unknown[]) => ({ rows: (await client.query(sql, args)).rows });
    const now = new Date("2026-12-04T03:00:00Z");
    const visitors = await visitorSummary(7, q, now);
    assert.equal(visitors.uniqueVisitors, 1);
    assert.deepEqual(visitors.daily.slice(-2).map(d => d.visitors), [1, 1]);
    const course = await courseSummary(7, q, now, [{ id: "c1", title: "One" }, { id: "c2", title: "Two" }]);
    assert.equal(course.totalViews, 3); assert.equal(course.uniqueViewers, 2); assert.equal(course.coursesViewed, 2);
    assert.deepEqual(course.daily.slice(-2).map(d => d.views), [1, 2]);
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); await client.end();
    if (previousApproved === undefined) delete process.env.REPORTING_ANALYTICS_APPROVED; else process.env.REPORTING_ANALYTICS_APPROVED = previousApproved;
    if (previousVerified === undefined) delete process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH; else process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = previousVerified;
    if (previousStart === undefined) delete process.env.REPORTING_ANALYTICS_START_DATE; else process.env.REPORTING_ANALYTICS_START_DATE = previousStart;
  }
});
