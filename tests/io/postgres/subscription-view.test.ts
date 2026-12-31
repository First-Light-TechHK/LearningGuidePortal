import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { GET as backofficeOrders } from "@/app/api/integration/orders/route";
import type { BackofficeOrdersPage } from "@/contracts/backoffice-orders";
import type { ProductOrder, ProductSubscription } from "@/contracts/product";
import { getStudent } from "@/modules/student-management/service";
import { requiredMigrations } from "@/repositories/rowCoverage";
import { listManagedOrders } from "@/services/orderPaymentService";
import { persistProductSnapshot, publishProductRows, serializeProductBase } from "@/services/ormRuntime";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { getSubscriptionOverview, listOrdersForUser } from "@/services/productStore";
import { presentSubscriptionOrders } from "@/services/subscriptionPresentationService";
import { subscriptionListRecords } from "@/services/subscriptionRecords";

const token = "subscription-view-test";
const productPath = "learning_guide/product.json";
const now = new Date("2026-01-15T00:00:00.000Z");
const started = "2025-07-01T00:00:00.000Z";
const periodEnd = "2026-01-01T00:00:00.000Z";
const future = "2026-02-01T00:00:00.000Z";

test("subscription and historical orders use the authenticated account and the recorded terms", async t => {
  const databaseUrl = process.env.DATABASE_URL;
  assert.ok(databaseUrl);
  const original = process.env;
  const schema = "subscription_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  const admin = new Client({ connectionString: databaseUrl, ssl: postgresSsl(databaseUrl) });
  await admin.connect();
  process.env = { ...original, DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "m25-fixture-unused",
    PORTAL_COURSE_SOURCE: "store", PORTAL_ORDERS_TOKEN: token };
  t.mock.timers.enable({ apis: ["Date"], now });
  const outbound = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected outbound request"); });
  const fetchOrders = (parameters: string, credential = token) => backofficeOrders(new Request(
    "https://m25.invalid/api/integration/orders?" + parameters, { headers: { Authorization: "Bearer " + credential } },
  ));
  const page = async (parameters: string) => {
    const response = await fetchOrders(parameters);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return await response.json() as BackofficeOrdersPage;
  };
  try {
    await admin.query("CREATE SCHEMA " + schema);
    await admin.query("SET search_path TO " + schema);
    await ensureSchema();
    const data = defaultData();
    data.dataMigrations = [...requiredMigrations];
    const [standard] = data.plans;
    const gracePlan = { ...standard, id: "fixture-grace", name: "Fixture grace", scope: "course" as const, scopeId: "course-grace", category: null };
    const endedPlan = { ...gracePlan, id: "fixture-ended", scopeId: "course-ended" };
    const endingPlan = { ...gracePlan, id: "fixture-ending", scopeId: "course-ending" };
    const boughtPlan = { ...gracePlan, name: "Recorded course", amountMinor: 149, termMonths: 6 as const };
    data.plans.push(gracePlan, endedPlan, endingPlan);
    data.users = ["a", "b"].map(id => ({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
      email: id + "@example.test", passwordHash: null, emailVerifiedAt: started, createdAt: started }));
    const grace: ProductSubscription = { id: "grace", userId: "a", planId: gracePlan.id, courseId: "course-grace", scope: "course",
      scopeId: "course-grace", state: "grace", source: "purchase", validFrom: started, validTo: periodEnd, graceEndsAt: future,
      cancelAtPeriodEnd: false, stripeEnvironment: "DEV", stripeGraceInvoiceId: "fixture-private", stripeSubscriptionId: "fixture-grace" };
    data.subscriptions = [
      grace,
      { ...grace, id: "ended", courseId: "course-ended", scopeId: "course-ended", planId: endedPlan.id, graceEndsAt: now.toISOString() },
      { ...grace, id: "ending", courseId: "course-ending", scopeId: "course-ending", planId: endingPlan.id, state: "cancel_at_period_end",
        validTo: future, graceEndsAt: null, cancelAtPeriodEnd: true },
      { ...grace, id: "other-subscription", userId: "b" },
    ];
    const order: ProductOrder = {
      id: "z-paid", userId: "a", quoteId: "fixture-z", planId: gracePlan.id, planSnapshot: boughtPlan,
      createdAt: started, paidAt: periodEnd, servicePeriodStart: started, servicePeriodEnd: periodEnd, status: "paid", amountMinor: 149,
      currency: "usd", paymentMode: "stripe", stripeSubscriptionId: "fixture-grace", stripeInvoiceId: "fixture-internal-invoice",
    };
    const pending: ProductOrder = { ...order, id: "pending", quoteId: "fixture-pending", status: "pending" };
    const other = { ...order, id: "other-paid", userId: "b", quoteId: "fixture-b",
      createdAt: "2025-06-30T16:00:00.000Z", paidAt: "2025-12-31T18:00:00.000Z" };
    data.orders = [order, { ...order, id: "a-refunded", quoteId: "fixture-a", status: "refunded" }, other, pending];
    await admin.query("BEGIN");
    try {
      const complete = await persistProductSnapshot(data, admin);
      assert.equal(complete, true);
      await admin.query("INSERT INTO app_files(path,storage,content) VALUES ($1,'db',$2)", [productPath, serializeProductBase(data, complete)]);
      await publishProductRows(data, admin);
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }

    const revision = async () => (await admin.query(
      "SELECT table_name, id, xmin::text, md5(payload::text) FROM orm_rows UNION ALL SELECT 'file', path, xmin::text, md5(content) FROM app_files ORDER BY 1,2",
    )).rows;
    const before = await revision();
    await t.test("Portal and Admin agree on current grace, the exact expiry boundary and ending access", async () => {
      const expected = [["ended", "expired"], ["ending", "cancel_at_period_end"], ["grace", "grace"]];
      const overview = await getSubscriptionOverview("a");
      const learner = overview.subscriptions.map(row => [row.id, row.state]).sort();
      const staff = (await getStudent("a")).subscriptions;
      assert.deepEqual(staff.map(row => [row.id, row.state]).sort(), expected);
      assert.deepEqual(staff.filter(row => row.current).map(row => row.id).sort(), ["ending", "grace"]);
      assert.deepEqual(learner, expected);
      assert.ok(overview.subscriptions.every(row => !("stripeEnvironment" in row) && !("stripeGraceInvoiceId" in row)));
      const orders = await presentSubscriptionOrders(overview.orders, true);
      const history = subscriptionListRecords(overview.subscriptions, orders, now).find(row => row.id === "grace");
      assert.ok(history);
      assert.equal(history.past, false);
      assert.deepEqual(history.orders.map(row => row.id), ["z-paid", "a-refunded"]);
    });

    await t.test("certified learner rows and managed history load while the aggregate file is locked", async () => {
      await admin.query("BEGIN");
      try {
        await admin.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
        const [overview, history] = await Promise.allSettled([getSubscriptionOverview("a"), listManagedOrders("a")]);
        assert.equal(overview.status, "fulfilled", overview.status === "rejected" ? String(overview.reason) : "");
        assert.equal(history.status, "fulfilled", history.status === "rejected" ? String(history.reason) : "");
        assert.deepEqual(overview.value.orders.map(row => row.id), ["z-paid", "a-refunded", "pending"]);
        assert.deepEqual(history.value.map(row => [row.id, row.name, row.termMonths, row.amountMinor]),
          ["z-paid", "a-refunded", "pending"].map(id => [id, "Recorded course", 6, 149]));
        assert.deepEqual((await getSubscriptionOverview("b")).subscriptions.map(row => row.id), ["other-subscription"]);
        assert.deepEqual(await getSubscriptionOverview("absent"), { subscriptions: [], orders: [] });
        assert.deepEqual(await listManagedOrders("absent"), []);
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    await t.test("Admin order pages retain filters, total, stable boundaries and the recorded money fields", async () => {
      const first = await page("page=1&pageSize=1&search=a%40example.test");
      const last = await page("page=9&pageSize=1&search=a%40example.test");
      assert.deepEqual([first.page, first.pageSize, first.total, last.page, last.total], [1, 1, 2, 2, 2]);
      assert.deepEqual([...first.items, ...last.items].map(row => [row.id, row.status]), [["z-paid", "paid"], ["a-refunded", "refunded"]]);
      assert.deepEqual(first.items[0], {
        id: "z-paid", studentEmail: "a@example.test", product: "Recorded course", purchaseScope: null, productScope: null,
        amountMinor: 149, currency: "usd", status: "paid", paymentDate: periodEnd, paymentAttemptAt: periodEnd,
        validFrom: started, validTo: periodEnd,
      });
      const filtered = await page("status=refunded&from=2026-01-01&to=2026-01-01&dateBasis=attempt");
      assert.deepEqual(filtered.items.map(row => row.id), ["a-refunded"]);
      assert.equal((await page("from=2026-01-02")).total, 0);
      assert.equal((await fetchOrders("page=0")).status, 400);
      assert.equal((await fetchOrders("", "invalid")).status, 401);
      assert.deepEqual(await revision(), before);
    });

    await t.test("persisted UTC order timestamps are filtered by Hong Kong day without rewriting rows", async () => {
      const query = "search=b%40example.test";
      for (const filter of ["version=2&from=2025-07-01&to=2025-07-01", "from=2026-01-01&to=2026-01-01",
        "version=2&dateBasis=paid&from=2026-01-01", "version=1&dateBasis=attempt&from=2026-01-01"]) {
        const result = await page(query + "&" + filter);
        assert.deepEqual(result.items.map(row => [row.id, row.paymentDate]), [[other.id, other.paidAt]]);
      }
      assert.equal((await page(query + "&version=2&dateBasis=created&to=2025-06-30")).total, 0);
      assert.equal((await page(query + "&to=2025-12-31")).total, 0);
      assert.deepEqual(await revision(), before);
    });

    await t.test("an authoritative owner change and a legacy order document never expose the previous owner's order", async () => {
      await query("UPDATE orm_rows SET payload=payload || '{\"userId\":\"b\"}' WHERE table_name='orders' AND id=$1", [order.id]);
      assert.deepEqual((await getSubscriptionOverview("a")).orders.map(row => row.id), ["a-refunded", "pending"]);
      assert.ok((await listOrdersForUser("b")).some(row => row.id === order.id && row.userId === "b"));
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:orders','orders','[]')");
      assert.deepEqual((await getSubscriptionOverview("a")).orders, []);
      assert.deepEqual(await listOrdersForUser("b"), []);
    });
    assert.equal(outbound.mock.callCount(), 0);
  } finally {
    await getPool().end();
    await admin.end();
    process.env = original;
  }
});
