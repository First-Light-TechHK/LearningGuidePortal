import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { readLearningView, readOrderStatus, readSubscriptionView } from "@/repositories/learnerReads";
import { editProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { getLearningDashboard, getOrderForUser, getSubscriptionOverview, listOrdersForUser } from "@/services/productStore";

test("My Learning reads the current learner's history, subscription and receipts without reading the file", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "learning_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", PORTAL_COURSE_SOURCE: "store" });
  try {
    await ensureSchema();
    const createdAt = "2025-01-01T00:00:00.000Z";
    await editProductData(data => {
      const [course] = data.courses;
      const courseId = course.id;
      data.courses.push({ ...course, id: "preview", slug: "preview", adminHidden: true });
      const [plan] = data.plans;
      const planId = plan.id;
      const order = { userId: "a", planId, amountMinor: 149, currency: "usd", status: "paid",
        paymentMode: "demo", createdAt, planSnapshot: { ...plan, amountMinor: 149 } } as const;
      for (const id of ["z", "a", "other"]) {
        data.orders.push({ ...order, id, quoteId: "q" + id, userId: id === "other" ? "b" : "a" });
      }
      data.subscriptions.push({ id: "expired", userId: "a", planId, courseId, state: "active", source: "purchase",
        validFrom: "2024-01-01T00:00:00Z", validTo: createdAt, stripeEnvironment: "DEV", cancelAtPeriodEnd: false });
      for (const id of ["a", "b"]) {
        data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
          email: id + "@example.test", passwordHash: null, emailVerifiedAt: createdAt, createdAt });
        data.entitlements.push({ id: "grant" + id, userId: id, courseId, state: "active", source: "purchase",
          validTo: "2099-01-01T00:00:00.000Z" });
      }
      const event = { userId: "a", courseId, lessonId: course.sections[0].lessons[0].id,
        event: "open", seconds: 0, accessContext: "entitled", createdAt } as const;
      data.studyEvents.push({ ...event, id: "z", clientEventId: "first" },
        { ...event, id: "a", clientEventId: "second", accessContext: "preview", courseId: "preview" },
        { ...event, id: "b", clientEventId: "third", userId: "b", courseId: "preview" });
    });
    await t.test("repeated dashboard reads reuse SQL plans but recheck the owner and current grants", async () => {
      const usage = async () => (await query<{ name: string; calls: number }>(
        "SELECT name, (generic_plans+custom_plans)::int AS calls FROM pg_prepared_statements WHERE NOT from_sql"
      )).rows;
      const before = new Map((await usage()).map(row => [row.name, row.calls]));
      // Exercise both SQL shapes repeatedly on this isolated, sequential connection.
      for (let pass = 0; pass < 4; pass++) {
        for (const cards of [false, true]) {
          for (const id of ["a", "b"]) {
            const view = await readLearningView(id, cards);
            assert.deepEqual(view.users.map(u => u.id), [id]);
            assert.deepEqual(view.entitlements.map(g => g.id), ["grant" + id]);
            assert.ok(view.orders.every(o => o.userId === id));
            assert.ok(view.studyEvents.every(e => e.userId === id));
          }
        }
      }
      const reused = (await usage()).map(row => row.calls - (before.get(row.name) ?? 0));
      assert.deepEqual(reused.filter(n => n > 0), [8, 8], "one reusable statement per projection, independent of learner");
      await editProductData(data => { data.entitlements = data.entitlements.filter(g => g.userId !== "b"); });
      for (const cards of [false, true]) {
        assert.deepEqual((await readLearningView("b", cards)).entitlements, []);
        assert.deepEqual((await readLearningView("a", cards)).entitlements.map(g => g.id), ["granta"]);
      }
    });
    await t.test("event-only cards, private previews and receipt prices survive a blocked snapshot", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        const learner = await readLearningView("a");
        assert.deepEqual(learner.users.map(user => user.id), ["a"]);
        assert.deepEqual(learner.studyEvents.map(e => e.id), ["z", "a"]);
        assert.deepEqual(learner.entitlements.map(e => e.id), ["granta"]);
        const preview = learner.courses.find(c => c.id === "preview");
        assert.deepEqual(preview?.sections, []);
        assert.equal(preview?.adminHidden, true);
        assert.ok(learner.courses[0].sections.length);
        const dashboard = await getLearningDashboard("a");
        assert.deepEqual(dashboard.overview.courses.map(c => c.courseId), [learner.courses[0].id]);
        const account = await getSubscriptionOverview("a");
        assert.equal(account.subscriptions[0].state, "expired");
        assert.ok(account.subscriptions[0].plan);
        assert.equal("stripeEnvironment" in account.subscriptions[0], false);
        assert.deepEqual((await listOrdersForUser("a")).map(o => o.id), ["z", "a"]);
        assert.equal((await getOrderForUser("a", "z"))?.plan?.amountMinor, 149);
        assert.equal(await getOrderForUser("a", "other"), null);
        assert.deepEqual(await readOrderStatus("a", "z"), { id: "z", status: "paid" });
        assert.equal(await readOrderStatus("b", "z"), null);
      } finally {
        await admin.query("ROLLBACK");
      }
    });
    await t.test("compacting row-only learning records does not reshuffle cards", async () => {
      const courseIds = ["tail-z", "tail-a", "tail-c"];
      await editProductData(data => {
        for (const id of courseIds) data.courses.push({ ...data.courses[0], id, slug: id });
      });
      // Simulate a previous incremental writer without ordinals. Its heap
      // order is deliberately different from the stable tie breaker.
      for (const courseId of courseIds) {
        const record = { id: courseId, userId: "a", courseId, accessContext: "entitled", startedAt: createdAt,
          updatedAt: createdAt, currentLessonId: null, totalSeconds: 1, progress: 0, completedAt: null };
        await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('studyRecords',$1,$2)", [courseId, record]);
      }
      const cards = async () => (await getLearningDashboard("a")).overview.courses.map(c => c.courseId);
      const before = await cards();
      assert.equal(before.filter(id => courseIds.includes(id)).length, courseIds.length);
      await editProductData(data => { data.users[0].nickname = "New name"; });
      assert.deepEqual(await cards(), before);
    });
    await t.test("a restored mirror wins over the legacy file if access changes after an overview miss", async () => {
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:entitlements','entitlements','[]')");
      const pool = getPool();
      const execute = pool.query;
      let restored = false;
      await admin.query("BEGIN");
      try {
        // A fallback that went straight to the old file would block here.
        await admin.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        Object.assign(pool, { async query(...args: unknown[]) {
          const result = await Reflect.apply(execute, this, args);
          if (!restored && result.rowCount === 0) {
            pool.query = execute;
            // Commit both changes between the failed lookup and its retry.
            await query(`WITH cleared AS (
              DELETE FROM orm_rows WHERE table_name='doc:entitlements' AND id='entitlements'
            ) UPDATE orm_rows SET payload=payload || '{"state":"revoked"}'::jsonb
              WHERE table_name='entitlements' AND id='granta'`);
            restored = true;
          }
          return result;
        } });
        const view = await readLearningView("a");
        assert.ok(restored);
        assert.deepEqual(view.entitlements.map(g => [g.id, g.state]), [["granta", "revoked"]]);
        assert.deepEqual((await getLearningDashboard("a")).overview.entitlements, []);
      } finally {
        pool.query = execute;
        await admin.query("ROLLBACK");
      }
    });
    await t.test("the legacy default category applies to base courses, never to missing ORM fields", async () => {
      const ids = ["legacy-base", "legacy-overlay"];
      await editProductData(data => {
        const [source] = data.courses;
        data.courses = ids.map(id => ({ ...source, id, slug: id, category: undefined }));
        data.studyRecords = ids.map(courseId => ({ id: courseId, courseId, userId: "a", accessContext: "entitled",
          startedAt: createdAt, updatedAt: createdAt, currentLessonId: null, totalSeconds: 10, progress: 0, completedAt: null }));
        data.studyEvents = [];
        data.entitlements = [{ id: "category", userId: "a", courseId: "*", scope: "category", scopeId: "European Humanities",
          source: "purchase", state: "active", validTo: "2099-01-01T00:00:00.000Z" }];
      });
      // A partial mirror retains the base course only in the snapshot.
      await query("DELETE FROM orm_rows WHERE table_name='courses' AND id='legacy-base'");
      const cards = (await getLearningDashboard("a")).overview.courses;
      assert.deepEqual(cards.map(c => [c.courseId, Boolean(c.entitlement)]),
        [["legacy-base", true], ["legacy-overlay", false]]);
    });
    await t.test("owner changes and legacy documents are authoritative", async () => {
      await query("UPDATE orm_rows SET payload=payload || '{\"userId\":\"b\"}' WHERE table_name='orders' AND id='z'");
      assert.deepEqual((await readSubscriptionView("a")).orders.map(o => o.id), ["a"]);
      assert.equal(await getOrderForUser("a", "z"), null);
      const moved = (await readSubscriptionView("b")).orders.find(o => o.id === "z");
      assert.equal(moved?.userId, "b");
      // Keep only the replacement document. In a mixed legacy installation
      // same-table overlays may otherwise hydrate in either physical order.
      await editProductData(data => { data.orders = []; });
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:orders','orders',$1)", [JSON.stringify([moved])]);
      assert.deepEqual((await readLearningView("a")).orders, []);
      assert.deepEqual((await listOrdersForUser("b")).map(o => o.id), ["z"]);
      assert.deepEqual(await readOrderStatus("b", "z"), { id: "z", status: "paid" });
    });
  } finally {
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
