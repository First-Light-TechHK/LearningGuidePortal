// Explicit lab entry point. Requires an isolated, pre-provisioned quote fixture.
import { after, before, beforeEach, mock, test } from "node:test";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { channel } from "node:diagnostics_channel";
import { Client } from "pg";
import { ensureSchema, getPool } from "../../../services/persistence/db";
import { quoteDeltaLab } from "../../../repositories/quoteDeltaRepository";
import { exportProductSnapshot, restoreProductSnapshot } from "../../../repositories/productSnapshotBackup";
import { readPersistedProductSnapshot, withProductSnapshot, readStoredProduct } from "../../../repositories/productRepository";
import { closePool, resetProductFixture } from "./harness";
import { getStripe } from "../../../services/stripeClient";
import * as store from "../../../services/productStore";
import { purchasePreview } from "../../helpers/purchasePreview";

const plan = "chinese-humanities-pc-6";
const origin = "https://payment.example.test";
const diagnostics: unknown[] = [];
const events = channel("learningguide.payment.quoteStorage");
const record = (item: unknown) => diagnostics.push(item);
let userId: string;
let amount = 23456;
let currency = "usd";
const sql = (text: string, args?: unknown[]) => getPool().query(text, args);
const create = (id = userId) => store.createQuote(id, plan);
const reserve = (id: string) => store.createPreparedStripePurchaseOrder(userId, id, origin, "en-GB");
const state = async () => (await sql("SELECT *, (SELECT count(*)::int FROM product_quote_deltas) AS n FROM product_quote_state")).rows[0];
const file = async () => (await sql("SELECT content FROM app_files WHERE path='learning_guide/product.json'")).rows[0].content;

before(async () => {
  assert(quoteDeltaLab());
  Object.assign(process.env, { STORAGE_BACKEND: "postgresql", DATA_S3_BUCKET: "lg-io-bucket",
    APP_ENV: "DEV", PAYMENT_MODE: "stripe", STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fake_only",
    STRIPE_WEBHOOK_SECRET: "whsec_fake_payment_test_only", NEXT_PUBLIC_APP_URL: origin,
    STRIPE_PRICE_CATE_CHINESE_HUMAN_SIX_MONTHS: "price_mock" });
  const guard = await sql(`SELECT FROM product_quote_state WHERE current_database() ~ '^lgqa_quote_[a-z0-9]+$'
    AND inet_server_addr()='127.0.0.1'::inet AND current_setting('data_directory')='/var/lib/postgresql/data'`);
  assert.equal(guard.rowCount, 1);
  await ensureSchema();
  await sql(readFileSync("db/migrations/009_product_payment_keys.sql", "utf8"));
  mock.method(getStripe().prices, "retrieve", async () => ({ id: "price_mock", active: true, type: "recurring",
    currency, unit_amount: amount, billing_scheme: "per_unit", livemode: false,
    recurring: { interval: "month", interval_count: 6, usage_type: "licensed" } }));
  mock.method(getStripe().invoices, "createPreview", async () => purchasePreview("price_mock", amount));
  events.subscribe(record);
});
after(async () => { events.unsubscribe(record); mock.restoreAll(); await closePool(); });

async function empty() {
  await sql("TRUNCATE product_quote_deltas, product_quote_state; INSERT INTO product_quote_state DEFAULT VALUES");
  await resetProductFixture();
}
beforeEach(async () => {
  await empty();
  amount = 23456;
  currency = "usd";
  const { user } = await store.registerUserAttempt({ email: "actor@local.example.test", nickname: "中文·测试", password: randomUUID() + "!a8A" });
  userId = user.id;
  await store.editProductData(data => {
    data.plans.find(p => p.id === plan)!.amountMinor = amount;
    data.users.push({ ...user, id: "person2", email: "second@local.example.test" });
  });
  diagnostics.length = 0;
});

test("immediate visibility, newest first, no premature payment key, reserve once", async () => {
  const base = await file();
  const a = await create();
  const b = await create();
  assert.equal((await state()).n, 2, JSON.stringify(diagnostics));
  assert.equal(await file(), base);
  assert.equal((await sql("SELECT FROM product_payment_keys")).rowCount, 0);
  const quotes = [b.quote, a.quote];
  assert.equal(a.quote.stripeSubscriptionPreview?.periodEnd, 1807574400);
  assert.deepEqual((await store.readProductData()).quotes, quotes);
  assert.deepEqual((await readPersistedProductSnapshot()).quotes, quotes);
  const first = await reserve(b.quote.id);
  assert.equal((await reserve(b.quote.id)).order.id, first.order.id);
  assert.equal((await state()).n, 0);
  assert.deepEqual(JSON.parse(await file()).quotes, quotes);
  assert.equal((await sql("SELECT FROM orm_rows WHERE table_name='quotes'")).rowCount, 2);
  assert.equal((await sql("SELECT FROM product_payment_keys WHERE kind='quote'")).rowCount, 1);
});

test("export with pending quotes, reject nonempty restore, roundtrip into empty fixture", async () => {
  await create();
  await create("person2");
  const saved = await exportProductSnapshot();
  assert.equal(saved.quotes.length, 2);
  assert.equal((await state()).n, 2);
  await assert.rejects(restoreProductSnapshot(saved), /not empty/);
  await empty();
  await restoreProductSnapshot(saved);
  assert.deepEqual(await exportProductSnapshot(), saved);
  assert.equal((await state()).n, 0);
});

test("a repeatable reader never mixes a prior base and a later checkpoint", async () => {
  const { quote } = await create();
  await withProductSnapshot(async read => {
    const previous = await readStoredProduct(read);
    await reserve(quote.id);
    assert.deepEqual(await readStoredProduct(read), previous);
  });
  assert.equal((await store.readProductData()).orders[0].quoteId, quote.id);
});

test("changing price, trial, currency rejection and an unrelated writer", async () => {
  const a = await create();
  assert.equal((await state()).n, 1);
  amount++;
  const b = await create();
  assert.equal((await state()).n, 0);
  assert.equal(JSON.parse(await file()).plans.find((p: { id: string }) => p.id === plan).amountMinor, amount);
  assert.equal((await create()).quote.amountMinor, amount);
  assert.equal((await state()).n, 1);
  currency = "eur";
  await assert.rejects(create());
  assert.equal((await state()).n, 1);
  currency = "usd";
  const trial = await store.createQuote(userId, plan, "trial");
  assert.equal(trial.quote.amountMinor, 0);
  assert.equal((await state()).n, 0);
  await create();
  await store.editProductData(d => { d.users[0].nickname = "新名字"; });
  const result = await store.readProductData();
  assert.equal(result.users[0].nickname, "新名字");
  assert.deepEqual(result.quotes.slice(-2), [b.quote, a.quote]);
  assert.equal((await state()).n, 0);
});

test("reject altered pending quotes and stale saves", async () => {
  await create();
  await create();
  for (const change of ["expiry", "order", "missing", "owner", "price", "duplicate"]) {
    await assert.rejects(store.editProductData(d => {
      if (change === "expiry") d.quotes[0].expiresAt = new Date(Date.now() + 3600000).toISOString();
      if (change === "order") d.quotes.reverse();
      if (change === "missing") d.quotes.pop();
      if (change === "owner") d.quotes[0].userId = "someone";
      if (change === "price") d.quotes[0].amountMinor++;
      if (change === "duplicate") d.quotes.push(d.quotes[0]);
    }), /payment_unavailable/);
    assert.equal((await state()).n, 2);
  }
});

test("missing, reordered or conflicting records block reads and all full writes", async () => {
  await create();
  await create();
  const base = await file();
  const client = await getPool().connect();
  try {
    for (const invalid of [
      "DELETE FROM product_quote_deltas WHERE sequence_no=1",
      "DELETE FROM product_quote_deltas",
      "DELETE FROM product_quote_state",
      "UPDATE product_quote_deltas SET sequence_no=3 WHERE sequence_no=2",
      "UPDATE product_quote_state SET head_digest=repeat('0',64)",
      "INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:quotes','quotes','[]')",
      "INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:orders','orders','[]')",
      "INSERT INTO orm_rows(table_name,id,payload) SELECT 'quotes',quote_id,payload::jsonb FROM product_quote_deltas",
      "INSERT INTO product_payment_keys SELECT 'quote',quote_id,'orphan' FROM product_quote_deltas",
      "UPDATE app_files SET content=content WHERE path='learning_guide/product.json'",
      "DELETE FROM app_files WHERE path='learning_guide/product.json'",
    ]) {
      await client.query("BEGIN");
      try {
        await client.query(invalid);
        await assert.rejects(readStoredProduct((text, values) => client.query(text, values), true), /payment_unavailable|required/);
      } finally { await client.query("ROLLBACK"); }
    }
  } finally { client.release(); }
  await sql("DELETE FROM product_quote_deltas WHERE sequence_no=1");
  await assert.rejects(store.editProductData(() => true), /payment_unavailable/);
  await assert.rejects(create(), /payment_unavailable/);
  assert.equal(await file(), base);
});

test("SQL failure, uncertain COMMIT and checkpoint failure do not replay a mutator", async t => {
  const query = Client.prototype.query;
  let fail = "";
  let hits = 0;
  const hook = t.mock.method(Client.prototype, "query", function (this: Client, ...args: unknown[]) {
    const text = String(args[0]);
    if (fail && (fail === "COMMIT" ? text === "COMMIT" : text.includes(fail))) {
      hits++;
      if (fail === "COMMIT") return Promise.resolve(Reflect.apply(query, this, args)).then(() => { throw new Error("unknown commit"); });
      return Promise.reject(new Error("injected failure"));
    }
    return Reflect.apply(query, this, args);
  });
  try {
    for (fail of ["UPDATE product_quote_state SET published_sequence", "INSERT INTO product_quote_deltas"]) {
      hits = 0;
      await assert.rejects(create(), /injected failure/);
      assert.equal(hits, 1);
      assert.equal((await state()).n, 0);
    }
    fail = "COMMIT";
    hits = 0;
    await assert.rejects(create(), /unknown commit/);
    fail = "";
    assert.equal(hits, 1);
    assert.equal((await state()).n, 1);
    const { quotes } = await store.readProductData();
    const base = await file();
    for (fail of ["INSERT INTO app_files(", "DELETE FROM product_quote_deltas"]) {
      hits = 0;
      await assert.rejects(reserve(quotes[0].id), /injected failure/);
      assert.equal(hits, 1);
      assert.equal((await state()).n, 1);
      assert.equal(await file(), base);
      assert.equal((await sql("SELECT FROM product_payment_keys")).rowCount, 0);
      assert.equal((await sql("SELECT FROM orm_rows WHERE table_name IN ('quotes','orders')")).rowCount, 0);
    }
  } finally { hook.mock.restore(); }
});

test("binding confirmation includes uncheckpointed history for the correct account", async () => {
  const { bindingConfirmation } = await import("../../../repositories/emailBindingRepository");
  const digest = randomUUID();
  await store.editProductData(d => {
    d.emailBindingTokens.push({ id: randomUUID(), tokenHash: digest, userId: "person2", email: "actor@local.example.test",
      accountId: "test-account", targetUserId: userId, usedAt: null, deliveryPending: false,
      expiresAt: new Date(Date.now() + 60000).toISOString(), createdAt: new Date().toISOString() });
  });
  async function history(expected: boolean) {
    const stop = new Error("history probe");
    await assert.rejects(bindingConfirmation(digest, undefined, async (_data, _token, hasHistory) => {
      assert.equal(await hasHistory("person2"), expected);
      throw stop;
    }), error => error === stop);
  }
  await history(false);
  await create("person2");
  assert.equal((await state()).n, 1);
  await history(true);
});

test("an overlay gap, uncertified state or a missing payment key requires a full checkpoint", async () => {
  const { quote } = await create();
  await reserve(quote.id);
  await sql("DELETE FROM product_payment_keys WHERE kind='quote'");
  await create("person2");
  assert.equal((await state()).n, 0);
  assert.equal((await sql("SELECT FROM product_payment_keys WHERE kind='quote'")).rowCount, 1);
  await sql("DELETE FROM orm_rows WHERE table_name='orders'");
  await create("person2");
  assert.equal((await state()).n, 0);
  assert.equal((await sql("SELECT FROM orm_rows WHERE table_name='orders'")).rowCount, 1);
  await sql("UPDATE product_row_state SET ordered_rows=false");
  await create("person2");
  assert.equal((await state()).n, 0);
  await sql("UPDATE product_payment_keys SET owner_id='wrong' WHERE kind='quote'");
  const prior = await file();
  await assert.rejects(create("person2"), /Duplicate payment identity/);
  assert.equal(await file(), prior);
});

test("an old quotes document cannot hide newly published quotes", async () => {
  const prior = await file();
  await sql("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:quotes','quotes','[]')");
  await assert.rejects(create(), /payment_unavailable/);
  assert.equal(await file(), prior);
  assert.equal((await state()).n, 0);
  assert.equal((await sql("SELECT FROM orm_rows WHERE table_name='doc:quotes'")).rowCount, 1);
});
