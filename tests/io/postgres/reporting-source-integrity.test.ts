import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { insertPaymentReceipt } from "@/repositories/paymentReceiptRepository";
import { checkedPayment } from "@/services/paymentEvidence";
import { paymentFixture } from "../../fixtures/reportingPayment";
import { Client } from "pg";
import { GET as getCourseViews } from "@/app/api/integration/reporting/course-views/route";
import { GET as getOrders } from "@/app/api/integration/reporting/orders/route";
import { GET as getStudents } from "@/app/api/integration/reporting/students/route";
import { POST as collectEvent } from "@/app/api/reporting/events/route";
import { readReportFacts } from "@/repositories/reportingRepository";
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
    // Represent the payment service's independent receipts separately from
    // imported snapshots. The signed webhook test exercises the actual writer.
    const recordReceipts = async (...orders: ReturnType<typeof paymentFixture>[]) => {
      const db = await pool.connect();
      try {
        for (const order of orders) {
          const receipt = checkedPayment(order);
          assert.ok(receipt);
          await insertPaymentReceipt(db, receipt);
        }
      } finally { db.release(); }
    };
    const productPath = "learning_guide/product.json";
    const corruptContent = "{ malformed aggregate";
    const visitorId = randomUUID();
    await query(
      "INSERT INTO reporting_page_events(event_id,visitor_id,event_type,course_id,occurred_at) VALUES ($1,$2,'course','historical-course','2026-12-03T01:00:00Z'),($3,$2,'visit',NULL,'2026-12-03T01:00:00Z')",
      [randomUUID(), visitorId, randomUUID()]
    );
    const writeProductFixture = (content: string) => query(
      "INSERT INTO app_files(path,storage,content,byte_size) VALUES ($1,'db',$2,$3) ON CONFLICT (path) DO UPDATE SET storage = 'db', s3_key = NULL, content = excluded.content, byte_size = excluded.byte_size",
      [productPath, content, Buffer.byteLength(content)]
    );
    const assertProductUnchanged = async () => {
      const stored = await query<{ content: string }>("SELECT content FROM app_files WHERE path = $1", [productPath]);
      assert.ok(stored.rows[0]?.content === corruptContent, "GET must leave the corrupt aggregate row intact");
    };
    const request = (report: string, period = 1) => new Request(`https://portal.example/api/integration/reporting/${report}?period=${period}`, {
      headers: { authorization: "Bearer reporting-test-token" },
    });
    const live = (report: string, period = 30) => {
      const base = request(report, period);
      return new Request(base.url + "&coverage=observed&window=through-today", { headers: base.headers });
    };

    await t.test("missing product stays unknown, verified empty snapshot is zero, and both sources missing gives 503", async () => {
      process.env.APP_ENV = "DEV";
      const absent = await (await getStudents(request("students"))).json();
      assert.equal(absent.registrationReason, "REGISTRATION_SOURCE_FAILED");
      assert.equal(absent.totalRegisteredStudents, null);
      assert.equal(absent.uniqueVisitors, 1);
      const unverified = request("students", 7);
      const bothFailed = await getStudents(unverified);
      assert.equal(bothFailed.status, 503);
      assert.equal((await bothFailed.json()).code, "reporting_sources_failed");
      await writeProductFixture(JSON.stringify({ version: 1, users: [], sessions: [], courses: [] }));
      const empty = await (await getStudents(unverified)).json();
      assert.equal(empty.uniqueVisitors, null);
      assert.equal(empty.coverageReason, "ANALYTICS_COVERAGE_INCOMPLETE");
      assert.equal(empty.totalRegisteredStudents, 0);
      assert.equal(empty.todayRegistrations, 0);
      assert.equal(empty.daily.length, 7);
      assert.ok(empty.daily.every((d: { registrations: number }) => d.registrations === 0));
      assert.equal((await getOrders(request("orders"))).status, 503);
    });

    await t.test("mixed store keeps snapshot-only rows and overlays only the relevant ORM rows by identity", async () => {
      process.env.APP_ENV = "DEV";
      const previous = { status: "active", createdAt: "2026-12-03T15:59:59.999Z" };
      const today = { status: "pending", createdAt: "2026-12-03T16:00:00Z" };
      const sale = (id: string, amount: number) => paymentFixture(id, amount, previous.createdAt);
      const snapshot = {
        version: 1, sessions: [],
        users: [{ id: "legacy", ...previous }, { id: "move", ...previous }, { id: "merge", ...previous },
          { id: "old", ...previous, createdAt: "2026-11-03T16:00:00Z" }, { id: "staff", ...today, role: "operator" }],
        courses: [{ id: "old-slug", title: "Old", adminCourseId: "historical-course" }],
        orders: [sale("one", 100), sale("two", 200)],
      };
      await writeProductFixture(JSON.stringify(snapshot));
      const add = (table: string, payload: { id: string } & Record<string, unknown>) =>
        query("INSERT INTO orm_rows(table_name, id, payload) VALUES ($1,$2,$3)", [table, payload.id, payload]);
      try {
        await add("users", { id: "move", ...today });
        await add("users", { id: "merge", ...today, mergedIntoUserId: "move" });
        await add("users", { id: "added", ...today });
        await add("courses", { ...snapshot.courses[0], title: "Renamed" });
        const overlay = sale("one", 300);
        await add("orders", overlay);
        await recordReceipts(overlay, snapshot.orders[1]);
        // A damaged, unrelated ORM document must not take out any of the reports.
        await query(`INSERT INTO orm_rows(table_name,id,payload) VALUES ('conversations','ignored','"unreadable"'::jsonb)`);
        for (const period of [1, 7, 30]) {
          const response = await getStudents(request("students", period));
          assert.equal(response.status, 200);
          const report = await response.json();
          assert.equal(report.todayRegistrations, 2);
          assert.equal(report.totalRegisteredStudents, 2);
          assert.equal(report.newRegistrations, period === 30 ? 2 : 1);
          assert.equal(report.daily.length, period);
          assert.equal(report.daily.at(-1).registrations, 1);
        }
        assert.equal((await (await getOrders(request("orders"))).json()).recordedAmountMinor, 500);
        assert.equal((await (await getCourseViews(request("course-views"))).json()).courses[0].courseName, "Renamed");
        // Missing mandatory arrays cannot be repaired by some ORM rows.
        await writeProductFixture(JSON.stringify({ ...snapshot, sessions: undefined }));
        assert.equal((await (await getStudents(request("students"))).json()).todayRegistrations, null);
        assert.equal((await getOrders(request("orders"))).status, 503);
        assert.equal((await (await getCourseViews(request("course-views"))).json()).courses[0].courseName, "historical-course");
      } finally {
        await query("DELETE FROM orm_rows");
      }
    });

    await t.test("a legacy JSON string ORM payload is decoded exactly once and a broken string is unavailable", async () => {
      process.env.APP_ENV = "DEV";
      const createdAt = "2026-12-03T15:59:59.999Z";
      const user = { id: "legacy", status: "active", createdAt };
      const course = { id: "slug", adminCourseId: "historical-course", title: "Legacy title" };
      const order = paymentFixture("legacy_string", 100, createdAt);
      await recordReceipts(order);
      const snapshot = { version: 1, users: [], sessions: [], courses: [] };
      await writeProductFixture(JSON.stringify({ ...snapshot, orders: [] }));
      try {
        for (const [table, row] of [["users", user], ["courses", course], ["orders", order]] as const) {
          await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ($1,$2,to_jsonb($3::text))", [table, row.id, JSON.stringify(row)]);
        }
        assert.equal((await (await getStudents(request("students"))).json()).totalRegisteredStudents, 1);
        assert.equal((await (await getCourseViews(request("course-views"))).json()).courses[0].courseName, "Legacy title");
        for (const orders of [[], undefined, null, { invalid: true }]) {
          await writeProductFixture(JSON.stringify({ ...snapshot, orders }));
          assert.equal((await (await getOrders(request("orders"))).json()).recordedAmountMinor, 100);
        }

        await query("UPDATE orm_rows SET payload = to_jsonb('broken'::text)");
        assert.equal((await (await getStudents(request("students"))).json()).totalRegisteredStudents, null);
        assert.equal((await (await getCourseViews(request("course-views"))).json()).courses[0].courseName, "historical-course");
        assert.equal((await getOrders(request("orders"))).status, 503);
      } finally {
        await query("DELETE FROM orm_rows");
      }
      assert.equal((await getOrders(request("orders"))).status, 503, "no usable collection must not produce zero orders");
    });

    await t.test("legacy S3 snapshots over 16 MiB still use one object read and the same ORM overlay", async () => {
      const source = Buffer.from(JSON.stringify({
        version: 1, users: [{ id: "account", createdAt: "2026-12-03T12:00:00Z", email: "ignored" }],
        courses: [], sessions: [], padding: "x".repeat(17 * 1024 * 1024),
      }));
      await query("UPDATE app_files SET storage='s3', content=NULL, s3_key='legacy', byte_size=$2 WHERE path=$1", [productPath, source.length]);
      const current = { id: "account", status: "active", createdAt: "2026-12-04T01:00:00Z" };
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('users','account',$1)", [{ ...current, nickname: "private" }]);
      try {
        let calls = 0;
        const rows = await readReportFacts("users", async key => {
          assert.equal(key, "legacy");
          calls++;
          return source;
        });
        assert.equal(calls, 1);
        assert.deepEqual(rows, [current]);
        await assert.rejects(readReportFacts("users", async () => Buffer.from("{}")), /Incomplete/);
      } finally {
        await query("DELETE FROM orm_rows WHERE table_name='users'");
      }
    });

    await t.test("projection preserves duplicates and returns no unrelated profile, lesson or order fields", async () => {
      const first = { id: "same", status: "active", createdAt: "2026-12-03T12:00:00Z" };
      const later = { ...first, createdAt: "2026-12-04T01:00:00Z" };
      await writeProductFixture(JSON.stringify({
        version: 1, users: [{ ...first, email: "private" }, later], sessions: [],
        orders: [{ id: "one", userId: "private", amountMinor: 500 }],
        courses: [{ id: "one", title: "One", sections: [{ body: "x".repeat(1024 * 1024) }] }],
      }));
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('users','same',$1)", [{ ...first, role: "operator", passwordHash: "private" }]);
      try {
        assert.deepEqual(await readReportFacts("users"), [{ ...first, role: "operator" }, later]);
        assert.deepEqual(await readReportFacts("courses"), [{ id: "one", title: "One" }]);
        assert.deepEqual(await readReportFacts("orders"), [{ id: "one", amountMinor: 500 }]);
        assert.equal((await (await getStudents(request("students"))).json()).todayRegistrations, 1);
      } finally {
        await query("DELETE FROM orm_rows WHERE table_name='users'");
      }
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
      const sales = [paymentFixture("everything", 9900, order.paidAt), paymentFixture("science", 3900, order.paidAt)];
      await writeProductFixture(JSON.stringify({ version: 1, users: [], sessions: [], courses: [], orders: sales }));
      assert.equal((await getOrders(request("orders"))).status, 503, "serialized payment fields alone do not count");
      await recordReceipts(...sales);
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

    await t.test("only checked receipts count through today, including persisted overlays and legacy rows", async () => {
      process.env.APP_ENV = "DEV";
      const at = "2026-12-03T16:00:00Z";
      const good = paymentFixture("genuine", 3900, at);
      const raw = { ...good, paymentEvidence: undefined, id: "manual", livemode: true };
      const other = paymentFixture("other", 9900, at, true);
      await recordReceipts(good, other);
      const rows = [raw, { ...raw, id: "demo", paymentMode: "demo" }, { ...raw, id: "old", paidAt: undefined },
        other, { ...good, id: "copy" }, { ...good, id: "bad", currency: null }];
      await writeProductFixture(JSON.stringify({ version: 1, users: [], sessions: [], courses: [], orders: rows }));
      const base = request("orders");
      const checked = new Request(base.url + "&evidence=verified&window=through-today", { headers: base.headers });
      const get = async () => {
        const response = await getOrders(checked);
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.doesNotMatch(JSON.stringify(body), /paymentIntentId|paymentEvidence|test-learner|pi_genuine|mac"/);
        return body;
      };
      assert.equal((await get()).recordedOrders, 0);
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('orders',$1,$2)", [good.id, good]);
      try {
        const result = await get();
        assert.equal(result.recordedAmountMinor, 3900);
        assert.equal(result.undatedOrders, 1);
        assert.equal(result.daily[0].recordedOrders, 1);
        assert.deepEqual(result.evidence, { mode: "test", unverifiedOrders: 2,
          demoOrders: 1, otherModeOrders: 1, invalidOrders: 1, undatedDemoOrders: 0 });
        await query("UPDATE orm_rows SET payload=$1 WHERE table_name='orders' AND id=$2", [{ ...good, amountMinor: 9900 }, good.id]);
        assert.equal((await get()).evidence.unverifiedOrders, 3);
        assert.equal((await get()).recordedAmountMinor, 0);
        assert.equal((await getOrders(base)).status, 503);
      } finally {
        await query("DELETE FROM orm_rows WHERE table_name='orders'");
      }
    });

    await t.test("the USD orders endpoint isolates foreign-currency records", async () => {
      process.env.APP_ENV = "DEV";
      const usd = paymentFixture("usd", 1935, "2026-12-03T01:00:00Z");
      const hkd = { ...usd, id: "hkd", currency: "HKD", amountMinor: 15250 };
      const seedOrders = (orders: unknown[]) => writeProductFixture(JSON.stringify({
        version: 1, users: [], sessions: [], courses: [], orders,
      }));

      await recordReceipts(usd);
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
      assert.equal(report.courseNamesReason, "COURSE_NAMES_UNAVAILABLE");
      assert.equal(Object.hasOwn(report, "todayDate"), false);
      assert.equal(Object.hasOwn(report, "todayRegistrations"), false);
      assert.equal(report.totalViews, 1);
      assert.deepEqual(report.courses, [{ courseId: "historical-course", courseName: "historical-course", totalViews: 1, uniqueViewers: 1 }]);
    });

    await t.test("live windows count today once, keep registrations independent, and shorten the course range", async () => {
      const timestamps = ["2026-11-29T00:00:00Z", "2026-12-03T15:59:59Z", "2026-12-03T16:00:00Z",
        "2026-12-04T03:00:00Z", "2026-12-04T03:00:00.001Z"];
      const users = timestamps.map((createdAt, id) => ({ id: String(id), createdAt, status: "active" }));
      await writeProductFixture(JSON.stringify({ version: 1, users, courses: [], sessions: [] }));
      const ids: string[] = [];
      try {
        // Same visitor before and after midnight. Mix legacy and projected rows.
        for (const [i, time] of timestamps.entries()) {
          for (const type of ["course", "visit"]) {
            const id = randomUUID();
            ids.push(id);
            await query("INSERT INTO reporting_page_events(event_id,visitor_id,event_type,course_id,occurred_at,in_daily) VALUES ($1,$2,$3,$4,$5,$6)",
              [id, visitorId, type, type === "visit" ? null : "historical-course", time, i % 2 === 0]);
          }
        }
        for (const [period, expected] of [[1, 2], [7, 4], [30, 4]]) {
          const student = await (await getStudents(live("students", period))).json();
          assert.equal(student.todayRegistrations, 2);
          assert.equal(student.newRegistrations, expected);
          assert.equal(student.totalRegisteredStudents, 4);
          assert.equal(student.daily.length, period);
          assert.equal(student.daily.at(-1).registrations, 2);
          assert.equal(student.daily.at(-1).date, student.todayDate);
          assert.equal(student.uniqueVisitors, 1);
          const course = await (await getCourseViews(live("course-views", period))).json();
          assert.equal(course.window, "through-today");
          assert.equal(course.asOf, "2026-12-04T03:00:00.000Z");
          assert.equal(course.startDate, period === 1 ? "2026-12-04" : "2026-12-03");
          assert.equal(course.endDate, "2026-12-04");
          assert.equal(course.totalViews, expected);
          assert.equal(course.uniqueViewers, 1);
          assert.equal(course.courses[0].totalViews, expected);
          assert.deepEqual(course.daily.map((d: { views: number }) => d.views), period === 1 ? [2] : [2, 2]);
        }
        const legacy = await (await getCourseViews(request("course-views"))).json();
        assert.equal(legacy.totalViews, 2);
        assert.equal(legacy.endDate, "2026-12-03");
        const invalid = await getStudents(new Request(request("students").url + "&window=through-today", { headers: request("students").headers }));
        assert.equal(invalid.status, 400);
      } finally {
        await query("DELETE FROM reporting_page_events WHERE event_id=ANY($1::uuid[])", [ids]);
      }
    });

    await t.test("locked titles time out independently, fall back to IDs and recover on the next request", async () => {
      await writeProductFixture(JSON.stringify({ version: 1, users: [], sessions: [], courses: [{ id: "historical-course", title: "Readable" }] }));
      await client.query("BEGIN");
      try {
        await client.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        const response = await getCourseViews(live("course-views"));
        const report = await response.json();
        assert.equal(response.status, 200);
        assert.equal(report.courseNamesReason, "COURSE_NAMES_TIMEOUT");
        assert.equal(report.totalViews, 1);
        assert.equal(report.courses[0].courseName, "historical-course");
      } finally {
        await client.query("ROLLBACK");
      }
      const recovered = await (await getCourseViews(live("course-views"))).json();
      assert.equal(recovered.courseNamesReason, undefined);
      assert.equal(recovered.courses[0].courseName, "Readable");
    });

    await t.test("query failures and invalid registration dates cannot become empty reports or leak details", async () => {
      await writeProductFixture(JSON.stringify({ version: 1, users: [{ id: "a", createdAt: "broken" }], sessions: [], courses: [] }));
      const damaged = await (await getStudents(live("students"))).json();
      assert.equal(damaged.registrationReason, "REGISTRATION_INVALID_DATA");
      assert.equal(damaged.uniqueVisitors, 1);
      await writeProductFixture(JSON.stringify({ version: 1, users: [], courses: [], sessions: [] }));
      await query("ALTER TABLE reporting_daily_visitors RENAME TO hidden_for_test");
      try {
        const response = await getCourseViews(live("course-views"));
        assert.equal(response.status, 503);
        const failure = await response.json();
        assert.equal(failure.code, "analytics_query_failed");
        assert.doesNotMatch(JSON.stringify(failure), /reporting_daily|relation|SELECT/i);
        const mixed = await (await getStudents(live("students"))).json();
        assert.equal(mixed.coverageReason, "ANALYTICS_QUERY_FAILED");
        assert.equal(mixed.todayRegistrations, 0);
      } finally {
        await query("ALTER TABLE hidden_for_test RENAME TO reporting_daily_visitors");
      }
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
      const reportClock = Date.now();
      const wallClock = Number((await query("SELECT floor(extract(epoch from now()) * 1000) AS ms")).rows[0].ms);
      try {
        t.mock.timers.setTime(wallClock - 86400_000);
        assert.equal((await collect(earlierEvent, "previous-slug")).status, 409);
        assert.equal((await query("SELECT 1 FROM reporting_page_events WHERE event_id=$1", [earlierEvent])).rows.length, 0);
        t.mock.timers.setTime(wallClock);
        assert.equal((await collect(earlierEvent, "previous-slug")).status, 204);
        await writeMirror("new-slug");
        assert.equal((await collect(laterEvent, "new-slug")).status, 204);
      } finally {
        t.mock.timers.setTime(reportClock);
      }

      // The real database clock is independent of the route's fixed reporting clock.
      await query("UPDATE reporting_page_events SET occurred_at = '2026-12-03T02:00:00Z' WHERE event_id = ANY($1::uuid[])", [[earlierEvent, laterEvent]]);
      const response = await getCourseViews(request("course-views"));
      assert.equal(response.status, 200);
      const report = await response.json();
      assert.equal(report.totalViews, 3);
      assert.deepEqual(report.courses[0], { courseId: adminCourseId, courseName: "Renamed Course", totalViews: 2, uniqueViewers: 1 });
    });
    await t.test("the historical reporting job previews, persists atomically and is idempotent", async () => {
      await pool.query(readFileSync("db/migrations/009_product_payment_keys.sql", "utf8"));
      const source = {
        version: 1, users: [], sessions: [], courses: [], stripeEvents: [], entitlements: [],
        subscriptions: [{ id: "local", stripeSubscriptionId: "sub_local", stripeCustomerId: "cus_local", userId: "learner" }],
        orders: [{ id: "sale", userId: "learner", quoteId: "invoice_in_local", paymentMode: "stripe", status: "refunded",
          stripeSubscriptionId: "sub_local", stripeInvoiceId: "in_local", amountMinor: 3900, currency: "usd" }],
      };
      await writeProductFixture(JSON.stringify(source));
      // Run the actual CLI in a fresh process. Only the Stripe SDK reads are local stand-ins.
      const run = (apply: boolean) => {
        const output = execFileSync(process.execPath, ["--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs", "-e", `
          const stripe = require("./services/stripeClient.ts").getStripe();
          const common = { customer:"cus_local", livemode:false };
          const paid = { livemode:false, currency:"usd", amount_paid:3900, status:"paid",
            status_transitions:{ paid_at:Date.parse("2026-12-03T02:00:00Z") / 1000 } };
          stripe.subscriptions.retrieve = async () => ({ ...common, id:"sub_local",
            metadata:{userId:"learner", app:"learning_guide"} });
          stripe.invoices.retrieve = async () => ({ ...common, ...paid, id:"in_local",
            subscription:"sub_local", billing_reason:"subscription_cycle" });
          stripe.invoicePayments.list = async () => ({ has_more:false, data:[{ ...paid, invoice:"in_local",
            payment:{type:"payment_intent", payment_intent:{ ...common, id:"pi_local", status:"succeeded",
              amount_received:3900, currency:"usd" }} }] });
          process.argv = ["node", "reconcile", "sale", ...(${apply} ? ["--apply"] : [])];
          require("./scripts/reconcile-reporting-payment.ts");
        `], { encoding: "utf8", timeout: 30000, stdio: "pipe", env: {
          ...process.env, APP_ENV: "DEV", STRIPE_SECRET_KEY: "sk_test_qa_only", STRIPE_SANDBOX: "1",
        } });
        return JSON.parse(output.trim());
      };
      const read = async () => JSON.parse((await query<{ content: string }>(
        "SELECT content FROM app_files WHERE path = $1", [productPath])).rows[0].content);
      // A fresh CLI process would otherwise bootstrap every application table
      // when 034 is missing. Even a schema owner must not do that in preview.
      await pool.query("ALTER TABLE stripe_payment_receipts RENAME TO receipts_before_preview");
      assert.throws(() => run(false), (error: { status: number; stderr: string }) =>
        error.status === 1 && /034/.test(error.stderr));
      assert.equal((await pool.query("SELECT to_regclass('stripe_payment_receipts') AS name")).rows[0].name, null);
      assert.deepEqual(await read(), source);
      await pool.query("ALTER TABLE receipts_before_preview RENAME TO stripe_payment_receipts");
      assert.deepEqual(run(false), { env: "DEV", result: "verified", applied: false });
      assert.deepEqual(await read(), source);
      assert.deepEqual(run(true), { env: "DEV", result: "verified", applied: true });
      const after = await read();
      assert.equal(after.orders[0].status, "refunded");
      const persisted = await query(`SELECT live, amount_minor::int AS amount, r.xmin = f.xmin AS atomic
        FROM stripe_payment_receipts r CROSS JOIN app_files f WHERE r.order_id = 'sale' AND f.path=$1`, [productPath]);
      assert.deepEqual(persisted.rows, [{live: false, amount: 3900, atomic: true}]);
      assert.equal(after.orders[0].paidAt, "2026-12-03T02:00:00.000Z");
      assert.deepEqual(after.entitlements, []);
      assert.deepEqual(after.subscriptions, source.subscriptions);
      assert.equal((await (await getOrders(request("orders"))).json()).recordedAmountMinor, 3900);
      assert.deepEqual(run(true), { env: "DEV", result: "not_eligible", applied: false });
      assert.deepEqual(await read(), after);
    });
  } finally {
    await pool.end();
  }
});
