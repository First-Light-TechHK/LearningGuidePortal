// PostgreSQL Payment persistence proofs (production-persistence slice 2).
// Orders, quotes, subscriptions, entitlements and stripeEvents live in ONE
// aggregate (app_files row learning_guide/product.json) written by
// productTransactionRepository; duplicate identity is arbitrated by
// product_payment_keys UNIQUE (db/migrations/009, applied here — ensureSchema
// does not create it) and by the productTransaction advisory lock. Every race
// runs across two worker processes with per-worker cwds, so the LOCAL
// product.json.lock cannot mask the database; the parent process seeds state
// (its own cwd is a sandbox tmpdir for the same reason) and verifies the
// committed rows.
import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "pg";
import { purchasePreview } from "../../helpers/purchasePreview";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSchema, getPool } from "../../../services/persistence/db";
import { withPlanAiPoints } from "../../../services/planAiPoints";
import type { VerifiedStripeEvent } from "../../../contracts/payment";
import { closePool, countScalar, requireDatabaseUrl, resetProductFixture, rows, runWorkers, workerResult } from "./harness";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PRODUCT_ROOT = path.resolve(HERE, "../../..");
const MIGRATION_009 = path.join(PRODUCT_ROOT, "db", "migrations", "009_product_payment_keys.sql");
const PAYMENT_WORKER_FILE = path.join(HERE, "paymentWorkers.ts");
const PLAN_ID = "epicureanism-pc-6";

// This process drives the same PostgreSQL-backed product store as the
// workers: pin the settings the store reads at first use. DATA_S3_BUCKET is a
// dummy — the aggregate path never touches S3 — and PAYMENT_MODE=demo keeps
// createQuote off any Stripe price lookup.
process.env.STORAGE_BACKEND = "postgresql";
process.env.DATA_S3_BUCKET = "lg-io-bucket";
process.env.PAYMENT_MODE = "demo";
process.env.APP_ENV = "DEV";

async function loadProductStore() {
  // Imported after process.env was pinned; the store reads it at first use.
  return import("../../../services/productStore");
}
type ProductStore = Awaited<ReturnType<typeof loadProductStore>>;

type Aggregate = {
  orders: Array<{ id: string; userId: string; planId: string; quoteId: string; kind?: string; paymentMode: string; status: string }>;
  subscriptions: Array<{ id: string; userId: string; planId: string; source: string; state: string; validTo: string; stripeSubscriptionId?: string | null }>;
  entitlements: Array<{ id: string; userId: string; state: string; source: string; validTo: string }>;
  stripeEvents: Array<{ id: string }>;
};

let sequence = 0;
function uniqueId(prefix: string) {
  sequence += 1;
  return `${prefix}-${Date.now()}-${sequence}`;
}

/** Materialise the aggregate exactly like a first boot, then register a fresh user. */
async function seedUser(store: ProductStore) {
  await store.readProductAggregate();
  const attempt = await store.registerUserAttempt({ email: `${uniqueId("io")}@example.test`, password: "Passw0rd!123", nickname: "IO Proof" });
  return attempt.user;
}

async function aggregate(): Promise<Aggregate> {
  const stored = await rows<{ content: string | null }>("SELECT content FROM app_files WHERE path = $1", ["learning_guide/product.json"]);
  assert.equal(stored.length, 1, "the product aggregate row must exist in app_files");
  const content = stored[0].content;
  assert.ok(content, "the product aggregate row must carry content");
  return JSON.parse(content) as Aggregate;
}

/** Common worker env: same storage backend, dummy bucket, local container TLS off. */
function paymentEnv(extra: Record<string, string>) {
  return {
    DATABASE_SSL: "0",
    DATA_S3_BUCKET: "lg-io-bucket",
    STORAGE_BACKEND: "postgresql",
    PAYMENT_MODE: "demo",
    APP_ENV: "DEV",
    ...extra
  };
}

/** The checkout-shaped event both racing deliveries send; the parent replays the identical object. */
function webhookEvent(input: { eventId: string; orderId: string; sessionId: string; subscriptionRef: string; periodStart: string; periodEnd: string }): VerifiedStripeEvent {
  return {
    id: input.eventId,
    type: "checkout.session.completed",
    action: "checkout",
    orderId: input.orderId,
    sessionId: input.sessionId,
    subscriptionId: input.subscriptionRef,
    customerId: `cus_${input.eventId}`,
    paymentIntentId: `pi_${input.eventId}`,
    trial: false,
    subscriptionStatus: "active",
    cancelAtPeriodEnd: false,
    periodStart: input.periodStart,
    periodEnd: input.periodEnd
  };
}

type WebhookResult = { role: string; duplicate: boolean; subscriptionId: string | null; entitlementId: string | null; validTo: string | null };

let sandboxDir = "";
let originalCwd = "";

before(async () => {
  requireDatabaseUrl();
  await ensureSchema();
  // product_payment_keys is NOT part of ensureSchema; the proof applies the
  // migration artifact itself, exactly like the deployment runbook does.
  await getPool().query(readFileSync(MIGRATION_009, "utf8"));
  // The store takes a LOCAL product.json.lock before the database transaction;
  // give this process its own sandbox cwd so that lock never contends with the
  // workers or the repository working tree.
  sandboxDir = mkdtempSync(path.join(tmpdir(), "lg-io-parent-"));
  mkdirSync(path.join(sandboxDir, "data", "knowledge_system", "learning_guide"), { recursive: true });
  originalCwd = process.cwd();
  process.chdir(sandboxDir);
});

after(async () => {
  try {
    process.chdir(originalCwd);
  } catch {
    // A vanished original directory must not mask a failing proof.
  }
  if (sandboxDir) rmSync(sandboxDir, { recursive: true, force: true });
  await closePool();
});

beforeEach(resetProductFixture);

async function attachmentFixture() {
  const store = await loadProductStore();
  const { checkoutCreation } = await import("../../../services/checkoutRecovery");
  const { user, quote } = await stripeQuoteFixture();
  const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
    undefined, (current, _plan, q) => ({
      creation: checkoutCreation(current, q, { client_reference_id: current.id }, "checkout-" + current.id), prepared: true,
    }));
  const sessionId = uniqueId("cs_attach");
  const created = Math.floor(Date.now() / 1000);
  const timing = { created, expires_at: created + 3600 };
  const attach = () => store.attachStripeCheckoutSession(user.id, order.id, sessionId, timing, order, order.kind, "local");
  return { store, user, quote, order, sessionId, timing, attach };
}

test("Attach checkpoint: the default writer keeps the order batch and both consistency guards", async () => {
  const { store, user, order, sessionId, timing } = await attachmentFixture();
  const { channel } = await import("node:diagnostics_channel");
  const bus = channel("learningguide.payment.write");
  const modes: string[] = [];
  const record = (value: unknown) => modes.push((value as { delta: { attachment: { mode: string } } }).delta.attachment.mode);
  const bind = () => store.attachStripeCheckoutSession(user.id, order.id, sessionId, timing, order);
  bus.subscribe(record);
  const bound = await bind().finally(() => bus.unsubscribe(record));
  assert.deepEqual(modes, ["full"]);
  assert.deepEqual((await aggregate()).orders[0], bound);
  await getPool().query("DELETE FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]);
  assert.equal((await store.getOrderForUser(user.id, order.id))?.stripeCheckoutSessionId, sessionId);
  await getPool().query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:orders','orders','[]')");
  await assert.rejects(bind, /payment_unavailable/);
  assert.deepEqual((await aggregate()).orders[0], bound);
});

test("Attach checkpoint: mirror, touch peers, recover after row loss and restore without another creation", async () => {
  const peer = await attachmentFixture();
  const { store, user, order, sessionId, attach } = await attachmentFixture();
  const { channel } = await import("node:diagnostics_channel");
  const { backofficeOrderDetail } = await import("../../../modules/order-management/backofficeService");
  const bus = channel("learningguide.payment.write");
  const saved: Array<{ delta: { attachment: { mode: string; touched: number } } }> = [];
  const record = (value: unknown) => saved.push(value as typeof saved[number]);
  bus.subscribe(record);
  const bound = await attach().finally(() => bus.unsubscribe(record));
  assert.equal(saved[0].delta.attachment.mode, "local");
  assert.equal(saved[0].delta.attachment.touched, 1);
  assert.equal(bound.checkoutStage, "attached");
  assert.deepEqual((await aggregate()).orders.find(o => o.id === order.id), bound);
  const entries = await rows<{ id: string; payload: unknown; touched: boolean }>(`SELECT id,payload,
    updated_at=(SELECT updated_at FROM app_files WHERE path='learning_guide/product.json') AS touched
    FROM orm_rows WHERE table_name='orders'`);
  assert.equal(entries.length, 2);
  assert.ok(entries.every(e => e.touched));
  assert.deepEqual(entries.find(e => e.id === order.id)?.payload, bound);
  assert.deepEqual(entries.find(e => e.id === peer.order.id)?.payload, JSON.parse(JSON.stringify(peer.order)));
  await getPool().query("DELETE FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]);
  assert.equal(await countScalar("SELECT count(*) FROM product_row_state WHERE ordered_rows"), 0);
  const learner = await store.getOrderForUser(user.id, order.id);
  assert.equal(learner?.plan?.id, bound.planId);
  assert.deepEqual(learner, { ...bound, plan: bound.planSnapshot ?? learner?.plan });
  assert.equal((await backofficeOrderDetail(order.id, 2)).stripeCheckoutSessionId, sessionId);
  assert.equal(await store.getOrderForUser(peer.user.id, order.id), null);
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const file = path.join(sandboxDir, "bound-snapshot.json");
  const cli = (...args: string[]) => promisify(execFile)(process.execPath,
    ["--require", "./scripts/register-tsconfig-paths.cjs", "--import", "tsx", "scripts/product-snapshot.ts", ...args],
    { cwd: PRODUCT_ROOT, env: process.env });
  const { sha256 } = JSON.parse((await cli("export", file)).stdout);
  await resetProductFixture();
  await cli("restore", file, sha256, "--empty-only");
  await cli("verify", file, sha256);
  assert.deepEqual(await store.getOrderForUser(user.id, order.id), learner);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND owner_id=$1 AND external_id=$2",
    [order.id, sessionId]), 1);
});

test("Attach checkpoint: missing target before binding uses the full writer and restores coverage", async () => {
  const { order, attach } = await attachmentFixture();
  await getPool().query("DELETE FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]);
  const bound = await attach();
  assert.equal(await countScalar("SELECT count(*) FROM product_row_state WHERE ordered_rows"), 1);
  assert.deepEqual((await rows("SELECT payload FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]))[0], { payload: bound });
  assert.deepEqual((await aggregate()).orders[0], bound);
});

test("Attach checkpoint: historical documents cannot hide an order before create, bind or replay", async () => {
  const { order, store, user, quote, attach } = await attachmentFixture();
  const before = await aggregate();
  for (const doc of [[], before.orders]) {
    await getPool().query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:orders','orders',$1) ON CONFLICT(table_name,id) DO UPDATE SET payload=EXCLUDED.payload",
      [JSON.stringify(doc)]);
    await assert.rejects(attach, /payment_unavailable/);
    await assert.rejects(store.getQuoteForUser(user.id, quote.id, undefined, false, true), /payment_unavailable/);
    await assert.rejects(store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB"), /payment_unavailable/);
    assert.deepEqual(await aggregate(), before);
    assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout'"), 0);
  }
  await getPool().query("DELETE FROM orm_rows WHERE table_name='doc:orders'");
  const bound = await attach();
  await getPool().query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:orders','orders',$1)", [JSON.stringify(before.orders)]);
  await assert.rejects(attach, /payment_unavailable/);
  assert.deepEqual((await aggregate()).orders.find(o => o.id === order.id), bound);
});

test("Attach checkpoint: a divergent Session or orphaned checkout key cannot be overwritten even without a quote key", async () => {
  const { store, order, user, quote, attach } = await attachmentFixture();
  await getPool().query("DELETE FROM product_payment_keys WHERE kind='quote' AND owner_id=$1", [order.id]);
  await getPool().query(`UPDATE orm_rows SET payload=payload || '{"stripeCheckoutSessionId":"cs_conflicting"}'::jsonb WHERE table_name='orders' AND id=$1`, [order.id]);
  await assert.rejects(attach, /payment_pending/);
  await assert.rejects(store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB"), /payment_pending/);
  await getPool().query("DELETE FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]);
  await getPool().query("INSERT INTO product_payment_keys VALUES ('checkout','cs_orphan',$1)", [order.id]);
  await assert.rejects(attach, /payment_pending/);
  await assert.rejects(store.getQuoteForUser(user.id, quote.id, undefined, false, true), /payment_pending/);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout'"), 1);
});

for (const phase of ["target", "touch", "file", "publish", "disconnect"]) test("Attach checkpoint: rollback on " + phase + " failure", async t => {
  await attachmentFixture();
  const { order, attach, sessionId } = await attachmentFixture();
  const before = await aggregate();
  const query = Client.prototype.query;
  let triggered = false;
  const hook = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const sql = String(args[0]);
    if (phase === "disconnect" && sql.includes("INSERT INTO app_files(")) {
      triggered = true;
      return this.end().then(() => { throw new Error("injected attachment failure"); });
    }
    if (sql.includes("WITH attached_order AS") && (phase === "target" || phase === "touch")) {
      triggered = true;
      if (phase === "target") return Promise.resolve({ rows: [], rowCount: 0 });
      return Promise.resolve(Reflect.apply(query, this, args)).then(result => {
        result.rows[0].touched = 0;
        return result;
      });
    }
    if (phase === "file" && sql.includes("INSERT INTO app_files(") ||
        phase === "publish" && sql.includes("INSERT INTO product_row_state(")) {
      triggered = true;
      return Promise.reject(new Error("injected attachment failure"));
    }
    return Reflect.apply(query, this, args);
  });
  try { await assert.rejects(attach, /mismatch|coverage changed|injected attachment failure/); }
  finally { hook.mock.restore(); }
  assert.ok(triggered);
  assert.deepEqual(await aggregate(), before);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND external_id=$1", [sessionId]), 0);
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name='orders' AND id=$1 AND payload->>'checkoutStage'='started'", [order.id]), 1);
  assert.equal((await attach()).stripeCheckoutSessionId, sessionId);
});

for (const scenario of ["expired", "replaced", "credentials", "canceled"]) {
  test("Attach checkpoint: a queued change uses current state and full persistence, " + scenario, async () => {
    const { order, store, attach, sessionId } = await attachmentFixture();
    const { channel } = await import("node:diagnostics_channel");
    const bus = channel("learningguide.payment.write");
    const observed: string[] = [];
    const record = (value: unknown) => {
      const event = value as { step: string; delta?: { attachment?: { mode: string } } };
      if (event.step === "attach") observed.push(event.delta?.attachment?.mode ?? "missing");
    };
    bus.subscribe(record);
    try {
      const change = scenario === "canceled"
        ? store.applyStripeOrderState({ orderId: order.id, operatorId: order.userId, stripeStatus: "canceled" })
        : store.editProductData(data => {
          const row = data.orders.find(o => o.id === order.id)!;
          if (scenario === "replaced") row.replacementOrderId = "replacement";
          if (scenario === "expired") data.quotes.find(q => q.id === row.quoteId)!.expiresAt = new Date(0).toISOString();
          if (scenario === "credentials") row.checkoutCreation!.idempotencyKey = "new-key";
        });
      const [, bound] = await Promise.all([change, attach()]);
      assert.deepEqual(observed, ["full"]);
      assert.equal(bound.stripeCheckoutSessionId, sessionId);
      if (scenario === "canceled") assert.equal(bound.status, "canceled");
      if (scenario === "replaced") assert.equal(bound.replacementOrderId, "replacement");
      if (scenario === "credentials") assert.equal(bound.checkoutCreation!.idempotencyKey, "new-key");
      assert.deepEqual((await aggregate()).orders[0], bound);
    } finally { bus.unsubscribe(record); }
  });
}

test("Attach checkpoint: concurrent recovery, sign out, peer purchase, notification and study writes survive", async () => {
  const { store, order, sessionId, timing, attach } = await attachmentFixture();
  await store.verifyEmailToken(await store.issueEmailVerificationToken(order.userId));
  const login = await store.createSession(order.userId);
  assert.ok(await store.getUserBySessionToken(login.token));
  const eventId = uniqueId("study");
  const [bound, recovered, , peer] = await Promise.all([
    attach(), store.attachStripeCheckoutSession(order.userId, order.id, sessionId, timing),
    store.deleteSession(login.token), attachmentFixture(),
    store.recordUserNotification(order.userId, "Concurrent notice", "test"),
    store.editProductData(data => {
      data.studyEvents.unshift({ id: eventId, clientEventId: eventId, userId: order.userId, courseId: "course",
        lessonId: "lesson", event: "open", seconds: 0, createdAt: new Date().toISOString() });
    }),
  ]);
  assert.deepEqual(recovered, bound);
  assert.equal(await store.getUserBySessionToken(login.token), null);
  const data = await store.readProductData();
  assert.deepEqual(data.orders.find(o => o.id === order.id), bound);
  assert.deepEqual(data.orders.find(o => o.id === peer.order.id), JSON.parse(JSON.stringify(peer.order)));
  assert.equal(data.notifications.filter(n => n.title === "Concurrent notice").length, 1);
  assert.equal(data.studyEvents.filter(e => e.id === eventId).length, 1);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND owner_id=$1", [order.id]), 1);
});

test("Attach checkpoint: active check and recovery can overlap the original binding", async t => {
  const { order, user, quote, sessionId, timing, store, attach } = await attachmentFixture();
  const { getStripe } = await import("../../../services/stripeClient");
  const { manageOrderPayment } = await import("../../../services/orderPaymentService");
  const { recoverCheckout } = await import("../../../services/checkoutRecovery");
  const original = { ...process.env };
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_WEBHOOK_SECRET: "whsec_fake_payment_test_only", NEXT_PUBLIC_APP_URL: "https://payment.example.test",
      STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS: "price_mock" });
    t.mock.method(getStripe().invoices, "createPreview", async () => purchasePreview("price_mock", 23456));
    t.mock.method(getStripe().prices, "retrieve", async () => ({ id: "price_mock", active: true, type: "recurring",
      currency: "usd", unit_amount: 23456, billing_scheme: "per_unit", livemode: false,
      recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } }));
    const session = { ...timing, id: sessionId, mode: "subscription", status: "open", payment_status: "unpaid",
      url: "https://checkout.stripe.com/c/pay/" + sessionId, amount_total: order.amountMinor, currency: "usd",
      client_reference_id: order.id, metadata: { app: "learning_guide", environment: "DEV", checkoutCurrency: "usd",
        userId: user.id, kind: "purchase", orderId: order.id, quoteId: quote.id, planId: order.planId },
      line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_mock" } }] } };
    const sessions = getStripe().checkout.sessions;
    const create = t.mock.method(sessions, "create", async () => { throw new Error("duplicate creation"); });
    const scan = t.mock.method(sessions, "list", async () => ({ data: [session], has_more: false }));
    t.mock.method(sessions, "retrieve", async (id: string) => { assert.equal(id, sessionId); return session; });
    const [, checked, , concurrent] = await Promise.all([recoverCheckout(order), manageOrderPayment(user.id, order.id, "check"), attach(),
      store.createQuote(user.id, "chinese-humanities-pc-6")]);
    assert.ok((await store.readProductData()).quotes.some(q => q.id === concurrent.quote.id));
    assert.ok(scan.mock.callCount() > 0);
    assert.equal(create.mock.callCount(), 0);
    assert.equal(checked.order.status, "pending");
    assert.equal((await store.getOrderForUser(user.id, order.id))?.stripeCheckoutSessionId, sessionId);
    assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND owner_id=$1", [order.id]), 1);
    assert.equal((await aggregate()).entitlements.filter(e => e.userId === user.id).length, 0);
  } finally { process.env = original; }
});

for (const same of [true, false]) test("Attach checkpoint: two processes competing for one Session, same order=" + same, async () => {
  const first = await attachmentFixture();
  const second = same ? first : await attachmentFixture();
  const outcomes = await runWorkers([first, second].map(f => ({ mode: "payment-attach",
    env: paymentEnv({ LG_IO_ORDER: f.order.id, LG_IO_SESSION: first.sessionId, LG_IO_USER: f.user.id }) })),
    { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
  const results = outcomes.map(o => workerResult<{ success: boolean }>(o));
  assert.equal(results.filter(r => r.success).length, same ? 2 : 1);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND external_id=$1", [first.sessionId]), 1);
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name='orders' AND payload->>'stripeCheckoutSessionId'=$1", [first.sessionId]), 1);
});

test("Attach checkpoint: same preimage, matched batch and local writer have identical persisted effects", async t => {
  const { store, order, sessionId, timing } = await attachmentFixture();
  const { writeProductSnapshot } = await import("../../../repositories/productTransactionRepository");
  const { startPaymentWrite } = await import("../../../repositories/paymentWriteTiming");
  const { channel } = await import("node:diagnostics_channel");
  const bus = channel("learningguide.payment.write");
  const receive = () => {};
  const data = await store.readProductData();
  const current = data.orders.find(o => o.id === order.id)!;
  await store.editProductData(d => {
    for (let i = 1; i < 10; i++) d.orders.push({ ...current, id: uniqueId("peer"), quoteId: uniqueId("quote") });
  });
  const original = await store.readProductData();
  const target = original.orders.find(o => o.id === order.id)!;
  const prior = structuredClone(target);
  Object.assign(target, { stripeCheckoutSessionId: sessionId, checkoutStage: "attached",
    checkoutCreatedAt: new Date(timing.created * 1000).toISOString(), checkoutExpiresAt: new Date(timing.expires_at * 1000).toISOString() });
  target.checkoutCreation!.state = "attached";
  const db = await getPool().connect();
  const capture = async () => (await db.query(`SELECT
    (SELECT jsonb_build_array(content,byte_size,content_type,storage,updated_at=NOW()) FROM app_files WHERE path='learning_guide/product.json') AS base,
    (SELECT jsonb_agg(jsonb_build_array(table_name,id,payload,study_position,updated_at=NOW()) ORDER BY table_name,id) FROM orm_rows) AS mirror,
    (SELECT jsonb_agg(jsonb_build_array(kind,external_id,owner_id) ORDER BY kind,external_id) FROM product_payment_keys) AS keys,
    (SELECT to_jsonb(s) FROM product_row_state s WHERE singleton) AS state`)).rows[0];
  bus.subscribe(receive);
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(719301, 1)");
    const results: Record<string, number[]> = { batch: [], local: [] };
    let expected;
    for (let run = 0; run < 80; run++) {
      const local = run % 4 === 1 || run % 4 === 2;
      await db.query("SAVEPOINT comparison");
      const delta: import("../../../repositories/paymentWriteTiming").CheckoutDelta = {
        reason: "eligible", checkMs: 0, skippedRows: 0, skippedBytes: 0, submittedRows: 0, submittedBytes: 0, batches: 0,
        attachment: { mode: "full", reason: "coverage", eligibilityMs: 0, orderCheckMs: 0, orderWriteMs: 0, otherOrderTouchMs: 0, payloadBytes: 0, touched: 0 },
      };
      const copy = structuredClone(original);
      const timer = startPaymentWrite("attach");
      const start = performance.now();
      await writeProductSnapshot(db, copy, timer, delta, local ? prior : undefined);
      const elapsed = performance.now() - start;
      const label = local ? "local" : "batch";
      results[label].push(elapsed);
      assert.equal(delta.reason, "matched");
      assert.equal(delta.attachment?.mode, local ? "local" : "full");
      assert.equal(delta.attachment?.touched, local ? 9 : 0);
      const actual = await capture();
      expected ??= actual;
      assert.deepEqual(actual, expected);
      t.diagnostic("attachment-pair " + JSON.stringify({ label, elapsed, bytes: delta.submittedBytes, ...delta.attachment }));
      await db.query("ROLLBACK TO SAVEPOINT comparison");
      await db.query("RELEASE SAVEPOINT comparison");
    }
    assert.equal(results.local.length, results.batch.length);
  } finally {
    bus.unsubscribe(receive);
    await db.query("ROLLBACK");
    db.release();
  }
});

// Deliberately divergent test fixture only. No production attachment API is changed.
async function overlayFixture() {
  const store = await loadProductStore();
  const { checkoutCreation } = await import("../../../services/checkoutRecovery");
  const { user, quote } = await stripeQuoteFixture();
  const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
    undefined, (current, _plan, q) => ({
      creation: checkoutCreation(current, q, { client_reference_id: current.id }, "checkout-" + current.id), prepared: true,
    }));
  const sessionId = uniqueId("cs_overlay");
  const created = Math.floor(Date.now() / 1000);
  const binding = { stripeCheckoutSessionId: sessionId, checkoutStage: "attached",
    checkoutCreation: { ...order.checkoutCreation, state: "attached" },
    checkoutCreatedAt: new Date(created * 1000).toISOString(), checkoutExpiresAt: new Date((created + 3600) * 1000).toISOString() };
  const before = (await aggregate()).orders.find(o => o.id === order.id);
  assert.ok(before);
  assert.equal(order.checkoutCreation?.state, "started");
  const result = await getPool().query(`WITH changed AS (
    UPDATE orm_rows SET payload = payload || $2::jsonb WHERE table_name='orders' AND id=$1 RETURNING id)
    INSERT INTO product_payment_keys(kind,external_id,owner_id) SELECT 'checkout',$3,id FROM changed`,
    [order.id, JSON.stringify(binding), sessionId]);
  assert.equal(result.rowCount, 1);
  assert.deepEqual((await aggregate()).orders.find(o => o.id === order.id), before);
  const keys = () => rows<{owner_id: string}>("SELECT owner_id FROM product_payment_keys WHERE kind='checkout' AND external_id=$1", [sessionId]);
  assert.deepEqual(await keys(), [{ owner_id: order.id }]);
  return { store, user, order, quote, before, sessionId, binding, keys };
}

test("Attach overlay: divergent base, learner, recovery, Backoffice v2, revoked coverage and unrelated checkpoint", async () => {
  const { store, user, order, before, sessionId, binding } = await overlayFixture();
  const { backofficeOrderDetail } = await import("../../../modules/order-management/backofficeService");
  const { readPersistedProductSnapshot } = await import("../../../repositories/productRepository");
  const verify = async () => {
    const mine = await store.getOrderForUser(user.id, order.id);
    assert.equal(mine?.stripeCheckoutSessionId, sessionId);
    assert.equal(await store.getOrderForUser("another-user", order.id), null);
    const ctx = await store.stripeOrderContext(order.id);
    assert.deepEqual(ctx?.order, { ...before, ...binding });
    const detail = await backofficeOrderDetail(order.id, 2);
    assert.equal(detail.orderStatus, "pending");
    assert.equal(detail.stripeCheckoutSessionId, sessionId);
    assert.equal(detail.checkoutExpiresAt, binding.checkoutExpiresAt);
    const view = await readPersistedProductSnapshot({ databaseOnly: true });
    assert.deepEqual(view.orders.find(o => o.id === order.id), { ...before, ...binding });
    assert.ok(!view.entitlements.some(x => x.sourceOrderId === order.id));
  };
  await verify();
  assert.equal((await getPool().query("UPDATE product_row_state SET ordered_rows=false WHERE singleton AND ordered_rows")).rowCount, 1);
  await verify();
  const { user: other, quote: peer } = await stripeQuoteFixture();
  await store.createPreparedStripePurchaseOrder(other.id, peer.id, "https://payment.example.test", "en-GB",
    undefined, current => ({ creation: { idempotencyKey: "checkout-" + current.id, state: "started",
      requestDigest: "b".repeat(64), startedAt: new Date().toISOString() }, prepared: true }));
  const id = uniqueId("study");
  await store.editProductData(data => {
    data.studyEvents.push({ id, userId: other.id, courseId: "course", lessonId: "lesson", event: "open",
      seconds: 0, clientEventId: id, createdAt: new Date().toISOString() });
  });
  assert.ok((await store.readProductData()).studyEvents.some(e => e.id === id));
  await verify();
  assert.deepEqual((await aggregate()).orders.find(o => o.id === order.id), { ...before, ...binding });
});

test("Attach overlay: recovery, refund lookup and active check select the row Session before provider failure", async t => {
  const { store, order, user, sessionId } = await overlayFixture();
  const { getStripe } = await import("../../../services/stripeClient");
  const { recoverPayment } = await import("../../../services/paymentRecovery");
  const { inspectRefundPayment } = await import("../../../services/stripeOrderRefund");
  const { manageOrderPayment } = await import("../../../services/orderPaymentService");
  const original = { ...process.env };
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_WEBHOOK_SECRET: "whsec_fake_payment_test_only", NEXT_PUBLIC_APP_URL: "https://payment.example.test" });
    const sessions = getStripe().checkout.sessions;
    const requested: string[] = [];
    const lookup = new Error("offline lookup stopped");
    t.mock.method(sessions, "retrieve", async (id: string) => { requested.push(id); throw lookup; });
    const scan = t.mock.method(sessions, "list", async () => { throw new Error("unexpected scan"); });
    const create = t.mock.method(sessions, "create", async () => { throw new Error("unexpected creation"); });
    await assert.rejects(recoverPayment({ key: "fixture", kind: "order", reference: order.id,
      created: Date.now(), priority: 1, due: Date.now(), attempts: 0 }), error => error === lookup);
    const current = await store.stripeOrderContext(order.id);
    assert.ok(current);
    await assert.rejects(inspectRefundPayment(current.order, "cus_offline"), error => error === lookup);
    assert.equal((await manageOrderPayment(user.id, order.id, "check")).order.status, "pending");
    assert.deepEqual(requested, [sessionId, sessionId, sessionId]);
    assert.equal(scan.mock.callCount(), 0);
    assert.equal(create.mock.callCount(), 0);
    assert.equal((await store.getOrderForUser(user.id, order.id))?.stripeCheckoutSessionId, sessionId);
  } finally {
    process.env = original;
  }
});

for (const source of ["checkpoint", "overlay"] as const) {
  test(`Product snapshot repository restores ${source} checkout identity and rejects a second restore`, async () => {
    const { exportProductSnapshot, restoreProductSnapshot } = await import("../../../repositories/productSnapshotBackup");
    const fixture = source === "checkpoint" ? await attachmentFixture() : await overlayFixture();
    const { store, order, user, sessionId } = fixture;
    if ("attach" in fixture) {
      await fixture.attach();
      await getPool().query("DELETE FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]);
    }
    const before = await store.getOrderForUser(user.id, order.id);
    assert.equal(before?.stripeCheckoutSessionId, sessionId);
    const data = JSON.stringify(await exportProductSnapshot());
    await resetProductFixture();
    await restoreProductSnapshot(JSON.parse(data));
    assert.deepEqual(await exportProductSnapshot(), JSON.parse(data));
    await assert.rejects(restoreProductSnapshot(JSON.parse(data)), /destination is not empty/);
    assert.deepEqual(await store.getOrderForUser(user.id, order.id), before);
    assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND owner_id=$1 AND external_id=$2",
      [order.id, sessionId]), 1);
  });
}

test("Attach overlay: separate process export, empty restore, verification, payment keys and replay", async () => {
  const { store, user, order, sessionId, binding, keys } = await overlayFixture();
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const file = path.join(sandboxDir, "attachment-snapshot.json");
  const cli = (...args: string[]) => promisify(execFile)(process.execPath,
    ["--require", "./scripts/register-tsconfig-paths.cjs", "--import", "tsx", "scripts/product-snapshot.ts", ...args],
    { cwd: PRODUCT_ROOT, env: process.env });
  const { sha256 } = JSON.parse((await cli("export", file)).stdout);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  await resetProductFixture();
  await cli("restore", file, sha256, "--empty-only");
  await cli("verify", file, sha256);
  assert.deepEqual(await keys(), [{ owner_id: order.id }]);
  assert.equal((await store.getOrderForUser(user.id, order.id))?.checkoutExpiresAt, binding.checkoutExpiresAt);
  const event = webhookEvent({ eventId: uniqueId("evt"), orderId: order.id, sessionId, subscriptionRef: uniqueId("sub"),
    periodStart: new Date().toISOString(), periodEnd: new Date(Date.now() + 180 * 86400000).toISOString() });
  assert.equal((await store.applyVerifiedStripeEvent(event)).duplicate, false);
  assert.equal((await store.applyVerifiedStripeEvent(event)).duplicate, true);
  const data = await store.readProductData();
  assert.equal(data.orders.find(o => o.id === order.id)?.status, "paid");
  assert.equal(data.entitlements.filter(e => e.sourceOrderId === order.id).length, 1);
  assert.equal(data.subscriptions.filter(s => s.stripeSubscriptionId === event.subscriptionId).length, 1);
});

test("Attach overlay counterexample: losing the only newer row exposes stale creation despite a retained key", async () => {
  const { store, order, keys } = await overlayFixture();
  assert.equal((await getPool().query("DELETE FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id])).rowCount, 1);
  assert.equal((await getPool().query("SELECT 1 FROM product_row_state WHERE ordered_rows")).rowCount, 0);
  const current = (await store.stripeOrderContext(order.id))?.order;
  assert.equal(current?.checkoutCreation?.state, "started");
  assert.ok(!current?.stripeCheckoutSessionId);
  assert.deepEqual(await keys(), [{ owner_id: order.id }]);
});

test("Attach overlay counterexample: a legacy document supersedes the order collection", async () => {
  const { store, order, before, keys } = await overlayFixture();
  await getPool().query("INSERT INTO orm_rows(table_name,id,payload) VALUES('doc:orders','orders',$1::jsonb)", [JSON.stringify([before])]);
  assert.equal((await store.stripeOrderContext(order.id))?.order.checkoutCreation?.state, "started");
  assert.deepEqual(await keys(), [{ owner_id: order.id }]);
});

test("Attach overlay: missing historic checkout key does not permit another order to claim the Session", async () => {
  const store = await loadProductStore();
  const { user, quote } = await stripeQuoteFixture();
  const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
    undefined, current => ({ creation: { idempotencyKey: "checkout-" + current.id, state: "started",
      requestDigest: "a".repeat(64), startedAt: new Date().toISOString() }, prepared: true }));
  const { sessionId, order: first } = await overlayFixture();
  assert.equal((await store.stripeOrderContext(first.id))?.order.stripeCheckoutSessionId, sessionId);
  assert.equal((await getPool().query("DELETE FROM product_payment_keys WHERE kind='checkout' AND external_id=$1", [sessionId])).rowCount, 1);
  await assert.rejects(store.attachStripeCheckoutSession(user.id, order.id, sessionId), /Checkout session conflict/);
  assert.ok(!(await store.getOrderForUser(user.id, order.id))?.stripeCheckoutSessionId);
});

async function stripeQuoteFixture(planId = PLAN_ID) {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const { quote } = await store.createQuote(user.id, planId, "purchase");
  await store.editProductData(data => {
    data.quotes.find(q => q.id === quote.id)!.price = {
      stripePriceId: "price_mock", lookupKey: "offline", amountMinor: quote.amountMinor, currency: "usd", termMonths: 6,
    };
  });
  return { user, quote };
}

test("certified Checkout scopes readers, saves a pinned quote and attaches once without changing other data", async t => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const other = await seedUser(store);
  const { readCheckoutView } = await import("../../../repositories/learnerReads");
  const { checkoutCreation } = await import("../../../services/checkoutRecovery");
  const { getStripe } = await import("../../../services/stripeClient");
  const { channel } = await import("node:diagnostics_channel");
  const { writeProductSnapshot } = await import("../../../repositories/productTransactionRepository");
  const original = { ...process.env };
  const observed: Array<{ step: string; quote?: { baseWriteMs: number; sqlCount: number };
    delta?: { reason: string; skippedRows: number; skippedBytes: number; deltaCoverageMs?: number } }> = [];
  const reads: string[] = [];
  const record = (item: unknown) => { observed.push(item as typeof observed[number]); };
  const read = (item: unknown) => {
    const entry = item as { step: string; mode: string };
    reads.push(entry.step + "." + entry.mode);
  };
  const writes = channel("learningguide.payment.write"), readBus = channel("learningguide.payment.read");
  const compare = async () => {
    const data = await store.readProductData();
    const db = await getPool().connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT pg_advisory_xact_lock(719301, 1)");
      const capture = async () => (await db.query(`SELECT
        (SELECT content FROM app_files WHERE path='learning_guide/product.json') AS base,
        (SELECT jsonb_agg(jsonb_build_array(table_name,id,payload,study_position,updated_at=NOW()) ORDER BY table_name,id) FROM orm_rows) AS mirror,
        (SELECT jsonb_agg(jsonb_build_array(kind,external_id,owner_id) ORDER BY kind,external_id) FROM product_payment_keys) AS keys,
        (SELECT to_jsonb(s) FROM product_row_state s WHERE singleton) AS state`)).rows[0];
      await db.query("SAVEPOINT baseline");
      await writeProductSnapshot(db, structuredClone(data));
      const full = await capture();
      await db.query("ROLLBACK TO SAVEPOINT baseline");
      const delta = { reason: "eligible" as const, checkMs: 0, skippedRows: 0, skippedBytes: 0, submittedRows: 0, submittedBytes: 0, batches: 0 };
      await writeProductSnapshot(db, structuredClone(data), undefined, delta);
      assert.deepEqual(await capture(), full);
      assert.ok(delta.skippedRows > 0 && delta.skippedBytes > 0);
      await db.query("ROLLBACK TO SAVEPOINT baseline");
      const quoteDelta = { ...delta, reason: "eligible" as const, skippedRows: 0, skippedBytes: 0 };
      await writeProductSnapshot(db, structuredClone(data), undefined, quoteDelta);
      assert.deepEqual(await capture(), full);
      assert.equal(quoteDelta.reason, "matched");
      t.diagnostic("checkpoint " + JSON.stringify(delta));
    } finally {
      await db.query("ROLLBACK");
      db.release();
    }
  };
  try {
    const earlier = await store.createQuote(other.id, PLAN_ID);
    await store.createPendingDemoOrder(other.id, earlier.quote.id);
    const all = await store.readProductData();
    const view = await readCheckoutView(user.id, "eligibility");
    assert.ok(view);
    assert.deepEqual(view.plans, all.plans);
    assert.deepEqual(view.courses, all.courses.map(({ id, category }) => ({ id, category })));
    assert.deepEqual(view.orders, []);
    const { readPurchaseEligibility } = await import("../../../repositories/learnerReads");
    const reduced = await readPurchaseEligibility(other.id);
    assert.ok(reduced && !("orders" in reduced));
    assert.deepEqual(reduced, { plans: view.plans, courses: view.courses, subscriptions: [] });
    assert.deepEqual((await readCheckoutView(other.id, "billing"))?.orders, all.orders);
    await getPool().query("UPDATE product_row_state SET ordered_rows=false WHERE singleton");
    assert.equal(await readCheckoutView(user.id, "conflicts"), undefined);
    assert.equal(await readPurchaseEligibility(user.id), undefined);
    await store.editProductData(() => true);
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS: "price_mock" });
    t.mock.method(getStripe().invoices, "createPreview", async () => purchasePreview("price_mock", 23456));
    t.mock.method(getStripe().prices, "retrieve", async () => ({ id: "price_mock", active: true, type: "recurring",
      currency: "usd", unit_amount: 23456, billing_scheme: "per_unit", livemode: false,
      recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } }));
    writes.subscribe(record);
    readBus.subscribe(read);
    const { quote, plan } = await store.createQuote(user.id, "chinese-humanities-pc-6");
    assert.equal(quote.amountMinor, 23456);
    assert.equal(quote.stripeSubscriptionPreview?.periodEnd, 1807574400);
    assert.equal(quote.currency, "usd");
    assert.equal(quote.planSnapshot?.aiPoints, plan.aiPoints);
    const after = await store.readProductData();
    assert.deepEqual(after.quotes.map(q => q.id), [quote.id, earlier.quote.id]);
    assert.deepEqual(after.quotes[0], JSON.parse(JSON.stringify(quote)));
    assert.deepEqual(after.orders, all.orders);
    assert.deepEqual(after.entitlements, all.entitlements);
    assert.equal((await store.getQuoteForUser(other.id, quote.id)), null);
    const { priorBillingDestination } = await import("../../../services/priorBilling");
    assert.equal(await priorBillingDestination(user.id, plan, "en-GB", true), undefined);
    assert.deepEqual(await store.listStripeCheckoutConflicts(user.id, quote, plan, true), []);
    assert.deepEqual(reads, ["eligibility.rows", "quote.aggregate", "billing.rows", "conflicts.rows"]);
    await compare();
    const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
      undefined, (current, _plan, q) => ({
        creation: checkoutCreation(current, q, { client_reference_id: current.id }, "checkout-" + current.id), prepared: true,
      }));
    const created = Math.floor(Date.now() / 1000);
    const timing = { created, expires_at: created + 3600 };
    const session = "cs_test_first";
    await assert.rejects(store.attachStripeCheckoutSession(other.id, order.id, session, timing, order), /not found/);
    const attached = await store.attachStripeCheckoutSession(user.id, order.id, session, timing, order);
    assert.equal(attached.checkoutCreation?.state, "attached");
    assert.equal(attached.stripeCheckoutSessionId, session);
    await compare();
    const repeated = await store.attachStripeCheckoutSession(user.id, order.id, session, timing, order);
    assert.deepEqual(repeated, attached);
    await assert.rejects(store.attachStripeCheckoutSession(user.id, order.id, "cs_else"), /conflict/);
    assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE external_id=$1", [session]), 1);
    const deltas = observed.filter(row => row.delta).map(row => [row.step, row.delta?.reason]);
    const trace = observed.find(row => row.step === "quote");
    assert.ok(trace?.quote && trace.quote.baseWriteMs > 0 && trace.quote.sqlCount > 0);
    assert.ok(typeof trace.delta?.deltaCoverageMs === "number" && trace.delta.deltaCoverageMs >= 0);
    assert.deepEqual(deltas, [["quote", "matched"], ["attach", "matched"], ["attach", "scope"]]);
    const forOwner = await readCheckoutView(user.id, "conflicts");
    assert.deepEqual(forOwner?.orders, [attached]);
    const otherQuote = { ...quote, id: "different" };
    assert.deepEqual(await store.listStripeCheckoutConflicts(user.id, otherQuote, plan, true),
      await store.listStripeCheckoutConflicts(user.id, otherQuote, plan));
    assert.deepEqual(await store.listStripeCheckoutConflicts(other.id, otherQuote, plan, true), []);
  } finally {
    writes.unsubscribe(record);
    readBus.unsubscribe(read);
    process.env = original;
  }
});

test("paid Webhook before or after initial attachment keeps exactly one grant and one Session", async () => {
  const store = await loadProductStore();
  const { checkoutCreation } = await import("../../../services/checkoutRecovery");
  for (const hookFirst of [true, false]) {
    const { user, quote } = await stripeQuoteFixture();
    const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
      undefined, (current, _plan, q) => ({
        creation: checkoutCreation(current, q, { client_reference_id: current.id }, "checkout-" + current.id), prepared: true,
      }));
    const created = Math.floor(Date.now() / 1000);
    const sessionId = uniqueId("cs");
    const event = webhookEvent({ eventId: uniqueId("evt"), orderId: order.id, sessionId, subscriptionRef: uniqueId("sub"),
      periodStart: new Date().toISOString(), periodEnd: new Date(Date.now() + 180 * 86400000).toISOString() });
    const attach = () => store.attachStripeCheckoutSession(user.id, order.id, sessionId, { created, expires_at: created + 3600 }, order);
    const webhook = () => store.applyVerifiedStripeEvent(event);
    await Promise.all(hookFirst ? [webhook(), attach()] : [attach(), webhook()]);
    assert.equal((await webhook()).duplicate, true);
    const data = await store.readProductData();
    const row = data.orders.find(o => o.id === order.id);
    assert.equal(row?.status, "paid");
    assert.equal(row?.stripeCheckoutSessionId, sessionId);
    assert.equal(data.entitlements.filter(g => g.userId === user.id).length, 1);
    assert.equal(data.subscriptions.filter(sub => sub.userId === user.id).length, 1);
    assert.equal(data.stripeEvents.filter(e => e.id === event.id).length, 1);
  }
});

test("billing sees expired contracts and rereads a payment recovered while the provider was queried", async t => {
  const { user, quote } = await stripeQuoteFixture();
  const store = await loadProductStore();
  const { priorBillingDestination } = await import("../../../services/priorBilling");
  const { getStripe } = await import("../../../services/stripeClient");
  const { readCheckoutView } = await import("../../../repositories/learnerReads");
  const plan = quote.planSnapshot!;
  const original = { ...process.env };
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only" });
    const now = new Date().toISOString();
    await store.editProductData(data => {
      data.subscriptions.push({ id: "previous", userId: user.id, planId: plan.id, courseId: plan.courseId, state: "expired",
        source: "purchase", validFrom: now, validTo: now, cancelAtPeriodEnd: false,
        stripeSubscriptionId: "sub_history", stripeCustomerId: "cus_history" });
    });
    const before = await readCheckoutView(user.id, "billing");
    assert.equal(before?.subscriptions[0].state, "expired");
    assert.equal(before?.orders.length, 0);
    const invoice = { id: "in_history", livemode: false, subscription: "sub_history", customer: "cus_history",
      status: "paid", billing_reason: "subscription_cycle", lines: { data: [{ period: { end: Date.now() / 1000 + 3600 } }] } };
    const stripe = getStripe();
    t.mock.method(stripe.subscriptions, "retrieve", async () => ({
      id: "sub_history", customer: invoice.customer, latest_invoice: invoice, livemode: false,
    }));
    t.mock.method(stripe.invoices, "retrieve", async () => {
      await store.editProductData(data => {
        data.orders.push({ id: "recovered", userId: user.id, planId: plan.id, quoteId: quote.id, amountMinor: quote.amountMinor,
          currency: "usd", status: "paid", paymentMode: "stripe", kind: "purchase", createdAt: now,
          stripeSubscriptionId: invoice.subscription, stripeInvoiceId: invoice.id,
          historicalResolution: { action: "accept_historical", operatorId: "operator", resolvedAt: now, revision: "r", chargeId: "ch" } });
      });
      return invoice;
    });
    const result = await priorBillingDestination(user.id, plan, "en-GB", true);
    assert.equal(result?.order.id, "recovered");
    assert.equal((await readCheckoutView(user.id, "billing"))?.orders.length, 1);
  } finally { process.env = original; }
});

test("Checkout falls back on ambiguous positions, historical documents, template repairs and legacy entitlement binding", async () => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const { readCheckoutView } = await import("../../../repositories/learnerReads");
  const { editCheckoutData } = await import("../../../repositories/productRepository");
  const { channel } = await import("node:diagnostics_channel");
  const bus = channel("learningguide.payment.write");
  const reasons: string[] = [];
  const record = (item: unknown) => { reasons.push((item as { delta?: { reason: string } }).delta?.reason ?? "none"); };
  const probe = () => editCheckoutData("quote", (_data, allow) => { allow(); });
  const db = getPool();
  await db.query("UPDATE orm_rows SET study_position=1 WHERE table_name='plans'");
  const { readPurchaseEligibility } = await import("../../../repositories/learnerReads");
  assert.equal(await readPurchaseEligibility(user.id), undefined);
  assert.equal(await readCheckoutView(user.id, "eligibility"), undefined);
  await store.editProductData(data => {
    const plan = data.plans.find(p => p.id === PLAN_ID)!;
    const validTo = new Date(Date.now() + 3600000).toISOString();
    data.subscriptions.push({ id: "owned", userId: user.id, planId: plan.id, courseId: plan.courseId, state: "active",
      source: "purchase", validFrom: new Date().toISOString(), validTo, cancelAtPeriodEnd: false });
    data.entitlements.push({ id: "legacy", userId: user.id, courseId: plan.courseId, state: "active", source: "purchase", validTo });
  });
  bus.subscribe(record);
  try {
    await probe();
    assert.equal(reasons.at(-1), "legacy");
    assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE id='legacy' AND payload->>'subscriptionId'='owned'"), 1);
    await db.query("UPDATE orm_rows SET payload=payload-'emailEnabled' WHERE table_name='notificationTemplates'");
    await probe();
    assert.equal(reasons.at(-1), "templates");
    await db.query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:orders','orders','[]'::jsonb)");
    assert.equal(await readCheckoutView(user.id, "conflicts"), undefined);
    assert.equal(await readPurchaseEligibility(user.id), undefined);
    await probe();
    assert.equal(reasons.at(-1), "coverage");
    assert.deepEqual((await store.readProductData()).orders, []);
  } finally { bus.unsubscribe(record); }
});

test("Quote rollback covers schema, overlay, locked comparison, JSON, ORM, base, checkpoint and disconnect", async t => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const { editCheckoutData } = await import("../../../repositories/productRepository");
  const original = Client.prototype.query;
  const snapshot = async () => (await getPool().query(`SELECT
    (SELECT content FROM app_files WHERE path='learning_guide/product.json') AS base,
    (SELECT jsonb_agg(to_jsonb(r) ORDER BY table_name,id) FROM orm_rows r) AS mirror,
    (SELECT to_jsonb(s) FROM product_row_state s WHERE singleton) AS state,
    (SELECT jsonb_agg(to_jsonb(k) ORDER BY kind,external_id) FROM product_payment_keys k) AS keys`)).rows[0];
  const before = await snapshot();
  for (const phase of ["AS has_positions", "FROM orm_rows r", "FOR UPDATE", "json", "INSERT INTO orm_rows",
    "INSERT INTO app_files(", "SELECT auth_checkpoint_provider_identities()", "disconnect"]) {
    let fired = false;
    const hook = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
      const sql = String(args[0]);
      if (phase !== "json" && sql.includes(phase === "disconnect" ? "INSERT INTO app_files(" : phase)) {
        fired = true;
        if (phase === "disconnect") return this.end().then(() => { throw new Error("quote fault"); });
        return Promise.reject(new Error("quote fault"));
      }
      return Reflect.apply(original, this, args);
    });
    try {
      await assert.rejects(editCheckoutData("quote", (d, allow) => {
        allow();
        d.users.find(u => u.id === user.id)!.nickname = "uncommitted";
        if (phase === "json") Object.assign(d, { invalid: BigInt(1) });
      }, {}), phase === "json" ? /BigInt/ : /quote fault/);
    } finally { hook.mock.restore(); }
    assert.ok(fired || phase === "json", phase);
    assert.deepEqual(await snapshot(), before, phase);
  }
  assert.equal((await store.createQuote(user.id, PLAN_ID, "trial")).quote.amountMinor, 0);
  await assert.rejects(store.createQuote(user.id, "missing"), /Plan not found/);
  await assert.rejects(store.createUpgradeQuote(user.id, "missing"), /Only an active PC category subscription/);
});

test("a paid Webhook during price retrieval invalidates the pre-price decision, including on replay", async t => {
  const store = await loadProductStore(), planId = "chinese-humanities-pc-6";
  const { user, quote } = await stripeQuoteFixture(planId);
  const { checkoutCreation } = await import("../../../services/checkoutRecovery");
  const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
    undefined, (current, _plan, q) => ({
      creation: checkoutCreation(current, q, { client_reference_id: current.id }, "checkout-" + current.id), prepared: true,
    }));
  const evt = webhookEvent({ eventId: uniqueId("evt"), orderId: order.id, sessionId: uniqueId("cs"),
    subscriptionRef: uniqueId("sub"), periodStart: new Date().toISOString(), periodEnd: new Date(Date.now() + 180 * 86400000).toISOString() });
  const { getStripe } = await import("../../../services/stripeClient");
  const original = { ...process.env };
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS: "price_mock" });
    t.mock.method(getStripe().invoices, "createPreview", async () => purchasePreview("price_mock", 23456));
    const price = t.mock.method(getStripe().prices, "retrieve", async () => {
      await store.applyVerifiedStripeEvent(evt);
      return { id: "price_mock", active: true, type: "recurring", currency: "usd", unit_amount: 23456,
        billing_scheme: "per_unit", livemode: false, recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } };
    });
    await assert.rejects(store.createQuote(user.id, planId), { code: "already_subscribed" });
    assert.equal(price.mock.callCount(), 1);
    assert.equal((await store.applyVerifiedStripeEvent(evt)).duplicate, true);
    const data = await store.readProductData();
    assert.equal(data.orders[0].status, "paid");
    assert.equal(data.quotes.length, 1);
    assert.equal(data.subscriptions.length, 1);
    assert.equal(data.entitlements.length, 1);
  } finally { process.env = original; }
});

test("Quote checks fresh coverage after a price lookup and concurrent snapshot writes", async t => {
  const store = await loadProductStore();
  const user = await seedUser(store), peer = await seedUser(store);
  const { getStripe } = await import("../../../services/stripeClient");
  const original = { ...process.env }, planId = "chinese-humanities-pc-6";
  const now = new Date().toISOString(), later = new Date(Date.now() + 3600000).toISOString();
  await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
  const login = await store.createSession(user.id);
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS: "price_mock" });
    let update = async () => {
      await store.editProductData(d => {
        const plan = d.plans.find(p => p.id === planId)!;
        d.subscriptions.push({ id: "owned", userId: user.id, planId, courseId: plan.courseId, state: "active",
          source: "purchase", validFrom: now, validTo: later, cancelAtPeriodEnd: false });
      });
    };
    t.mock.method(getStripe().invoices, "createPreview", async () => purchasePreview("price_mock", 23456));
    const prices = t.mock.method(getStripe().prices, "retrieve", async () => {
      await update();
      return { id: "price_mock", active: true, type: "recurring", currency: "usd", unit_amount: 23456,
        billing_scheme: "per_unit", livemode: false, recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } };
    });
    const quote = () => store.createQuote(user.id, planId);
    await assert.rejects(store.createQuote(user.id, "missing"), { code: "price_unavailable" });
    await assert.rejects(quote, { code: "already_subscribed" });
    for (const state of ["grace", "cancel_at_period_end"] as const) {
      await store.editProductData(d => Object.assign(d.subscriptions[0],
        { state, validTo: state === "grace" ? now : later, graceEndsAt: later }));
      await assert.rejects(quote, { code: "already_subscribed" });
    }
    assert.equal(prices.mock.callCount(), 1);
    assert.equal((await store.readProductData()).quotes.length, 0);
    await store.editProductData(d => { d.subscriptions[0].validTo = now; });
    update = async () => {
      await store.editProductData(d => {
        const plan = d.plans.find(p => p.id === planId)!;
        plan.device = "mobile";
        d.subscriptions[0].state = "expired";
        d.subscriptions[0].terminatedByRefundOrderId = "refunded-order";
      });
    };
    const fresh = await quote();
    assert.equal(fresh.quote.planSnapshot?.device, "mobile");
    assert.equal((await store.readProductData()).subscriptions[0].terminatedByRefundOrderId, "refunded-order");
    update = async () => {};
    const [a, b, c] = await Promise.all([quote(), quote(), store.createQuote(peer.id, planId),
      store.deleteSession(login.token), store.recordUserNotification(peer.id, "Quote notice", "test"),
      store.editProductData(d => {
        d.studyEvents.push({ id: "event", clientEventId: "event", userId: peer.id, courseId: "c", lessonId: "l",
          event: "open", seconds: 0, createdAt: now });
        d.conversations.push({ id: "chat", userId: peer.id, courseId: "c", lessonId: null, mode: "lecture",
          updatedAt: now, messages: [{ role: "user", content: '单人 📚 "test" \\ end', createdAt: now }] });
      })]);
    const data = await store.readProductData();
    assert.equal(await store.getUserBySessionToken(login.token), null);
    assert.deepEqual([a, b, c].map(x => x.quote.userId), [user.id, user.id, peer.id]);
    assert.equal(new Set(data.quotes.map(q => q.id)).size, 4);
    assert.equal(data.subscriptions[0].state, "expired");
    assert.ok(data.notifications.some(n => n.title === "Quote notice"));
    assert.ok(data.studyEvents.some(e => e.id === "event"));
    assert.equal(data.conversations.find(x => x.id === "chat")?.messages[0].content, '单人 📚 "test" \\ end');
  } finally { process.env = original; }
});

test("one ordinary purchase performs three row reads, five aggregate reads and three writes", async t => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const original = { ...process.env };
  const { channel } = await import("node:diagnostics_channel");
  const { startPayment } = await import("../../../services/paymentService");
  const { getStripe } = await import("../../../services/stripeClient");
  const logs: string[] = [];
  const record = (item: unknown) => {
    const entry = item as { step: string; mode?: string; delta?: { reason: string } };
    logs.push(entry.step + "." + (entry.mode ?? entry.delta?.reason ?? "write"));
  };
  const buses = ["read", "write"].map(kind => channel("learningguide.payment." + kind));
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_WEBHOOK_SECRET: "whsec_fake_payment_test_only", NEXT_PUBLIC_APP_URL: "https://payment.example.test",
      STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS: "price_mock" });
    const stripe = getStripe();
    t.mock.method(stripe.invoices, "createPreview", async () => purchasePreview("price_mock", 23456));
    t.mock.method(stripe.prices, "retrieve", async () => ({ id: "price_mock", active: true, type: "recurring",
      currency: "usd", unit_amount: 23456, billing_scheme: "per_unit", livemode: false,
      recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } }));
    const created = Math.floor(Date.now() / 1000);
    const create = t.mock.method(stripe.checkout.sessions, "create", async (params: { metadata: Record<string, string> }) => ({
      id: "cs_new", mode: "subscription", status: "open", payment_status: "unpaid", created, expires_at: created + 3600,
      url: "https://checkout.stripe.com/c/pay/cs_new", amount_total: 23456, currency: "usd",
      metadata: params.metadata, client_reference_id: params.metadata.orderId, livemode: false,
      line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_mock" } }] },
    }));
    for (const bus of buses) bus.subscribe(record);
    const { quote } = await store.createQuote(user.id, "chinese-humanities-pc-6");
    const request = new Request("https://payment.example.test/api/purchase/checkout", { headers: { origin: "https://payment.example.test" } });
    const result = await startPayment(user, { quoteId: quote.id, consents: { terms: true, renewal: true, refund: true } }, request);
    assert.equal(result.order.stripeCheckoutSessionId, "cs_new");
    assert.equal(create.mock.callCount(), 1);
    assert.deepEqual(logs, ["eligibility.rows", "quote.aggregate", "quote.matched", "submission.aggregate",
      "billing.rows", "conflicts.rows", "reserve.aggregate", "reserve.write", "verify.aggregate", "attach.aggregate", "attach.matched"]);
  } finally {
    for (const bus of buses) bus.unsubscribe(record);
    process.env = original;
  }
});

test("indexed conflicts match full course and category coverage, paid review and ownership restrictions", async () => {
  const store = await loadProductStore();
  const { user, quote } = await stripeQuoteFixture();
  const { order } = await store.createPendingStripeOrder(user.id, quote.id);
  const data = await store.readProductData();
  const course = data.courses.find(c => c.id === quote.planSnapshot!.courseId)!;
  const category = { ...quote.planSnapshot!, id: "category", courseId: "*", scope: "category" as const, scopeId: course.category };
  const target = { ...quote, id: "other-quote", planId: category.id, planSnapshot: category };
  const compare = async () => {
    const all = await store.listStripeCheckoutConflicts(user.id, target, category);
    const scoped = await store.listStripeCheckoutConflicts(user.id, target, category, true);
    assert.deepEqual(scoped, all);
    assert.deepEqual(scoped.map(item => item.id), [order.id]);
    assert.deepEqual(await store.listStripeCheckoutConflicts(user.id, target, { ...category, scopeId: "unrelated" }, true), []);
  };
  await compare();
  await store.editProductData(current => {
    const item = current.orders.find(row => row.id === order.id)!;
    item.status = "failed";
    item.reconciliation = { state: "review", checkedAt: new Date().toISOString(), retryCount: 0, paymentConfirmed: true };
  });
  await compare();
  await store.editProductData(current => {
    current.subscriptions.push({ id: "owner", userId: user.id, planId: category.id, courseId: "*", scope: "category",
      scopeId: course.category, state: "active", source: "purchase", validFrom: new Date().toISOString(),
      validTo: new Date(Date.now() + 3600000).toISOString(), cancelAtPeriodEnd: false });
  });
  for (const fresh of [false, true]) {
    await assert.rejects(store.listStripeCheckoutConflicts(user.id, quote, quote.planSnapshot!, fresh), { code: "already_subscribed" });
  }
});

test("only one PostgreSQL process builds the initial purchase marker for the same Stripe quote", async () => {
  const { user, quote } = await stripeQuoteFixture();
  const env = paymentEnv({ LG_IO_USER: user.id, LG_IO_QUOTE: quote.id });
  const outcomes = await runWorkers([0, 1].map(() => ({ mode: "payment-reserve-checkout", env })),
    { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
  const results = outcomes.map(outcome => workerResult<{ orderId: string; prepared: boolean; marker: { state: string } }>(outcome));
  assert.equal(results.filter(row => row.prepared).length, 1);
  assert.equal(results[0].orderId, results[1].orderId);
  assert.equal(results[0].marker.state, "started");
  assert.deepEqual(results[0].marker, results[1].marker);
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name='orders' AND payload->>'quoteId'=$1", [quote.id]), 1);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='quote' AND external_id=$1", [quote.id]), 1);
});

for (const afterCommit of [false, true]) test("Checkout never sends on " + (afterCommit ? "lost COMMIT reply" : "failed COMMIT"), async t => {
  const { user, quote } = await stripeQuoteFixture();
  const store = await loadProductStore();
  await store.editProductData(data => {
    const current = data.quotes.find(q => q.id === quote.id)!;
    current.price!.billingPeriod = { interval: "month", intervalCount: 6 };
    current.stripeSubscriptionPreview = { stripePriceId: "price_mock", periodStart: 1791849600, periodEnd: 1807574400,
      currency: "usd", amountDueMinor: current.amountMinor };
  });
  const original = { ...process.env };
  try {
    Object.assign(process.env, { PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
      STRIPE_WEBHOOK_SECRET: "whsec_fake_payment_test_only", NEXT_PUBLIC_APP_URL: "https://payment.example.test" });
    const { startPayment } = await import("../../../services/paymentService");
    const { getStripe } = await import("../../../services/stripeClient");
    const stripe = getStripe();
    t.mock.method(stripe.prices, "retrieve", async () => ({ id: "price_mock", active: true, type: "recurring",
      currency: "usd", unit_amount: quote.amountMinor, billing_scheme: "per_unit",
      recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } }));
    const create = t.mock.method(stripe.checkout.sessions, "create", async () => { throw new Error("unexpected provider call"); });
    const query = Client.prototype.query;
    let writer: Client | undefined;
    let injected = false;
    const hook = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
      if (args[0] === "SELECT pg_advisory_xact_lock(719301, 1)") writer = this;
      if (this === writer && args[0] === "COMMIT" && !injected) {
        injected = true;
        if (!afterCommit) return Promise.reject(new Error("fixture rejected commit"));
        return Promise.resolve(Reflect.apply(query, this, args)).then(() => { throw new Error("fixture lost commit reply"); });
      }
      return Reflect.apply(query, this, args);
    });
    try {
      const request = new Request("https://payment.example.test/api/purchase/checkout", { headers: { origin: "https://payment.example.test" } });
      await assert.rejects(startPayment(user, { quoteId: quote.id, consents: { terms: true, renewal: true, refund: true } }, request),
        afterCommit ? /fixture lost commit reply/ : /fixture rejected commit/);
    } finally { hook.mock.restore(); }
    assert.ok(injected);
    assert.equal(create.mock.callCount(), 0);
    const orders = await rows<{ state: string }>("SELECT payload->'checkoutCreation'->>'state' AS state FROM orm_rows WHERE table_name='orders' AND payload->>'quoteId'=$1", [quote.id]);
    assert.deepEqual(orders, afterCommit ? [{ state: "started" }] : []);
    assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='quote' AND external_id=$1", [quote.id]), Number(afterCommit));
  } finally { process.env = original; }
});

for (const lost of [false, true]) test((lost ? "a lost attachment reply" : "a rejected attachment commit") +
  " leaves the original Checkout recoverable without another create", async t => {
  const { user, quote } = await stripeQuoteFixture();
  const store = await loadProductStore();
  const { checkoutCreation, acceptCreatedCheckout, recoverCheckout } = await import("../../../services/checkoutRecovery");
  const { getStripe } = await import("../../../services/stripeClient");
  const original = { ...process.env };
  try {
    Object.assign(process.env, { STRIPE_SECRET_KEY: "sk_test_fake_only", STRIPE_SANDBOX: "1" });
    const stripe = getStripe();
    const { order } = await store.createPreparedStripePurchaseOrder(user.id, quote.id, "https://payment.example.test", "en-GB",
      undefined, (current, _plan, q) => ({
        creation: checkoutCreation(current, q, { client_reference_id: current.id }, "learning-guide-checkout-" + current.id),
        prepared: true,
      }));
    const created = Math.floor(Date.now() / 1000);
    const session = {
      id: "cs_test_attach", mode: "subscription", status: "open", payment_status: "unpaid", created, expires_at: created + 3600,
      url: "https://checkout.stripe.com/c/pay/cs_test_attach", amount_total: order.amountMinor, currency: "usd",
      client_reference_id: order.id, metadata: { app: "learning_guide", environment: "DEV", checkoutCurrency: "usd",
        userId: user.id, kind: "purchase", orderId: order.id, quoteId: quote.id, planId: order.planId },
      line_items: { has_more: false, data: [{ quantity: 1, price: { id: "price_mock" } }] },
    } as unknown as import("stripe").default.Checkout.Session;
    const create = t.mock.method(stripe.checkout.sessions, "create", async () => { throw new Error("unexpected second create"); });
    t.mock.method(stripe.checkout.sessions, "list", async () => ({ data: [session], has_more: false }));
    t.mock.method(stripe.checkout.sessions, "retrieve", async () => session);
    const query = Client.prototype.query;
    const hook = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
      if (args[0] === "COMMIT") {
        if (!lost) return Promise.reject(new Error("attachment commit rejected"));
        return Promise.resolve(Reflect.apply(query, this, args)).then(() => { throw new Error("attachment reply lost"); });
      }
      return Reflect.apply(query, this, args);
    });
    try {
      await assert.rejects(acceptCreatedCheckout(order, session, order.checkoutCreation),
        lost ? /attachment reply lost/ : /attachment commit rejected/);
    } finally { hook.mock.restore(); }
    const pending = (await store.getOrderForUser(user.id, order.id))!;
    assert.equal(pending.checkoutCreation?.state, lost ? "attached" : "started");
    assert.equal(pending.stripeCheckoutSessionId, lost ? session.id : null);
    assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='checkout' AND external_id=$1", [session.id]), Number(lost));
    if (lost) await store.attachStripeCheckoutSession(user.id, order.id, session.id, session, order);
    else await recoverCheckout(pending);
    const found = await store.getOrderForUser(user.id, order.id);
    assert.equal(found?.checkoutCreation?.state, "attached");
    assert.equal(found?.stripeCheckoutSessionId, session.id);
    assert.equal(create.mock.callCount(), 0);
  } finally { process.env = original; }
});

test("payment keys preserve same-owner replay and roll back a late batch conflict", async () => {
  const store = await loadProductStore();
  await seedUser(store);
  const events = Array.from({ length: 1003 }, (_, i) => ({
    id: "evt_batch_" + i, type: "checkout.session.completed", processedAt: new Date().toISOString(),
  }));
  const last = events.at(-1)!;
  await getPool().query("INSERT INTO product_payment_keys(kind, external_id, owner_id) VALUES ('event',$1,'another-owner')", [last.id]);
  await assert.rejects(store.editProductData(data => { data.stripeEvents.push(...events); }), /Duplicate payment identity/);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='event'"), 1);
  assert.equal((await aggregate()).stripeEvents.some(e => e.id === events[0].id), false);
  await getPool().query("UPDATE product_payment_keys SET owner_id=$1 WHERE kind='event' AND external_id=$1", [last.id]);
  await store.editProductData(data => { data.stripeEvents.push(...events); });
  await store.editProductData(() => undefined);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='event' AND owner_id=external_id"), events.length);
  assert.equal((await aggregate()).stripeEvents.length, events.length);
});

test("repeated legacy event keys with the same owner do not collide inside one INSERT", async () => {
  const store = await loadProductStore();
  await seedUser(store);
  const event = { id: "evt_same_owner", type: "invoice.paid", processedAt: new Date().toISOString() };
  await store.editProductData(data => { data.stripeEvents.push(event, { ...event }); });
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='event' AND external_id=$1 AND owner_id=$1", [event.id]), 1);
});

test("one conflicting quote identifier in a snapshot rejects every new key", async () => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const { order } = await store.createPendingStripeTrialOrder(user.id, PLAN_ID);
  await assert.rejects(store.editProductData(data => {
    data.orders.push({ ...order, id: uniqueId("conflict") });
    data.stripeEvents.push({ id: "evt_uncommitted", type: "invoice.paid", processedAt: new Date().toISOString() });
  }), /Duplicate payment identity/);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE external_id='evt_uncommitted'"), 0);
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind='quote' AND external_id=$1 AND owner_id=$2", [order.quoteId, order.id]), 1);
});

test("payment recovery commits a cursor with its inbox and permits one process to reclaim an abandoned job", async () => {
  const { editPaymentQueue, readPaymentQueue } = await import("../../../repositories/paymentQueueRepository");
  const { schedulePayment } = await import("../../../services/paymentDiscovery");
  const { claimPayment } = await import("../../../services/paymentReconciliation");
  await editPaymentQueue(queue => {
    schedulePayment(queue, "order", "interrupted", 0, "interrupted");
    queue.scan = { from: 1, to: 2, after: "evt_saved" };
  });
  await assert.rejects(editPaymentQueue(queue => {
    queue.checkpoint = 2;
    delete queue.scan;
    throw new Error("interrupted commit");
  }), /interrupted commit/);
  const abandoned = await editPaymentQueue(claimPayment);
  assert.ok(abandoned?.lease);
  await editPaymentQueue(queue => { queue.jobs[abandoned.key].lease!.until = 0; });
  const spec = { mode: "payment-claim", env: paymentEnv({}) };
  const outcomes = await runWorkers([spec, spec], { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
  for (const result of outcomes) assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(outcomes.filter(item => item.result?.claimed === abandoned.key).length, 1);
  const saved = await readPaymentQueue();
  assert.notEqual(saved.jobs[abandoned.key].lease?.token, abandoned.lease.token);
  assert.equal(saved.scan?.after, "evt_saved");
  assert.equal(saved.checkpoint, undefined);
});

test("two processes delivering the same Stripe webhook event apply it once", async () => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const order = await store.createPendingStripeTrialOrder(user.id, PLAN_ID);
  const sessionId = uniqueId("cs");
  const eventId = uniqueId("evt");
  const subscriptionRef = uniqueId("sub");
  const periodStart = "2026-10-11T02:00:00.000Z";
  const periodEnd = "2027-04-11T02:00:00.000Z";
  await store.attachStripeCheckoutSession(user.id, order.order.id, sessionId);

  const outcomes = await runWorkers([
    { mode: "payment-webhook-event", env: paymentEnv({ LG_IO_EVENT_ID: eventId, LG_IO_ORDER: order.order.id, LG_IO_SESSION: sessionId, LG_IO_SUBSCRIPTION: subscriptionRef, LG_IO_TRIAL: "0", LG_IO_PERIOD_START: periodStart, LG_IO_PERIOD_END: periodEnd }) },
    { mode: "payment-webhook-event", env: paymentEnv({ LG_IO_EVENT_ID: eventId, LG_IO_ORDER: order.order.id, LG_IO_SESSION: sessionId, LG_IO_SUBSCRIPTION: subscriptionRef, LG_IO_TRIAL: "0", LG_IO_PERIOD_START: periodStart, LG_IO_PERIOD_END: periodEnd }) }
  ], { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
  assert.equal(outcomes.length, 2, "both delivery processes must be accounted for");
  for (const outcome of outcomes) {
    assert.equal(outcome.exitCode, 0, `delivery ${outcome.role} must exit 0 (signal=${outcome.signal})\nstderr: ${outcome.stderr}`);
  }
  const results = outcomes.map((outcome) => workerResult<WebhookResult>(outcome));
  assert.equal(results.filter((result) => result.duplicate === false).length, 1, "exactly ONE delivery applies the webhook event");
  assert.equal(results.filter((result) => result.duplicate === true).length, 1, "the concurrent delivery must be deduplicated");
  assert.ok(results[0].subscriptionId, "the applied event must surface the subscription id");
  assert.equal(results[0].subscriptionId, results[1].subscriptionId, "both deliveries observe the SAME subscription");
  assert.ok(results[0].entitlementId, "the applied event must surface the entitlement id");
  assert.equal(results[0].entitlementId, results[1].entitlementId, "both deliveries observe the SAME entitlement");
  assert.equal(results[0].validTo, periodEnd, "the subscription entitlement keeps the checkout period end");
  assert.equal(results[1].validTo, periodEnd, "the duplicate delivery reports the same period end");

  const data = await aggregate();
  assert.equal(data.stripeEvents.filter((event) => event.id === eventId).length, 1, "the aggregate records the event EXACTLY once");
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind = 'event' AND external_id = $1", [eventId]), 1, "exactly one product_payment_keys event row");
  const storedOrder = data.orders.find((item) => item.id === order.order.id);
  assert.equal(storedOrder?.status, "paid", "the raced order must be paid");
  const { readOrderStatus } = await import("../../../repositories/learnerReads");
  assert.deepEqual(await readOrderStatus(user.id, order.order.id), { id: order.order.id, status: "paid" });
  assert.equal(await readOrderStatus("another_account", order.order.id), null);
  const subscriptions = data.subscriptions.filter((item) => item.userId === user.id && item.planId === PLAN_ID);
  assert.equal(subscriptions.length, 1, "exactly one subscription for user+plan");
  assert.equal(subscriptions[0].source, "purchase", "the checkout created the purchase subscription");
  const entitlements = data.entitlements.filter((item) => item.userId === user.id && item.state === "active");
  assert.equal(entitlements.length, 1, "exactly one ACTIVE entitlement for user+plan");
  assert.equal(entitlements[0].validTo, periodEnd, "the entitlement validTo is the checkout period end");
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'orders' AND id = $1 AND payload->>'status' = 'paid'", [order.order.id]), 1, "orm_rows mirrors the paid order");
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'subscriptions' AND payload->>'userId' = $1 AND payload->>'source' = 'purchase'", [user.id]), 1, "orm_rows mirrors exactly one purchase subscription");
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'entitlements' AND payload->>'userId' = $1 AND payload->>'state' = 'active'", [user.id]), 1, "orm_rows mirrors exactly one active entitlement");

  // Replay the committed event after the two simultaneous deliveries.
  for (let replay = 0; replay < 100; replay++) {
    const result = await store.applyVerifiedStripeEvent(webhookEvent({ eventId, orderId: order.order.id, sessionId, subscriptionRef, periodStart, periodEnd }));
    assert.equal(result.duplicate, true, "a later redelivery must still be a duplicate");
  }
  const after3 = await aggregate();
  assert.equal(after3.stripeEvents.filter((event) => event.id === eventId).length, 1, "redelivery must not record the event again");
  assert.equal(await countScalar("SELECT count(*) FROM product_payment_keys WHERE kind = 'event' AND external_id = $1", [eventId]), 1, "redelivery must not add a payment key");
  assert.equal(after3.subscriptions.filter((item) => item.userId === user.id && item.planId === PLAN_ID).length, 1, "redelivery must not add a subscription");
  const entitlementsAfter = after3.entitlements.filter((item) => item.userId === user.id && item.state === "active");
  assert.equal(entitlementsAfter.length, 1, "redelivery must not add an entitlement");
  assert.equal(entitlementsAfter[0].validTo, periodEnd, "redelivery must not change the entitlement validTo");
});

test("T44 T45 T67: separate PostgreSQL processes retain the actual period and claim one reminder", async () => {
  const store = await loadProductStore();
  await store.persistDataMigrations();
  const user = await seedUser(store);
  const orderId = uniqueId("order"), session = uniqueId("cs"), subscription = uniqueId("sub");
  const start = "2029-01-01T02:00:00.000Z", end = "2029-02-01T02:00:00.000Z";
  const billingPeriod = { interval: "day", intervalCount: 31 } as const;
  await store.editProductData(data => {
    const learner = data.users.find(u => u.id === user.id)!;
    learner.status = "active";
    learner.emailVerifiedAt = start;
    const plan = withPlanAiPoints(data.plans).find(p => p.id === "chinese-humanities-pc-6")!;
    data.orders.push({ id: orderId, userId: user.id, paymentMode: "stripe", kind: "purchase", planId: plan.id, planSnapshot: plan,
      price: { stripePriceId: "price_short", lookupKey: "opaque", termMonths: 6, billingPeriod, currency: "usd", amountMinor: 3900 },
      quoteId: uniqueId("quote"), amountMinor: 3900, currency: "usd", createdAt: start, status: "pending", stripeCheckoutSessionId: session });
  });
  const options = { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true };
  const payment = { mode: "payment-webhook-event", env: paymentEnv({ LG_IO_EVENT_ID: uniqueId("evt"), LG_IO_ORDER: orderId,
    LG_IO_SESSION: session, LG_IO_SUBSCRIPTION: subscription, LG_IO_PERIOD_START: start, LG_IO_PERIOD_END: end }) };
  const paid = await runWorkers([payment, payment], options);
  for (const child of paid) assert.equal(child.exitCode, 0, child.stderr);
  assert.deepEqual(paid.map(child => workerResult<WebhookResult>(child).duplicate).sort(), [false, true]);
  const reminder = { mode: "payment-renewal-reminders", env: paymentEnv({ LG_IO_NOW: "2029-01-02T02:00:00.000Z" }) };
  const runs = await runWorkers([reminder, reminder], options);
  for (const child of runs) assert.equal(child.exitCode, 0, child.stderr);
  const summaries = runs.map(child => workerResult<{ created: number; sends: number }>(child));
  assert.equal(summaries[0].created + summaries[1].created, 1);
  assert.equal(summaries[0].sends + summaries[1].sends, 1);
  const data = await store.readProductData();
  const orders = data.orders.filter(o => o.userId === user.id);
  assert.equal(orders.length, 1);
  assert.deepEqual(orders[0].price?.billingPeriod, billingPeriod);
  assert.equal(orders[0].servicePeriodStart, start);
  assert.equal(orders[0].servicePeriodEnd, end);
  assert.deepEqual(data.subscriptions.filter(s => s.userId === user.id).map(s => [s.validFrom, s.validTo]), [[start, end]]);
  assert.deepEqual(data.entitlements.filter(e => e.userId === user.id).map(e => e.validTo), [end]);
  assert.equal(data.notifications.filter(n => n.userId === user.id && n.templateId === "SUB_RENEWAL_REMINDER_D30").length, 1);
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'orders' AND id = $1 AND payload #>> '{price,billingPeriod,interval}' = 'day' AND payload #>> '{price,billingPeriod,intervalCount}' = '31'", [orderId]), 1);
});

test("distinct webhook and review identities race on the same paid purchase and credit upgrade", async () => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const periodStart = new Date().toISOString(), periodEnd = new Date(Date.now() + 180 * 86400000).toISOString();
  const customerId = uniqueId("cus"), sourceId = uniqueId("sub"), targetId = uniqueId("sub");
  const category = uniqueId("purchase"), upgrade = uniqueId("upgrade");
  for (const upgrading of [false, true]) {
    const orderId = upgrading ? upgrade : category, sessionId = uniqueId("cs"), invoiceId = uniqueId("in");
    const subscriptionId = upgrading ? targetId : sourceId;
    await store.editProductData(data => {
      const source = data.subscriptions.find(sub => sub.stripeSubscriptionId === sourceId);
      if (upgrading) assert.ok(source);
      const planSnapshot = withPlanAiPoints(data.plans).find(plan => plan.id === (upgrading ? "everything-pc-6" : "european-humanities-pc-6"));
      assert.ok(planSnapshot);
      data.orders.push({ id: orderId, userId: user.id, paymentMode: "stripe", kind: upgrading ? "upgrade" : "purchase",
        stripeEnvironment: "UAT",
        planId: planSnapshot.id, planSnapshot, quoteId: uniqueId("quote"),
        amountMinor: upgrading ? 6000 : 3900, currency: "usd", createdAt: periodStart, status: "pending",
        stripeCheckoutSessionId: sessionId, sourceSubscriptionId: source?.id,
        upgradeCredit: upgrading ? { strategy: "new_subscription_credit", sourceOrderId: category, sourceStripeSubscriptionId: sourceId,
          customerId, sourcePriceId: "price_source", sourcePeriodEnd: Date.parse(periodEnd) / 1000, couponId: "coupon39",
          productId: "prod_all", listAmountMinor: 9900, creditMinor: 3900, amountDueMinor: 6000 } : undefined });
    });
    const env = paymentEnv({ STRIPE_SANDBOX: "1", LG_IO_ORDER: orderId, LG_IO_SESSION: sessionId, LG_IO_CUSTOMER: customerId,
      LG_IO_SUBSCRIPTION: subscriptionId, LG_IO_PERIOD_START: periodStart, LG_IO_PERIOD_END: periodEnd,
      LG_IO_PAYMENT_INTENT: uniqueId("pi"), LG_IO_CREDIT_INVOICE: upgrading ? invoiceId : "" });
    const outcomes = await runWorkers([
      { mode: "payment-webhook-event", env: { ...env, LG_IO_EVENT_ID: uniqueId("evt") } },
      { mode: "payment-webhook-event", env: { ...env, LG_IO_EVENT_ID: "order-review:" + orderId } },
    ], { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
    for (const worker of outcomes) assert.equal(worker.exitCode, 0, worker.stderr);
    const data = await store.readProductData();
    assert.equal(data.orders.filter(row => row.id === orderId && row.status === "paid").length, 1);
    assert.equal(data.subscriptions.filter(row => row.stripeSubscriptionId === subscriptionId).length, 1);
    const active = data.entitlements.filter(row => row.userId === user.id && row.state === "active");
    assert.equal(active.length, 1);
    assert.equal(active[0].sourceOrderId, orderId);
    const current = data.subscriptions.filter(row => row.userId === user.id && row.state === "active");
    assert.equal(current.length, 1);
    assert.equal(current[0].id, active[0].subscriptionId);
    assert.equal(current[0].stripeEnvironment, "UAT");
    assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'subscriptions' AND id = $1 AND payload->>'stripeEnvironment' = 'UAT'", [current[0].id]), 1);
    const paid = data.orders.find(row => row.id === active[0].sourceOrderId);
    assert.equal(paid?.planSnapshot?.id, current[0].planId);
    assert.equal(paid?.planSnapshot?.aiPoints, upgrading ? 1500 : 500);
    if (upgrading) {
      assert.equal(data.orders.find(row => row.id === orderId)?.upgradeCancellation?.state, "pending");
      assert.equal(data.notifications.filter(row => row.userId === user.id && row.title === "Upgrade successful").length, 1);
    }
  }
});

test("two processes completing the same demo order return one subscription and one entitlement", async () => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const quote = await store.createQuote(user.id, PLAN_ID, "purchase");
  const demo = await store.createPendingDemoOrder(user.id, quote.quote.id);

  const outcomes = await runWorkers([
    { mode: "payment-complete-demo", env: paymentEnv({ LG_IO_USER: user.id, LG_IO_ORDER: demo.order.id }) },
    { mode: "payment-complete-demo", env: paymentEnv({ LG_IO_USER: user.id, LG_IO_ORDER: demo.order.id }) }
  ], { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
  const results = outcomes.map((outcome) => workerResult<{ orderStatus: string; subscriptionId: string; entitlementId: string; validTo: string }>(outcome));
  assert.equal(results[0].orderStatus, "paid", "the demo order must end paid");
  assert.equal(results[1].orderStatus, "paid", "the demo order must end paid for both processes");
  assert.equal(results[0].subscriptionId, results[1].subscriptionId, "both processes must return the SAME subscription id");
  assert.equal(results[0].entitlementId, results[1].entitlementId, "both processes must return the SAME entitlement id");
  assert.equal(results[0].validTo, results[1].validTo, "both processes must agree on the entitlement validTo");

  const data = await aggregate();
  assert.equal(data.orders.find((item) => item.id === demo.order.id)?.status, "paid", "the aggregate order must be paid");
  assert.equal(data.subscriptions.filter((item) => item.userId === user.id && item.planId === PLAN_ID).length, 1, "the aggregate must hold exactly one subscription");
  assert.equal(data.entitlements.filter((item) => item.userId === user.id && item.state === "active").length, 1, "the aggregate must hold exactly one ACTIVE entitlement");
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'subscriptions' AND payload->>'userId' = $1", [user.id]), 1, "orm_rows mirrors exactly one subscription row");
  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'entitlements' AND payload->>'userId' = $1 AND payload->>'state' = 'active'", [user.id]), 1, "orm_rows mirrors exactly one active entitlement row");
});

test("two processes placing an order from the same quote create one order", async () => {
  const store = await loadProductStore();
  const user = await seedUser(store);
  const quote = await store.createQuote(user.id, PLAN_ID, "purchase");

  const outcomes = await runWorkers([
    { mode: "payment-create-order", env: paymentEnv({ LG_IO_USER: user.id, LG_IO_QUOTE: quote.quote.id }) },
    { mode: "payment-create-order", env: paymentEnv({ LG_IO_USER: user.id, LG_IO_QUOTE: quote.quote.id }) }
  ], { workerFile: PAYMENT_WORKER_FILE, perWorkerCwd: true });
  const results = outcomes.map((outcome) => workerResult<{ orderId: string }>(outcome));
  assert.ok(results[0].orderId, "the first process must return an order id");
  assert.equal(results[0].orderId, results[1].orderId, "both processes must return the SAME order id");

  assert.equal(await countScalar("SELECT count(*) FROM orm_rows WHERE table_name = 'orders' AND payload->>'quoteId' = $1", [quote.quote.id]), 1, "exactly one order row for the quote");
  const data = await aggregate();
  assert.equal(data.orders.filter((item) => item.quoteId === quote.quote.id).length, 1, "the aggregate must hold exactly one order for the quote");
});
