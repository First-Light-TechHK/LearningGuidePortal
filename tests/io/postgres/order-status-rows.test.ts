import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { NextRequest } from "next/server";
import { createRequestStoreForAPI } from "next/dist/server/async-storage/request-store";
import { createWorkStore } from "next/dist/server/async-storage/work-store";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";
import { Client } from "pg";
import { GET } from "@/app/api/my-learning/orders/route";
import type { ProductOrder } from "@/contracts/product";
import { requiredMigrations } from "@/repositories/rowCoverage";
import { persistProductSnapshot, publishProductRows, serializeProductBase } from "@/services/ormRuntime";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { SESSION_COOKIE } from "@/services/productAuth";
import { defaultData } from "@/services/productDefaults";
import { hashToken } from "@/services/productIdentity";
import { requireDatabaseUrl } from "./harness";

const path = "/api/my-learning/orders";
const createdAt = "2025-01-01T00:00:00Z";
const order: ProductOrder = {
  id: "stored-order", userId: "owner", quoteId: "local-quote", planId: "local-plan",
  createdAt, status: "pending", amountMinor: 100, currency: "usd", paymentMode: "stripe",
};
const unrelated = { ...order, id: "unrelated", userId: "peer", quoteId: "local-peer-quote" };

function requestStatus(orderId: string, token?: string) {
  const request = new NextRequest("https://order-status.invalid" + path + "?" + new URLSearchParams({ orderId }), {
    headers: token ? { Cookie: `${SESSION_COOKIE}=${token}` } : undefined,
  });
  const store = createRequestStoreForAPI(request, request.nextUrl, { tags: [], expirationsByCacheKind: new Map() }, undefined, undefined);
  const work = createWorkStore({
    page: path + "/route", buildId: "order-status-test", previouslyRevalidatedTags: [],
    renderOpts: { supportsDynamicResponse: true, experimental: { cacheComponents: false, authInterrupts: false },
      onClose: () => {}, onAfterTaskError: undefined, waitUntil: undefined },
  });
  return workAsyncStorage.run(work, () => workUnitAsyncStorage.run(store, () => GET(request)));
}

async function expectStatus(orderId: string, token: string, status: ProductOrder["status"]) {
  const response = await requestStatus(orderId, token);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("vary"), "Cookie");
  assert.deepEqual(await response.json(), { ok: true, data: { orders: [{ id: orderId, status }] } });
}

async function expectFailure(orderId: string, token: string | undefined, status: number, code: string) {
  const response = await requestStatus(orderId, token);
  assert.equal(response.status, status);
  const result = await response.json();
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  return result;
}

test("learner order status reads the requested stored order and only committed versions", async t => {
  const databaseUrl = requireDatabaseUrl();
  const schema = "status_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
  const control = new Client({ connectionString: databaseUrl, ssl: postgresSsl(databaseUrl) });
  await control.connect();
  const original = process.env;
  process.env = { ...original, DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local" };
  t.after(async () => {
    try { await getPool().end(); }
    finally {
      try { await control.end(); }
      finally { process.env = original; }
    }
  });
  const outbound = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected external request"); });
  const [ownerToken, peerToken] = [randomUUID(), randomUUID()];
  await control.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema}`);
  await ensureSchema();
  const data = defaultData();
  data.dataMigrations = [...requiredMigrations];
  data.users = ["owner", "peer"].map(id => ({
    id, email: id + "@example.test", passwordHash: null, nickname: id, locale: "en-GB",
    role: "student", status: "active", emailVerifiedAt: createdAt, createdAt,
  }));
  data.sessions = [ownerToken, peerToken].map((token, index) => ({
    id: data.users[index].id + "-session", userId: data.users[index].id,
    tokenHash: hashToken(token), createdAt, expiresAt: "2099-01-01T00:00:00Z",
  }));
  data.orders = [order, unrelated];
  await control.query("BEGIN");
  try {
    const complete = await persistProductSnapshot(data, control);
    assert.equal(complete, true);
    await control.query("INSERT INTO app_files(path,storage,content) VALUES ('learning_guide/product.json','db',$1)",
      [serializeProductBase(data, complete)]);
    await publishProductRows(data, control);
    await control.query("COMMIT");
  } catch (error) {
    await control.query("ROLLBACK");
    throw error;
  }
  const ready = await control.query("SELECT ordered_rows, auth_ready FROM product_row_state WHERE singleton");
  assert.deepEqual(ready.rows, [{ ordered_rows: true, auth_ready: true }]);

  const revision = async () => (await control.query(`SELECT table_name, id, xmin::text, md5(payload::text) FROM orm_rows
    UNION ALL SELECT 'file', path, xmin::text, md5(content) FROM app_files
    UNION ALL SELECT 'session', id, xmin::text, md5(to_jsonb(s)::text) FROM auth_sessions s ORDER BY 1,2`)).rows;

  await t.test("the authenticated GET works with app_files locked, including indistinguishable foreign and missing results", async () => {
    const before = await revision();
    await control.query("BEGIN");
    try {
      await control.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
      await expectStatus(order.id, ownerToken, "pending");
      await expectStatus(unrelated.id, peerToken, "pending");
      const foreign = await expectFailure(order.id, peerToken, 404, "not_found");
      assert.deepEqual(await expectFailure("missing", peerToken, 404, "not_found"), foreign);
      await expectFailure(order.id, undefined, 401, "unauthenticated");
      await expectFailure(order.id, "unrecognized-fixture-session", 401, "unauthenticated");
      await expectFailure("bad/id", ownerToken, 400, "invalid_request");
    } finally {
      await control.query("ROLLBACK");
    }
    assert.deepEqual(await revision(), before);
  });

  await t.test("ownership and status move together on commit, and a rolled-back status stays invisible", async () => {
    await control.query("BEGIN");
    try {
      const update = await control.query(`UPDATE orm_rows SET payload=payload || '{"status":"paid","userId":"peer"}'
        WHERE table_name='orders' AND id=$1`, [order.id]);
      assert.equal(update.rowCount, 1);
      await expectStatus(order.id, ownerToken, "pending");
      await expectFailure(order.id, peerToken, 404, "not_found");
      await control.query("COMMIT");
    } catch (error) {
      await control.query("ROLLBACK");
      throw error;
    }
    const stored = await control.query("SELECT payload FROM orm_rows WHERE table_name='orders' AND id=$1", [order.id]);
    assert.deepEqual(stored.rows, [{ payload: { ...order, status: "paid", userId: "peer" } }]);
    const committed = await revision();
    await expectFailure(order.id, ownerToken, 404, "not_found");
    await expectStatus(order.id, peerToken, "paid");
    await control.query("BEGIN");
    try {
      await control.query(`UPDATE orm_rows SET payload=payload || '{"status":"canceled"}'
        WHERE table_name='orders' AND id=$1`, [order.id]);
      await expectStatus(order.id, peerToken, "paid");
    } finally {
      await control.query("ROLLBACK");
    }
    await expectStatus(order.id, peerToken, "paid");
    await expectStatus(unrelated.id, peerToken, "pending");
    assert.deepEqual(await revision(), committed);
  });

  await t.test("an authoritative order document still takes precedence over certified rows", async () => {
    await control.query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:orders','orders','[]'::jsonb)");
    const before = await revision();
    await expectFailure(order.id, ownerToken, 404, "not_found");
    await expectFailure(order.id, peerToken, 404, "not_found");
    await expectFailure(unrelated.id, peerToken, 404, "not_found");
    assert.deepEqual(await revision(), before);
  });
  assert.equal(outbound.mock.callCount(), 0);
});
