import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client, Pool } from "pg";
import { courseCounts, visitorCounts } from "@/repositories/reportingEventsRepository";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

test("daily projection counts each accepted event once across migration and transaction boundaries", async () => {
  await checkDailyProjection("migration");
});

test("application bootstrap preserves the daily projection of a preexisting legacy report", async () => {
  await checkDailyProjection("bootstrap");
});

async function checkDailyProjection(install: "migration" | "bootstrap") {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "rollup_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: postgresSsl(db) });
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const pool = new Pool({ connectionString: scoped.toString(), max: 8, ssl: postgresSsl(db) });
  await client.connect();
  try {
    await client.query("CREATE SCHEMA " + schema + "; SET search_path TO " + schema);
    const q = (sql: string, params: unknown[]) => client.query(sql, params);
    const a = randomUUID(), b = randomUUID(), legacy = randomUUID();
    const before = "2026-12-01T15:59:59.999Z", midnight = "2026-12-01T16:00:00Z";
    const insert = "INSERT INTO reporting_page_events(event_id, visitor_id, course_id, event_type, occurred_at) VALUES ($1,$2,$3,CASE WHEN $3::text IS NULL THEN 'visit' ELSE 'course' END,$4) ON CONFLICT DO NOTHING";
    await client.query(await readFile("db/migrations/030_reporting_events.sql", "utf8"));
    await client.query(insert, [legacy, a, "a", before]);
    await client.query(insert, [randomUUID(), a, null, before]);
    const migration = await readFile("db/migrations/031_reporting_daily.sql", "utf8");
    if (install === "bootstrap") {
      process.env.DATABASE_URL = scoped.toString();
      try {
        await ensureSchema();
      } finally {
        await getPool().end();
        process.env.DATABASE_URL = db;
      }
    } else {
      await client.query(migration);
    }
    const count = async () => (await client.query("SELECT COUNT(*)::int AS n FROM reporting_daily_visitors")).rows[0].n;
    assert.equal(await count(), 0);
    const duplicate = randomUUID();
    await Promise.all(Array.from({length: 32}, (_, i) =>
      pool.query(insert, [i < 16 ? duplicate : randomUUID(), a, "a", before])));
    assert.equal(await count(), 1);
    await client.query(insert, [legacy, a, "a", before]);
    await client.query(insert, [randomUUID(), a, "a", midnight]);
    await client.query(insert, [randomUUID(), b, "b", midnight]);
    for (const date of [before, before, midnight]) await client.query(insert, [randomUUID(), a, null, date]);
    if (install === "migration") await client.query(migration);
    const dates = ["2026-12-01", "2026-12-02"] as const;
    const courses = async () => (await courseCounts(...dates, q)).rows;
    const summary = async () => (await courses()).find(row => row.grouping === 3)!;
    assert.equal(Number((await summary()).views), 20);
    assert.equal(Number((await summary()).viewers), 2);
    assert.equal(Number((await summary()).courses), 2);
    assert.equal(Number((await courses()).find(r => r.grouping === 1 && r.date === dates[0])?.views), 18);
    assert.equal(Number((await courses()).find(r => r.grouping === 2 && r.course_id === "a")?.views), 19);
    const visitors = (await visitorCounts(...dates, q)).rows;
    assert.equal(visitors.length, 3);
    for (const row of visitors) assert.equal(Number(row.n), 1);
    await client.query("BEGIN");
    await client.query("UPDATE reporting_page_events SET occurred_at=$1 WHERE event_id=$2", [midnight, duplicate]);
    await client.query("DELETE FROM reporting_page_events WHERE course_id='b'");
    assert.equal(Number((await summary()).views), 19);
    assert.equal(Number((await courses()).find(r => r.grouping === 1 && r.date === dates[0])?.views), 17);
    await client.query("ROLLBACK");
    assert.equal(Number((await summary()).views), 20);
    assert.equal((await client.query("SELECT COUNT(*)::int AS n FROM reporting_page_events WHERE NOT in_daily")).rows[0].n, 2);
    await client.query("TRUNCATE reporting_page_events");
    assert.equal(await count(), 0);
    assert.equal(Number((await summary()).views), 0);
  } finally {
    await pool.end();
    await client.query("ROLLBACK");
    await client.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await client.end();
  }
}
