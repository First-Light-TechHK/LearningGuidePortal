import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";

// The only provider stand-ins are Stripe network reads. Use the real SDK to
// sign the webhook and the actual routes, transaction and report projection.
test("signed Checkout and reporting share one durable, replay-safe PostgreSQL receipt", async t => {
  const previous = process.env;
  const database = previous.DATABASE_URL;
  assert.ok(database, "Set DATABASE_URL to a disposable PostgreSQL database");
  const schema = "reporting_receipt_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: database, ssl: postgresSsl(database) });
  await control.connect();
  t.after(async () => {
    process.env = previous;
    try { await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
    finally { await control.end(); }
  });
  await control.query(`CREATE SCHEMA ${schema}`);
  const url = new URL(database);
  url.searchParams.set("options", `-c search_path=${schema}`);
  const secret = "whsec_" + randomUUID();
  // An explicit allowlist prevents any local reporting configuration from
  // silently satisfying this test. Only normal Stripe and service auth apply.
  process.env = {
    DATABASE_URL: url.toString(), DATABASE_SSL: previous.DATABASE_SSL, DATABASE_CA_FILE: previous.DATABASE_CA_FILE,
    NODE_ENV: "test", APP_ENV: "SIT", STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "reporting-test-unused",
    PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_" + randomUUID(),
    STRIPE_WEBHOOK_SECRET: secret, PORTAL_STUDENTS_TOKEN: randomUUID(),
  };
  const pool = getPool();
  try {
    assert.equal((await pool.query("SELECT current_schema() AS name")).rows[0].name, schema);
    await ensureSchema();
    await pool.query(readFileSync("db/migrations/009_product_payment_keys.sql", "utf8"));
    const { editProductData, readProductData } = await import("@/repositories/productRepository");
    const { getStripe } = await import("@/services/stripeClient");
    const { POST } = await import("@/app/api/payment/webhook/route");
    const { GET } = await import("@/app/api/integration/reporting/orders/route");
    const stripe = getStripe();
    const paid = Math.floor(Date.now() / 1000) - 120;
    // First deliver during the 60-second test term. Advance across its
    // boundary only for the renewal, including when CI is slow.
    t.mock.timers.enable({ apis: ["Date"], now: (paid + 30) * 1000 });
    const paidAt = new Date(paid * 1000).toISOString();
    const price = { id: "price_receipt" };
    const amount = 4900;
    const metadata = { app: "learning_guide", userId: "receipt-user", orderId: "receipt-sale",
      quoteId: "receipt-quote", planId: "epicureanism-pc-6" };
    const common = { customer: "cus_receipt", livemode: false, currency: "usd" };
    const subscription = { ...common, id: "sub_receipt", metadata, status: "active",
      items: { data: [{ price, current_period_start: paid, current_period_end: paid + 60 }] } };
    const settlement = { ...common, status: "paid", amount_paid: amount, status_transitions: { paid_at: paid } };
    const invoice = { ...settlement, id: "in_receipt", subscription: subscription.id, billing_reason: "subscription_create",
      lines: { has_more: false, data: [{ pricing: { price_details: { price: price.id } },
        period: { start: paid, end: paid + 60 } }] } };
    const intent = { ...common, id: "pi_receipt", status: "succeeded", amount_received: amount };
    const session = { ...common, id: "cs_test_receipt", metadata, subscription, invoice: invoice.id,
      status: "complete", mode: "subscription", payment_status: "paid", amount_total: amount,
      line_items: { has_more: false, data: [{ quantity: 1, price }] } };
    Object.assign(stripe.checkout.sessions, { retrieve: async () => session });
    Object.assign(stripe.invoices, { retrieve: async () => invoice });
    Object.assign(stripe.invoicePayments, { list: async () => ({ has_more: false, data: [
      { ...settlement, invoice: invoice.id, payment: { type: "payment_intent", payment_intent: intent.id } },
    ] }) });
    Object.assign(stripe.paymentIntents, { retrieve: async () => intent });

    await editProductData(data => {
      data.users.push({ id: metadata.userId, email: "receipt@example.test", nickname: "Receipt", passwordHash: null,
        locale: "en-GB", role: "student", status: "active", emailVerifiedAt: paidAt, createdAt: paidAt });
      data.orders.push({ id: metadata.orderId, userId: metadata.userId, planId: metadata.planId, quoteId: metadata.quoteId,
        paymentMode: "stripe", kind: "purchase", status: "pending", amountMinor: amount, currency: "usd",
        price: { stripePriceId: price.id, amountMinor: amount, currency: "usd", lookupKey: "receipt", termMonths: 6 },
        stripeCheckoutSessionId: session.id, createdAt: paidAt });
    });
    const payload = JSON.stringify({ id: "evt_receipt", type: "checkout.session.completed", created: paid + 30,
      object: "event", livemode: false, data: { object: session } });
    const deliver = () => POST(new Request("https://portal.example/api/payment/webhook", {
      method: "POST", body: payload, headers: { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload, secret }) },
    }));
    const report = () => GET(new Request("https://portal.example/api/integration/reporting/orders?period=7&window=through-today&evidence=verified", {
      headers: { authorization: "Bearer " + process.env.PORTAL_STUDENTS_TOKEN },
    }));
    async function verifyTotals(verified: number, unverified: number) {
      const response = await report();
      assert.equal(response.status, 200);
      const summary = await response.json();
      assert.equal(summary.evidence.mode, "test");
      assert.equal(summary.recordedOrders, verified);
      assert.equal(summary.recordedAmountMinor, verified * amount);
      assert.equal(summary.evidence.unverifiedOrders, unverified);
      assert.doesNotMatch(JSON.stringify(summary), /verificationConfigured|paymentEvidence|pi_receipt|receipt-user/);
    }

    // Reject the receipt itself, then reject a later ORM write after the
    // receipt and aggregate inserts. Neither failure may consume the event.
    for (const [table, check] of [
      ["stripe_payment_receipts", "false"],
      ["orm_rows", "table_name <> 'orders' OR payload->>'status' <> 'paid'"],
    ]) {
      await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT reject_write CHECK (${check})`);
      const rejected = await deliver();
      assert.equal(rejected.status, 500);
      assert.equal((await rejected.json()).code, "payment_sync_failed");
      const pending = await readProductData();
      assert.equal(pending.orders[0].status, "pending");
      assert.equal(pending.orders[0].paidAt, undefined);
      assert.equal(pending.stripeEvents.length + pending.entitlements.length + pending.subscriptions.length, 0);
      assert.equal((await pool.query("SELECT 1 FROM stripe_payment_receipts")).rowCount, 0);
      assert.equal((await pool.query("SELECT 1 FROM product_payment_keys WHERE kind='event'")).rowCount, 0);
      await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT reject_write`);
    }
    assert.equal((await deliver()).status, 200);
    const receipts = await pool.query(`SELECT r.*, r.xmin = f.xmin AS same_transaction
      FROM stripe_payment_receipts r CROSS JOIN app_files f WHERE f.path='learning_guide/product.json'`);
    assert.equal(receipts.rowCount, 1);
    const row = receipts.rows[0];
    assert.equal(row.same_transaction, true);
    assert.equal(row.environment, "SIT");
    assert.equal(row.order_id, metadata.orderId);
    assert.equal(row.user_id, metadata.userId);
    assert.equal(row.kind, "purchase");
    assert.equal(row.payment_intent_id, intent.id);
    assert.equal(row.live, false);
    assert.equal(Number(row.amount_minor), amount);
    assert.equal(row.currency, "usd");
    assert.equal(row.paid_at.toISOString(), paidAt);
    await verifyTotals(1, 0);

    const replay = await deliver();
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).duplicate, true);
    const saved = await readProductData();
    assert.equal(saved.orders[0].status, "paid");
    assert.equal(saved.orders[0].stripeLivemode, false);
    assert.equal(saved.orders[0].paidAt, paidAt);
    assert.equal(saved.stripeEvents.length, 1);
    assert.equal(saved.entitlements.length, 1);
    assert.equal(saved.subscriptions.length, 1);
    assert.equal(Date.parse(saved.subscriptions[0].validTo), (paid + 60) * 1000);
    assert.equal((await pool.query("SELECT 1 FROM stripe_payment_receipts")).rowCount, 1);
    await verifyTotals(1, 0);

    // Simulate an import through a normal product save, including copied
    // payment metadata. Neither the DB snapshot nor its ORM overlay is proof.
    await editProductData(data => {
      data.orders.push({ ...structuredClone(data.orders[0]), id: "copy", quoteId: "copy-quote",
        stripeCheckoutSessionId: null, stripeInvoiceId: null });
    });
    await verifyTotals(1, 1);
    await editProductData(data => { data.orders[0].stripeLivemode = true; });
    await verifyTotals(0, 2);
    await editProductData(data => { data.orders[0].stripeLivemode = false; });
    await verifyTotals(1, 1);
    await editProductData(data => { data.orders[0].amountMinor++; });
    await verifyTotals(0, 2);
    await editProductData(data => { data.orders[0].amountMinor = amount; });
    await verifyTotals(1, 1);
    assert.equal((await pool.query("SELECT 1 FROM stripe_payment_receipts")).rowCount, 1);

    await pool.query("ALTER TABLE stripe_payment_receipts RENAME TO unavailable_receipts");
    const unavailable = await report();
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).code, "orders_unavailable");
    await pool.query("ALTER TABLE unavailable_receipts RENAME TO stripe_payment_receipts");
    await verifyTotals(1, 1);

    await t.test("manual refund races a new term and late payment evidence survives rollback and duplicate deliveries", async () => {
      const { confirmBackofficeOrderRefund } = await import("@/services/productStore");
      // Remove only the synthetic import from the earlier reporting assertions.
      await editProductData(data => { data.orders = data.orders.filter(row => row.id !== "copy"); });
      const nextPaid = paid + 60;
      t.mock.timers.setTime((nextPaid + 30) * 1000);
      const renewal = { ...invoice, id: "in_new_term", billing_reason: "subscription_cycle",
        status_transitions: { paid_at: nextPaid }, lines: { has_more: false, data: [
          { ...invoice.lines.data[0], period: { start: nextPaid, end: nextPaid + 180 * 86400 } },
        ] } };
      const nextIntent = { ...intent, id: "pi_new_term" };
      let visible = false;
      Object.assign(stripe.checkout.sessions, { list: async () => { throw new Error("Checkout offline"); } });
      Object.assign(stripe.subscriptions, { retrieve: async () => subscription });
      Object.assign(stripe.invoices, { retrieve: async (id: string) => id === renewal.id ? renewal : invoice });
      Object.assign(stripe.invoicePayments, { list: async ({ invoice: id }: { invoice: string }) => {
        const next = id === renewal.id;
        const payment = { type: "payment_intent", payment_intent: next ? nextIntent : intent };
        return { has_more: false, data: next && !visible ? [] : [
          { ...settlement, invoice: id, payment, status_transitions: (next ? renewal : invoice).status_transitions },
        ] };
      } });
      function sendInvoice(id: string, object = renewal) {
        const body = JSON.stringify({ id, type: "invoice.paid", object: "event", created: object.status_transitions.paid_at,
          livemode: false, data: { object } });
        return POST(new Request("https://portal.example/api/payment/webhook", { method: "POST", body,
          headers: { "stripe-signature": stripe.webhooks.generateTestHeaderString({ payload: body, secret }) } }));
      }
      const [first] = await Promise.all([sendInvoice("evt_next"), confirmBackofficeOrderRefund(metadata.orderId, "test")]);
      assert.equal(first.status, 200);
      const initial = await readProductData();
      const newOrder = initial.orders.find(row => row.stripeInvoiceId === renewal.id);
      assert.ok(newOrder && !newOrder.stripePaymentIntentId && !newOrder.paymentEvidence);
      assert.equal(initial.orders.find(row => row.id === metadata.orderId)?.status, "refunded");
      assert.deepEqual(initial.entitlements.filter(row => row.state === "active").map(row => row.sourceOrderId), [newOrder.id]);
      await verifyTotals(1, 1);

      visible = true;
      await pool.query("ALTER TABLE stripe_payment_receipts ADD CONSTRAINT reject_late CHECK (payment_intent_id <> 'pi_new_term')");
      assert.equal((await sendInvoice("evt_enrich")).status, 500);
      const reverted = await readProductData();
      assert.ok(!reverted.orders.find(row => row.id === newOrder.id)?.stripePaymentIntentId);
      assert.ok(!reverted.stripeEvents.some(row => row.id === "evt_enrich"));
      await pool.query("ALTER TABLE stripe_payment_receipts DROP CONSTRAINT reject_late");

      const replies = await Promise.all([sendInvoice("evt_enrich"), sendInvoice("evt_next"),
        sendInvoice("evt_next_copy"), sendInvoice("evt_late_first", invoice), deliver()]);
      assert.deepEqual(replies.map(result => result.status), [200, 200, 200, 200, 200]);
      const final = await readProductData();
      assert.equal(final.orders.length, 2);
      assert.equal(final.orders.find(row => row.id === metadata.orderId)?.status, "refunded");
      assert.equal(final.orders.find(row => row.id === newOrder.id)?.stripePaymentIntentId, nextIntent.id);
      assert.equal(final.stripeEvents.filter(row => row.id === "evt_next").length, 1);
      assert.deepEqual(final.entitlements, initial.entitlements);
      assert.deepEqual(final.subscriptions, initial.subscriptions);
      assert.equal(final.notifications.length, initial.notifications.length);
      assert.equal((await pool.query("SELECT 1 FROM stripe_payment_receipts")).rowCount, 2);
      await verifyTotals(2, 0);
    });
  } finally {
    await pool.end();
  }
});
