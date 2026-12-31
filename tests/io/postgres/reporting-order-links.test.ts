import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "pg";
import type { ProductOrder } from "@/contracts/product";
import { legacyFacts } from "@/modules/reporting/projection";
import { editProductData } from "@/repositories/productRepository";
import { readOrderLinks } from "@/repositories/reportingOrderLinks";
import { readOrderReportFacts } from "@/repositories/reportingRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";

test("order reconciliation retains earlier refund links without widening the gross report", {
  skip: process.env.REPORTING_TEST_PG !== "1",
}, async t => {
  const connectionString = process.env.DATABASE_URL;
  assert.ok(connectionString);
  const schema = "report_links_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString, ssl: postgresSsl(connectionString) });
  await client.connect();
  await client.query("CREATE SCHEMA " + schema);
  const url = new URL(connectionString);
  url.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = url.toString();
  process.env.STORAGE_BACKEND = "postgres";
  process.env.DATA_S3_BUCKET = "report-links-unused";
  t.after(async () => {
    try {
      await getPool().end();
      await client.query("DROP SCHEMA " + schema + " CASCADE");
    } finally { await client.end(); }
  });
  await ensureSchema();
  await query(await readFile("db/migrations/009_product_payment_keys.sql", "utf8"));
  const start = Date.parse("2026-12-31T16:00:00Z");
  const period = { start, end: start + 1000, intentIds: [], chargeIds: [] };
  const scope = { ...period, intentIds: ["intent"], chargeIds: ["charge", "conflicting-charge"], invoiceIds: ["invoice"], checkoutIds: ["checkout"] };
  const old = "2026-09-03T03:00:00Z";
  const order = (id: string, values: Partial<ProductOrder> = {}): ProductOrder => ({
    id, status: "paid", paymentMode: "stripe", kind: "purchase", currency: "usd", amountMinor: 200,
    userId: "not-for-reports", planId: "plan", quoteId: "quote-" + id, createdAt: old, paidAt: old, ...values,
  });
  const orders = [
    order("current", { paidAt: "2027-01-01T00:00:00+08:00", stripeEnvironment: "DEV", stripePaymentIntentId: "new" }),
    order("later", { paidAt: new Date(period.end).toISOString() }),
    order("stale"), order("unknown", { paidAt: undefined }), order("zero", { amountMinor: 0 }),
    order("demo", { paymentMode: "demo", status: "refunded" }),
    order("partial", { refundedAmountMinor: 25 }), order("full", { status: "refunded" }),
    order("confirmed", { refundConfirmedAt: old }),
    order("pending", { refundOperation: {
      id: "operation", startedAt: old, leaseUntil: old, chargeId: "pending-charge", subscriptionId: "private",
      grantIds: ["private"], stopRenewal: true,
    } }),
    order("intent", { stripePaymentIntentId: "intent" }),
    order("case", { stripePaymentIntentId: "Intent" }),
    order("charge", { stripeRefundChargeId: "charge" }),
    order("mismatch", { status: "failed", stripeRefundChargeId: "conflicting-charge" }),
    order("foreign", { paidAt: new Date(period.start).toISOString() }),
    order("invoice", { stripeInvoiceId: "invoice" }),
    order("checkout", { stripeCheckoutSessionId: "checkout" }),
  ];
  const fixture = async (doc: unknown) => {
    const text = JSON.stringify(doc);
    await query(`INSERT INTO app_files(path,storage,content,byte_size) VALUES ($1,'db',$2,$3)
      ON CONFLICT (path) DO UPDATE SET content=excluded.content,byte_size=excluded.byte_size`,
      ["learning_guide/product.json", text, Buffer.byteLength(text)]);
  };
  const snapshot = { version: 1, users: [], courses: [], sessions: [],
    orders: orders.map(row => row.id === "foreign" ? { ...row, currency: "HKD" } : row) };
  const check = async () => {
    const links = await readOrderLinks(scope);
    const expected = ["current", "unknown", "partial", "full", "confirmed", "pending", "charge"];
    assert.deepEqual((await readOrderLinks(period)).map(row => row.id).sort(), [...expected].sort());
    assert.deepEqual(links.map(row => row.id).sort(), [...expected, "intent", "invoice", "checkout", "mismatch"].sort());
    assert.equal(links.find(row => row.id === "current")?.stripeEnvironment, "DEV");
    assert.equal(links.find(row => row.id === "invoice")?.stripeInvoiceId, "invoice");
    assert.equal(links.find(row => row.id === "checkout")?.stripeCheckoutSessionId, "checkout");
    assert.equal(links.find(row => row.id === "partial")?.refundedAmountMinor, 25);
    assert.doesNotMatch(JSON.stringify(links), /userId|quoteId|planId|refundOperation|refundConfirmedAt|private/);
    const gross = await readOrderReportFacts({ ...period, currency: "USD", knownCurrencies: ["USD"] });
    assert.ok(gross.some(item => item.id === "current"));
    assert.doesNotMatch(JSON.stringify(gross), /stripe[A-Z]|refundedAmountMinor|refundOperation|userId|private/);
  };

  await assert.rejects(readOrderLinks(scope), /unavailable/i);
  await fixture(snapshot);
  await check();
  const legacy = legacyFacts("orderLinks", snapshot, false);
  assert.equal(legacy.find(row => row.id === "pending")?.refundOperation, true);
  assert.doesNotMatch(JSON.stringify(legacy), /grantIds|userId|private/);
  // A legacy overlay moves an order out of the window and clears its old intent.
  await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('orders','current',$1::jsonb)",
    [JSON.stringify(order("current"))]);
  assert.equal((await readOrderLinks(scope)).some(row => row.id === "current"), false);
  await query("DELETE FROM orm_rows WHERE table_name='orders' AND id='current'");

  await fixture(defaultData());
  await editProductData(data => { data.orders = orders; });
  await query("UPDATE orm_rows SET payload=jsonb_set(payload, '{currency}', to_jsonb('HKD'::text)) WHERE table_name='orders' AND id='foreign'");
  await client.query("BEGIN");
  try {
    await client.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
    await check();
  } finally { await client.query("ROLLBACK"); }
  await assert.rejects(readOrderLinks(scope, AbortSignal.abort()), { name: "AbortError" });
});
