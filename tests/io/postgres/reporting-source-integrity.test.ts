import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { GET as getCourseViews } from "@/app/api/integration/reporting/course-views/route";
import { GET as getOrders } from "@/app/api/integration/reporting/orders/route";
import { GET as getStudents } from "@/app/api/integration/reporting/students/route";
import { POST as collectEvent } from "@/app/api/reporting/events/route";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";

test("Reporting preserves source integrity and historical course identity", {
  skip: process.env.REPORTING_TEST_PG !== "1",
}, async (t) => {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl, "Set DATABASE_URL to a disposable PostgreSQL database");
  const schema = `reporting_source_${randomUUID().replaceAll("-", "")}`;
  const client = new Client({ connectionString: databaseUrl, ssl: postgresSsl(databaseUrl) });
  await client.connect();
  t.after(async () => {
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await client.end();
    }
  });
  await client.query(`CREATE SCHEMA ${schema}`);

  const schemaUrl = new URL(databaseUrl);
  schemaUrl.searchParams.set("options", `-c search_path=${schema}`);
  process.env.DATABASE_URL = schemaUrl.toString();
  process.env.STORAGE_BACKEND = "postgres";
  process.env.DATA_S3_BUCKET = "reporting-test-unused";
  process.env.PORTAL_STUDENTS_TOKEN = "reporting-test-token";
  process.env.REPORTING_ANALYTICS_APPROVED = "true";
  process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-03";
  process.env.REPORTING_ANALYTICS_VERIFIED_THROUGH = "2026-12-03";
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-04T03:00:00Z") });
  const pool = getPool();

  try {
    await ensureSchema();
    const productPath = "learning_guide/product.json";
    const corruptContent = "{ malformed aggregate";
    const visitorId = randomUUID();
    await query(
      "INSERT INTO reporting_page_events(event_id,visitor_id,event_type,course_id,occurred_at) VALUES ($1,$2,'course','historical-course','2026-12-03T01:00:00Z'),($3,$2,'visit',NULL,'2026-12-03T01:00:00Z')",
      [randomUUID(), visitorId, randomUUID()]
    );
    const writeProductFixture = (content: string) => query(
      "INSERT INTO app_files(path,storage,content,byte_size) VALUES ($1,'db',$2,$3) ON CONFLICT (path) DO UPDATE SET content = excluded.content, byte_size = excluded.byte_size",
      [productPath, content, Buffer.byteLength(content)]
    );
    const assertProductUnchanged = async () => {
      const stored = await query<{ content: string }>("SELECT content FROM app_files WHERE path = $1", [productPath]);
      assert.ok(stored.rows[0]?.content === corruptContent, "GET must leave the corrupt aggregate row intact");
    };
    const request = (report: string) => new Request(`https://portal.example/api/integration/reporting/${report}?period=1`, {
      headers: { authorization: "Bearer reporting-test-token" },
    });

    await t.test("registration metrics stay unavailable and the visitor count survives", async () => {
      await writeProductFixture(corruptContent);
      const response = await getStudents(request("students"));
      await assertProductUnchanged();
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(report.totalRegisteredStudents, null);
      assert.equal(report.newRegistrations, null);
      assert.equal(report.todayDate, "2026-12-04");
      assert.equal(report.todayRegistrations, null);
      assert.equal(report.uniqueVisitors, 1);
      assert.deepEqual(report.daily, [{ date: "2026-12-03", visitors: 1, registrations: null, paying: null }]);
    });

    await t.test("protected student report includes today from the persisted snapshot", async () => {
      const student = (id: string, createdAt: string) => ({ id, status: "active", createdAt });
      const previous = student("previous", "2026-12-03T15:59:59.999Z");
      const midnight = student("midnight", "2026-12-03T16:00:00Z");
      const now = student("current", "2026-12-04T03:00:00Z");
      const future = student("future", "2026-12-04T03:00:00.001Z");
      const noToken = new Request(request("students").url);
      assert.equal((await getStudents(noToken)).status, 401);
      for (const [users, expectedToday] of [
        [[previous, future], 0],
        [[previous, midnight, midnight, now, future], 2],
      ] as const) {
        await writeProductFixture(JSON.stringify({ version: 1, users, sessions: [], courses: [] }));
        const response = await getStudents(request("students"));
        assert.equal(response.status, 200);
        const report = await response.json();
        assert.equal(report.todayDate, "2026-12-04");
        assert.equal(report.todayRegistrations, expectedToday);
        assert.equal(report.newRegistrations, 1);
        assert.equal(report.totalRegisteredStudents, 1);
        assert.deepEqual(report.daily, [{ date: "2026-12-03", visitors: 1, registrations: 1, paying: null }]);
      }
    });

    await t.test("the orders endpoint returns the amount of the paid subscription orders in the selected period", async () => {
      process.env.APP_ENV = "DEV";
      const order = { paymentMode: "stripe", status: "paid", kind: "purchase", currency: "usd", paidAt: "2026-12-03T01:00:00Z" };
      await writeProductFixture(JSON.stringify({
        version: 1, users: [], sessions: [], courses: [],
        orders: [{ ...order, id: "everything", amountMinor: 9900 }, { ...order, id: "science", amountMinor: 3900 }],
      }));
      const response = await getOrders(request("orders"));
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(Object.hasOwn(report, "todayDate"), false);
      assert.equal(Object.hasOwn(report, "todayRegistrations"), false);
      assert.equal(report.recordedOrders, 2);
      assert.equal(report.currency, "USD");
      assert.equal(report.recordedAmountMinor, 13800);
      assert.equal(report.netCollectedMinor, null);
    });

    await t.test("the USD orders endpoint isolates foreign-currency records", async () => {
      process.env.APP_ENV = "DEV";
      const usd = { id: "usd", paymentMode: "stripe", status: "paid", kind: "purchase", currency: "usd", amountMinor: 1935, paidAt: "2026-12-03T01:00:00Z" };
      const hkd = { ...usd, id: "hkd", currency: "HKD", amountMinor: 15250 };
      const seedOrders = (orders: unknown[]) => writeProductFixture(JSON.stringify({
        version: 1, users: [], sessions: [], courses: [], orders,
      }));

      await seedOrders([usd, hkd]);
      const mixed = await getOrders(request("orders"));
      assert.equal(mixed.status, 200);
      assert.equal((await mixed.json()).recordedAmountMinor, 1935);

      await seedOrders([hkd]);
      const foreignOnly = await getOrders(request("orders"));
      assert.equal(foreignOnly.status, 200);
      const emptyUsd = await foreignOnly.json();
      assert.equal(emptyUsd.recordedOrders, 0);
      assert.equal(emptyUsd.recordedAmountMinor, 0);

      for (const invalid of [
        [{ ...usd, currency: undefined }, hkd],
        [{ ...usd, currency: "bad" }, hkd],
        [{ ...usd, amountMinor: -1 }, hkd],
        [usd, { ...usd, amountMinor: 999 }, hkd],
      ]) {
        await seedOrders(invalid);
        assert.equal((await getOrders(request("orders"))).status, 503);
      }
    });

    await t.test("course history stays available using its stored key", async () => {
      await writeProductFixture(corruptContent);
      const response = await getCourseViews(request("course-views"));
      await assertProductUnchanged();
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(Object.hasOwn(report, "todayDate"), false);
      assert.equal(Object.hasOwn(report, "todayRegistrations"), false);
      assert.equal(report.totalViews, 1);
      assert.deepEqual(report.courses, [{ courseId: "historical-course", courseName: "historical-course", totalViews: 1, uniqueViewers: 1 }]);
    });

    await t.test("Admin course views stay grouped when the visible slug changes", async () => {
      const adminCourseId = randomUUID();
      const [earlierEvent, laterEvent] = [randomUUID(), randomUUID()];
      const writeMirror = (slug: string) => writeProductFixture(JSON.stringify({
        version: 1,
        users: [],
        sessions: [],
        courses: [{ id: slug, slug, adminCourseId, origin: "admin", status: "published", title: "Renamed Course", sections: [] }],
      }));
      const collect = (id: string, courseId: string) => collectEvent(new Request("https://portal.example/api/reporting/events", {
        method: "POST",
        headers: { host: "portal.example", origin: "https://portal.example", cookie: "lg_analytics_consent=optional", "user-agent": "Mozilla/5.0" },
        body: JSON.stringify({ id, visitorId, type: "course", courseId }),
      }));

      await writeMirror("previous-slug");
      process.env.PORTAL_COURSE_SOURCE = "store";
      assert.equal((await collect(earlierEvent, "previous-slug")).status, 400);
      process.env.PORTAL_COURSE_SOURCE = "admin";
      process.env.ADMIN_PORTAL_BASE_URL = "https://admin.example";
      process.env.ADMIN_PORTAL_API_TOKEN = "test-catalogue-token";
      assert.equal((await collect(earlierEvent, "previous-slug")).status, 204);
      await writeMirror("new-slug");
      assert.equal((await collect(laterEvent, "new-slug")).status, 204);

      // The real database clock is independent of the route's fixed reporting clock.
      await query("UPDATE reporting_page_events SET occurred_at = '2026-12-03T02:00:00Z' WHERE event_id = ANY($1::uuid[])", [[earlierEvent, laterEvent]]);
      const response = await getCourseViews(request("course-views"));
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(report.totalViews, 3);
      assert.deepEqual(report.courses[0], { courseId: adminCourseId, courseName: "Renamed Course", totalViews: 2, uniqueViewers: 1 });
    });
  } finally {
    await pool.end();
  }
});
