import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { dataMigrations } from "@/db/data-migrations";
import { readBookmarkView, readLearningView, readSubscriptionView, readProfile, readUserDisplayNames } from "@/repositories/learnerReads";
import { postgresSsl, ensureSchema, getPool, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { ensureProductData, getLearningOverview, getSubscriptionOverview, getLessonBookmarks, getUserById } from "@/services/productStore";
import { lessonBookmarkSnapshot } from "@/services/lessonBookmarkPolicy";

test("profile and bookmark entry points preserve ORM precedence and isolate other learners", async () => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "read_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await client.connect();
  await client.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local", STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "store" });
  try {
    await ensureSchema();
    const data = defaultData();
    const course = data.courses[0], courseId = course.id;
    const grant = { id: "g", userId: "a", state: "active", courseId, scope: "course", scopeId: courseId, validTo: "2099-05-15T00:00:00Z" };
    const record = { id: "r", userId: "a", courseId, totalSeconds: 25 };
    const expired = { id: "subA", userId: "a", state: "active", validTo: "2020-01-01T00:00:00Z", planId: data.plans[0].id };
    const fixture = { ...data,
      subscriptions: [expired, { ...expired, id: "subB", userId: "b" }],
      courses: [course, { ...course, id: "unrelated", slug: "bad", sections: [{ lessons: null }], adminDetailSyncedAt: "2025-01-01T00:00:00Z", catalogueLessonCount: 2 }],
      users: [{ id: "a", nickname: "old" }, { id: "b", nickname: "private", email: "irrelevant@example.test" }, { id: "blank" }],
      entitlements: [grant, { ...grant, id: "gb", userId: "b" }],
      studyRecords: [record, { ...record, id: "rb", userId: "b" }],
      conversations: [{ id: "irrelevant", content: "x".repeat(1024 * 1024) }] };
    await query("INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/product.json','db',$1)", [JSON.stringify(fixture)]);
    assert.equal(await readProfile("a"), undefined);
    assert.equal(await readUserDisplayNames(["a", "blank"]), undefined);
    assert.equal(await readBookmarkView("a", courseId), undefined);
    await query("INSERT INTO data_migrations (id) SELECT unnest($1::text[])", [dataMigrations.map(m => m.id)]);
    const overlay = async <T extends { id: string }>(table: string, row: T) =>
      query("INSERT INTO orm_rows(table_name,id,payload) VALUES ($1,$2,$3) ON CONFLICT (table_name,id) DO UPDATE SET payload=EXCLUDED.payload",
        [table, row.id, JSON.stringify(row)]);
    const changed = { id: "a", nickname: "updated", areasOfInterest: [] };
    await overlay("users", changed);
    await overlay("studyRecords", { ...record, totalSeconds: 50 });
    assert.deepEqual(await readProfile("a"), changed);
    assert.equal(await readProfile("absent"), null);
    assert.deepEqual(await readUserDisplayNames(["a", "a", "absent", "blank"]), new Map([["a", "updated"], ["blank", ""]]));
    const view = await readBookmarkView("a", courseId);
    assert.ok(view);
    assert.equal(view.entitlements.length, 1);
    assert.equal(view.studyRecords.length, 1);
    assert.equal(view.studyRecords[0].totalSeconds, 50);
    assert.equal("conversations" in view, false);
    assert.ok(JSON.stringify(view).length < 100_000);
    // A prepaid cycle must resolve identically in scoped SQL reads and
    // aggregate reads. The bookmark shortcut lacks the order, so falls back.
    const startAt = new Date(Date.now() - 60_000).toISOString();
    const endAt = new Date(Date.now() + 86400_000).toISOString();
    const prepaid = { ...expired, id: "prepaid", userId: "prepaid-user", state: "expired", source: "purchase",
      courseId, scope: "course", scopeId: courseId, stripeSubscriptionId: "sub_scheduled",
      prepaidPeriods: [{ start: startAt, end: endAt, grantId: "g_due", orderId: "o_due", invoiceId: "in_due" }] };
    const sale = { id: "o_due", userId: prepaid.userId, planId: prepaid.planId, kind: "purchase",
      status: "paid", paymentMode: "stripe", amountMinor: 4900, stripeInvoiceId: "in_due", stripeSubscriptionId: "sub_scheduled",
      servicePeriodStart: startAt, servicePeriodEnd: endAt };
    await overlay("subscriptions", prepaid);
    await overlay("orders", sale);
    assert.equal(await readBookmarkView(prepaid.userId, courseId), undefined);
    assert.equal((await readSubscriptionView(prepaid.userId)).subscriptions[0].state, "active");
    assert.equal((await readLearningView(prepaid.userId)).entitlements[0].sourceOrderId, sale.id);
    assert.equal((await ensureProductData()).entitlements.find(g => g.id === "g_due")?.sourceOrderId, sale.id);
    await overlay("orders", { ...sale, status: "refunded" });
    assert.equal((await readLearningView(prepaid.userId)).entitlements.length, 0);
    assert.equal((await readSubscriptionView(prepaid.userId)).subscriptions[0].state, "expired");
    // Hold the same lock as a real progress writer on another connection.
    // Read-only requests must finish while the writer is still in flight.
    const revision = async () => (await query("SELECT xmin::text, md5(content) AS hash FROM app_files WHERE path='learning_guide/product.json'")).rows;
    const before = await revision();
    const scopedView = await readLearningView("a");
    assert.deepEqual(scopedView.users.map(row => row.id), ["a"]);
    assert.deepEqual(scopedView.studyRecords.map(row => row.totalSeconds), [50]);
    assert.deepEqual(scopedView.courses.find(row => row.id === "unrelated")?.sections, []);
    assert.deepEqual(Object.keys(await readSubscriptionView("b")).sort(), ["orders", "plans", "subscriptions"]);
    const account = await getSubscriptionOverview("a");
    assert.deepEqual(account.subscriptions.map(s => [s.id, s.state]), [["subA", "expired"]]);
    assert.equal(account.subscriptions[0].plan?.id, expired.planId);
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(719301, 1)");
    const start = performance.now();
    const times: number[] = [];
    const reads = Promise.all(Array.from({ length: 12 }, async (_, n) => {
      const at = performance.now();
      const id = n % 2 ? "a" : "b";
      const summary = await getLearningOverview(id);
      times.push(performance.now() - at);
      assert.deepEqual(summary.subscriptions.map(s => [s.userId, s.state]), [[id, "expired"]]);
      assert.deepEqual(summary.entitlements.map(e => e.userId), [id]);
      assert.deepEqual(summary.courses.map(card => card.userId), [id]);
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([reads, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("overview blocked on a product writer")), 4000);
      })]);
    } finally {
      clearTimeout(timer);
      await client.query("ROLLBACK");
      await reads;
    }
    times.sort((a, b) => a - b);
    console.log("overview concurrent reads", times.length, "p95_ms", Math.round(times[Math.ceil(times.length * 0.95) - 1]), "reads_per_s", Math.round(times.length * 1000 / (performance.now() - start)));
    assert.deepEqual(await revision(), before);
    const aggregate = await ensureProductData();
    assert.deepEqual(await getUserById("a"), aggregate.users.find(u => u.id === "a"));
    assert.deepEqual(await getLessonBookmarks("a", courseId),
      lessonBookmarkSnapshot(aggregate.courses[0], aggregate.studyRecords[0]));
    await overlay("entitlements", { ...grant, userId: "b" });
    await assert.rejects(getLessonBookmarks("a", courseId), { status: 403 });
    await overlay("courses", { ...course, adminHidden: true });
    assert.equal(await readBookmarkView("a", courseId), undefined);
    await query("UPDATE app_files SET content=$1 WHERE path='learning_guide/product.json'", [
      JSON.stringify({ ...fixture, users: [...fixture.users, { id: 42, nickname: "numeric legacy user" }] })
    ]);
    assert.equal(await readProfile("42"), undefined);
    assert.equal(await getUserById("42"), null);
    assert.equal(await readUserDisplayNames(["a", "42"]), undefined, "numeric ID must not become a string match");
    assert.deepEqual(await readUserDisplayNames(["a"]), new Map([["a", "updated"]]));
    await query("UPDATE app_files SET content=$1 WHERE path='learning_guide/product.json'", [
      JSON.stringify({ ...fixture, users: [...fixture.users, { id: "blank", nickname: "later duplicate" }] })
    ]);
    assert.deepEqual(await readUserDisplayNames([]), new Map());
    assert.equal(await readUserDisplayNames(["a", "blank"]), undefined, "ambiguous data keeps the single-user compatibility path");
    assert.equal((await getUserById("blank"))?.nickname, undefined);
    await query("UPDATE orm_rows SET payload=to_jsonb(payload::text) WHERE table_name='users'");
    assert.equal(await readProfile("a"), undefined);
    assert.deepEqual((await readLearningView("b")).users.map(u => u.id), ["b"]);
    assert.deepEqual(await getSubscriptionOverview("a"), account);
    assert.equal((await getUserById("a"))?.nickname, "updated");
    assert.equal(await readUserDisplayNames(["a", "blank"]), undefined);
    await query("DROP TABLE data_migrations");
    await assert.rejects(readUserDisplayNames(["a"]), { code: "42P01" });
  } finally {
    await getPool().end();
    await client.query("DROP SCHEMA " + schema + " CASCADE");
    await client.end();
    process.env = original;
  }
});
