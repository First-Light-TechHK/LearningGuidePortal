import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client, type PoolClient } from "pg";
import { GET as getCourseViews } from "@/app/api/integration/reporting/course-views/route";
import { GET as getOrders } from "@/app/api/integration/reporting/orders/route";
import { GET as getStudents } from "@/app/api/integration/reporting/students/route";
import { POST as collectEvent } from "@/app/api/reporting/events/route";
import { editProductData } from "@/repositories/productRepository";
import { writeProfileRow } from "@/repositories/profileRows";
import { reportRead } from "@/repositories/reportingRead";
import { readReportFacts } from "@/repositories/reportingRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { registerUserAttempt } from "@/services/productStore";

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
    const todayOrders = () => {
      const base = request("orders");
      return new Request(base.url + "&window=through-today&currency=USD", { headers: base.headers });
    };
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
      const order = { paymentMode: "stripe", status: "paid", kind: "purchase", currency: "usd", paidAt: previous.createdAt };
      const snapshot = {
        version: 1, sessions: [],
        users: [{ id: "legacy", ...previous }, { id: "move", ...previous }, { id: "merge", ...previous },
          { id: "old", ...previous, createdAt: "2026-11-03T16:00:00Z" }, { id: "staff", ...today, role: "operator" }],
        courses: [{ id: "old-slug", title: "Old", adminCourseId: "historical-course" }],
        orders: [{ id: "one", ...order, amountMinor: 100 }, { id: "two", ...order, amountMinor: 200 }],
      };
      await writeProductFixture(JSON.stringify(snapshot));
      const add = (table: string, payload: { id: string } & Record<string, unknown>) =>
        query("INSERT INTO orm_rows(table_name, id, payload) VALUES ($1,$2,$3)", [table, payload.id, payload]);
      try {
        await add("users", { id: "move", ...today });
        await add("users", { id: "merge", ...today, mergedIntoUserId: "move" });
        await add("users", { id: "added", ...today });
        await add("courses", { ...snapshot.courses[0], title: "Renamed" });
        await add("orders", { id: "one", ...order, amountMinor: 300 });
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
      const order = { id: "sale", status: "paid", kind: "purchase", paymentMode: "stripe", paidAt: createdAt, amountMinor: 100, currency: "USD" };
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
        const controller = new AbortController();
        let decoded = false;
        const cancelled = Buffer.from("{}");
        cancelled.toString = () => { decoded = true; return "{}"; };
        await assert.rejects(readReportFacts("users", async () => {
          controller.abort();
          return cancelled;
        }, controller.signal), /abort/i);
        assert.equal(decoded, false, "must not parse an obsolete legacy object");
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

    await t.test("an abandoned orders request does not borrow a database connection", async () => {
      process.env.APP_ENV = "DEV";
      const controller = new AbortController();
      controller.abort();
      let acquired = 0;
      const onAcquire = () => { acquired++; };
      pool.on("acquire", onAcquire);
      try {
        const response = await getOrders(new Request(request("orders"), { signal: controller.signal }));
        assert.equal(response.status, 503);
        assert.equal((await response.json()).code, "orders_unavailable");
        assert.equal(acquired, 0);
      } finally {
        pool.off("acquire", onAcquire);
      }
      assert.equal((await getOrders(request("orders"))).status, 200);
    });

    const orderReportAcrossMidnight = async (input: Request, startedAt: string) => {
      await client.query("BEGIN");
      try {
        await client.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        t.mock.timers.setTime(Date.parse(startedAt));
        const acquired = new Promise<void>(resolve => pool.once("acquire", () => resolve()));
        const pending = getOrders(input);
        assert.equal(await Promise.race([acquired, pending]), undefined, "orders returned before reading the database");
        t.mock.timers.setTime(Date.parse("2026-12-04T16:00:00Z"));
        await client.query("ROLLBACK");
        const response = await pending;
        assert.equal(response.status, 200);
        return response.json();
      } finally {
        await client.query("ROLLBACK");
        t.mock.timers.setTime(Date.parse("2026-12-04T03:00:00Z"));
      }
    };

    await t.test("an orders response keeps the completed window from when the request began", async () => {
      process.env.APP_ENV = "DEV";
      const data = await orderReportAcrossMidnight(request("orders"), "2026-12-04T15:59:59.999Z");
      assert.equal(data.endDate, "2026-12-03");
      assert.equal(data.recordedAmountMinor, 13800);
      assert.equal(Object.hasOwn(data, "window"), false);
      assert.equal(Object.hasOwn(data, "asOf"), false);
    });

    await t.test("today's order request crossing Hong Kong midnight keeps its initial date and cutoff", async () => {
      process.env.APP_ENV = "DEV";
      const order = { paymentMode: "stripe", status: "paid", kind: "purchase", currency: "usd", amountMinor: 100 };
      const asOf = "2026-12-04T15:59:59.998Z";
      await writeProductFixture(JSON.stringify({
        version: 1, users: [], sessions: [], courses: [], orders: [
          { ...order, id: "at-cutoff", paidAt: asOf },
          { ...order, id: "after-cutoff", paidAt: "2026-12-04T15:59:59.999Z", amountMinor: 200 },
          { ...order, id: "tomorrow", paidAt: "2026-12-05T00:00:00+08:00", amountMinor: 400 },
        ],
      }));
      const data = await orderReportAcrossMidnight(todayOrders(), asOf);
      assert.equal(data.window, "through-today");
      assert.equal(data.asOf, asOf);
      assert.equal(data.period, 1);
      assert.equal(data.timeZone, "Asia/Hong_Kong");
      assert.equal(data.startDate, "2026-12-04");
      assert.equal(data.endDate, data.startDate);
      assert.equal(data.recordedOrders, 1);
      assert.equal(data.recordedAmountMinor, 100);
      assert.deepEqual(data.daily, [{ date: data.startDate, recordedOrders: 1, paidOrders: null, netCollectedMinor: null }]);
      t.mock.timers.setTime(Date.parse("2026-12-04T16:00:00Z"));
      try {
        const next = await (await getOrders(todayOrders())).json();
        assert.equal(next.startDate, "2026-12-05");
        assert.equal(next.recordedAmountMinor, 400);
      } finally {
        t.mock.timers.setTime(Date.parse("2026-12-04T03:00:00Z"));
      }
    });

    await t.test("covered order facts survive a locked product file and retain recorded and undated totals", async () => {
      process.env.APP_ENV = "DEV";
      await query(await readFile("db/migrations/009_product_payment_keys.sql", "utf8"));
      const createdAt = "2026-12-03T01:00:00Z";
      const fixture = {
        userId: "fixture-report-user", planId: "fixture-report-plan", createdAt,
        paymentMode: "stripe", kind: "purchase", currency: "usd",
      } as const;
      await writeProductFixture(JSON.stringify(defaultData()));
      await editProductData(data => {
        data.orders = [
          { ...fixture, id: "dated-order", quoteId: "dated-quote", amountMinor: 1750, status: "refunded", paidAt: createdAt },
          { ...fixture, id: "undated-order", quoteId: "undated-quote", amountMinor: 2300, status: "paid" },
          { ...fixture, id: "pending-order", quoteId: "pending-quote", amountMinor: 99000, status: "pending" },
          { ...fixture, id: "start-offset", quoteId: "start-offset", amountMinor: 250, status: "paid", paidAt: "2026-12-03T00:00:00+08:00" },
          { ...fixture, id: "old", quoteId: "old", amountMinor: 3200, status: "paid", paidAt: "2026-12-02T15:59:59.999Z" },
          { ...fixture, id: "cutoff", quoteId: "cutoff", amountMinor: 4200, status: "paid", paidAt: "2026-12-03T16:00:00Z" },
          { ...fixture, id: "future-offset", quoteId: "future-offset", amountMinor: 5200, status: "paid", paidAt: "2026-12-04T00:00:00.001+08:00" },
          { ...fixture, id: "at-asof", quoteId: "at-asof", amountMinor: 600, status: "refunded", paidAt: "2026-12-04T11:00:00+08:00" },
          { ...fixture, id: "after-asof", quoteId: "after-asof", amountMinor: 700, status: "paid", paidAt: "2026-12-04T03:00:00.001Z" },
          { ...fixture, id: "invalid-date", quoteId: "invalid-date", amountMinor: 6200, status: "paid", paidAt: "2026-13-03T01:00:00Z" },
          { ...fixture, id: "foreign", quoteId: "foreign", amountMinor: 7200, status: "paid", paidAt: createdAt },
          { ...fixture, id: "zero", quoteId: "zero", amountMinor: 0, status: "paid", paidAt: createdAt },
          { ...fixture, id: "demo", quoteId: "demo", amountMinor: 8200, status: "paid", paidAt: createdAt, paymentMode: "demo" },
          { ...fixture, id: "trial", quoteId: "trial", amountMinor: 9200, status: "paid", paidAt: createdAt, kind: "trial_activation" },
        ];
      });
      // The stored ledger can contain older currencies outside the current product type.
      await query("UPDATE orm_rows SET payload=jsonb_set(payload, '{currency}', to_jsonb($1::text)) WHERE table_name='orders' AND id='foreign'", ["HKD"]);
      assert.equal((await client.query("SELECT ordered_rows FROM " + schema + ".product_row_state")).rows[0]?.ordered_rows, true);
      const versions = async () => (await query(`SELECT path AS key, xmin::text FROM app_files
        UNION ALL SELECT table_name || ':' || id, xmin::text FROM orm_rows ORDER BY 1`)).rows;
      const before = await versions();
      const reportWithFileLocked = async (input = request("orders")) => {
        await client.query("BEGIN");
        try {
          await client.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
          const response = await getOrders(input);
          assert.equal(response.status, 200);
          return await response.json();
        } finally {
          await client.query("ROLLBACK");
        }
      };
      const reads: unknown[] = [];
      const originalQueries = new Map<PoolClient, PoolClient["query"]>();
      const capture = (borrowed: PoolClient) => {
        if (originalQueries.has(borrowed)) return;
        const original = borrowed.query;
        originalQueries.set(borrowed, original);
        borrowed.query = function (this: PoolClient, ...args: unknown[]) {
          const result = Reflect.apply(original, this, args);
          if (typeof args[0] !== "string" || !args[0].trimStart().startsWith("SELECT")) return result;
          return Promise.resolve(result).then(reply => {
            reads.push(...reply.rows);
            return reply;
          });
        } as PoolClient["query"];
      };
      try {
        pool.on("acquire", capture);
        let data;
        let today;
        try {
          data = await reportWithFileLocked();
          const ids = reads.map(row => (row as { fact?: { id: string } }).fact?.id);
          console.log("certified order rows returned to the application", ids);
          assert.deepEqual(ids, ["dated-order", "undated-order", "start-offset", "invalid-date"]);
          reads.length = 0;
          today = await reportWithFileLocked(todayOrders());
        } finally {
          pool.off("acquire", capture);
          for (const [borrowed, original] of originalQueries) borrowed.query = original;
        }
        assert.equal(data.recordedOrders, 2);
        assert.equal(data.recordedAmountMinor, 2000);
        assert.equal(data.undatedOrders, 2);
        assert.equal(data.netCollectedMinor, null);
        assert.deepEqual(await versions(), before);
        assert.equal(today.asOf, "2026-12-04T03:00:00.000Z");
        assert.equal(today.recordedOrders, 3);
        assert.equal(today.recordedAmountMinor, 10000);
        assert.equal(today.undatedOrders, 2);
        assert.equal(today.netCollectedMinor, null);
        const ids = reads.map(row => (row as { fact?: { id: string } }).fact?.id);
        assert.deepEqual(ids, ["undated-order", "cutoff", "future-offset", "at-asof", "invalid-date"]);

        const invalid = async ({ currency, amountMinor = 100 }: { currency?: string; amountMinor?: number }) => {
          await editProductData(data => {
            data.orders = [{ ...fixture, id: "bad-history", quoteId: "bad-history", amountMinor,
              status: "paid", paidAt: "2025-12-03T01:00:00Z" }];
          });
          if (currency) {
            await query("UPDATE orm_rows SET payload=jsonb_set(payload, '{currency}', to_jsonb($1::text)) WHERE table_name='orders' AND id='bad-history'", [currency]);
          }
          await client.query("BEGIN");
          try {
            await client.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
            const result = await getOrders(request("orders"));
            assert.equal(result.status, 503);
            assert.equal((await result.json()).code, "orders_unavailable");
          } finally {
            await client.query("ROLLBACK");
          }
        };
        await invalid({ currency: "BAD" });
        await invalid({ amountMinor: -100 });
      } finally {
        await editProductData(data => { data.orders = []; });
      }
      const empty = await reportWithFileLocked();
      assert.equal(empty.recordedOrders, 0);
      assert.equal(empty.recordedAmountMinor, 0);
      assert.equal(empty.undatedOrders, 0);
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
        [usd, { ...usd, paidAt: "2025-12-03T01:00:00Z" }, hkd],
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

    await t.test("a connection error while checked out rejects the read, discards once and allows the next query", async () => {
      const failure = new Error("simulated connection loss");
      const acquired = new Promise<Client>(resolve => pool.once("acquire", resolve));
      const read = reportRead(query => query("SELECT pg_sleep(0.25)", []));
      const transaction = await acquired;
      await new Promise<void>(resolve => setImmediate(resolve));
      // pg emits this in addition to rejecting an active statement on transport failure.
      const outcome = read.then(() => null, error => error);
      assert.doesNotThrow(() => transaction.emit("error", failure));
      assert.equal(await outcome, failure);
      assert.equal((await getCourseViews(live("course-views"))).status, 200);
    });

    await t.test("locked analytics return a bounded failure and keep the independent registration report usable", async () => {
      await writeProductFixture(JSON.stringify({ version: 1, users: [
        { id: "registered", status: "active", createdAt: "2026-12-04T01:00:00Z" },
      ], sessions: [], courses: [] }));
      await client.query("BEGIN");
      try {
        await client.query(`LOCK TABLE ${schema}.reporting_page_events IN ACCESS EXCLUSIVE MODE`);
        const started = performance.now();
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          const [courses, students] = await Promise.race([
            Promise.all([getCourseViews(live("course-views")), getStudents(live("students"))]),
            new Promise<never>((_, reject) => {
              timeout = setTimeout(() => reject(new Error("Admin 8s deadline expired")), 8_000);
            }),
          ]);
          assert.ok(performance.now() - started < 8_000);
          assert.equal(courses.status, 503);
          assert.equal((await courses.json()).code, "analytics_query_timeout");
          assert.equal(students.status, 200);
          const partial = await students.json();
          assert.equal(partial.coverageReason, "ANALYTICS_QUERY_TIMEOUT");
          assert.equal(partial.uniqueVisitors, null);
          assert.equal(partial.totalRegisteredStudents, 1);
          assert.equal(partial.todayRegistrations, 1);
          assert.equal(partial.daily.at(-1).registrations, 1);
        } finally {
          clearTimeout(timeout);
        }
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal((await getCourseViews(live("course-views"))).status, 200);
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

    await t.test("student reporting reads committed relation changes before and after the legacy checkpoint", async () => {
      const earlier = { id: "reporting-account", role: "student", status: "active", createdAt: "2026-12-03T01:00:00Z" } as const;
      await writeProductFixture(JSON.stringify(defaultData()));
      await editProductData(data => {
        data.users = [{ ...earlier, email: "earlier@example.test", emailVerifiedAt: earlier.createdAt,
          nickname: "Legacy private profile", locale: "en-GB", passwordHash: "legacy-private" }];
      });
      const snapshot = async () => (await query<{ content: string }>("SELECT content FROM app_files WHERE path=$1", [productPath])).rows[0].content;
      const before = await snapshot();
      const report = async () => {
        const response = await getStudents(live("students"));
        assert.equal(response.status, 200);
        const data = await response.json();
        assert.equal(data.registrationReason, undefined);
        return data;
      };
      assert.deepEqual(await readReportFacts("users"), [earlier]);
      assert.equal((await report()).totalRegisteredStudents, 1);

      const { user, created } = await registerUserAttempt({ email: "relation@example.test", password: randomUUID(), nickname: "Private learner" });
      assert.equal(created, true);
      const fresh = { id: user.id, role: "student", status: "pending", createdAt: "2026-12-04T03:00:00.000Z" };
      assert.deepEqual(await readReportFacts("users"), [earlier, fresh]);
      const withRegistration = await report();
      assert.equal(withRegistration.totalRegisteredStudents, 2);
      assert.equal(withRegistration.todayRegistrations, 1);
      assert.equal((await query("SELECT 1 FROM orm_rows WHERE table_name='users' AND id=$1", [user.id])).rowCount, 0);

      const merged = { ...earlier, mergedIntoUserId: user.id };
      const update = await writeProfileRow(earlier.id, current => current && { ...current, mergedIntoUserId: user.id });
      assert.equal(update?.mergedIntoUserId, user.id);
      assert.equal(await snapshot(), before);
      assert.deepEqual((await query("SELECT id FROM auth_changes WHERE table_name='users' ORDER BY id")).rows,
        [{ id: earlier.id }, { id: user.id }]);
      const readMerged = async () => {
        assert.deepEqual(await readReportFacts("users"), [merged, fresh]);
        const current = await report();
        assert.equal(current.totalRegisteredStudents, 1);
        assert.equal(current.todayRegistrations, 1);
      };
      await readMerged();
      assert.equal((await client.query("SELECT auth_ready FROM " + schema + ".product_row_state")).rows[0]?.auth_ready, true);
      await client.query("BEGIN");
      try {
        await client.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        await readMerged();
        const denied = await getStudents(new Request(live("students").url));
        assert.equal(denied.status, 401);
        assert.equal(denied.headers.get("Cache-Control"), "private, no-store");
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal(await snapshot(), before);
      await query("DELETE FROM product_row_state");
      await readMerged();
      await editProductData(() => undefined);
      assert.equal((await query("SELECT 1 FROM auth_changes WHERE table_name='users'")).rowCount, 0);
      await readMerged();
    });

    await t.test("covered catalogue supplies the ranked course title while the product file is locked", async () => {
      const historicalKey = "historical-course";
      const time = "2026-12-03T00:00:00Z";
      const course = {
        id: "current-portal-slug", slug: "current-portal-slug", adminCourseId: historicalKey,
        origin: "admin", title: "Certified title", status: "published",
        description: "Fixture", sections: [], createdAt: time, updatedAt: time,
      } as const;
      await writeProductFixture(JSON.stringify(defaultData()));
      await editProductData(data => {
        data.courses = [
          { ...course, sections: [] },
          { ...course, id: historicalKey, adminCourseId: "another-course", title: "Unrelated title", sections: [] },
        ];
      });
      assert.equal((await client.query("SELECT ordered_rows FROM " + schema + ".product_row_state")).rows[0]?.ordered_rows, true);
      const versions = async () => (await query(`SELECT path AS key, xmin::text FROM app_files
        UNION ALL SELECT id, xmin::text FROM orm_rows WHERE table_name='courses' ORDER BY 1`)).rows;
      const before = await versions();
      await client.query("BEGIN");
      try {
        await client.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const response = await getCourseViews(request("course-views"));
        assert.equal(response.status, 200);
        const report = await response.json();
        assert.equal(report.courseNamesReason, undefined);
        assert.equal(report.totalViews, 1);
        assert.deepEqual(report.courses, [{ courseId: historicalKey, courseName: "Certified title", totalViews: 1, uniqueViewers: 1 }]);
      } finally {
        await client.query("ROLLBACK");
      }
      assert.deepEqual(await versions(), before);

      await editProductData(data => {
        data.courses[1].adminCourseId = historicalKey;
      });
      const ambiguous = await getCourseViews(request("course-views"));
      assert.equal(ambiguous.status, 200);
      const report = await ambiguous.json();
      assert.equal(report.courseNamesReason, undefined);
      assert.deepEqual(report.courses, [{ courseId: historicalKey, courseName: "Unrelated title", totalViews: 1, uniqueViewers: 1 }]);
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
  } finally {
    await pool.end();
  }
});
