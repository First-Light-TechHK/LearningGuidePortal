import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const cwd = process.cwd();
let directory: string, file: string;
let post: typeof import("../../app/api/payment/webhook/route").POST;
let stripe: ReturnType<typeof import("../../services/stripeClient").getStripe>;
const receivers = ["LOCAL", "DEV", "SIT", "UAT", "SANDBOX"];
function receiveAt(receiver: string) {
  Object.assign(process.env, { APP_ENV: receiver === "LOCAL" ? "DEV" : receiver, STORAGE_BACKEND: receiver === "DEV" ? "fs" : "local",
    STRIPE_WEBHOOK_SECRET: "whsec_fixture_" + receiver });
}
function checkout(environment: string) {
  return { id: "cs_" + environment, status: "expired", mode: "subscription", livemode: false,
    metadata: { app: "learning_guide", environment, orderId: "order_" + environment, quoteId: "q", userId: "user", planId: "plan" } };
}
async function send(type: string, object: object, live = false, secret = process.env.STRIPE_WEBHOOK_SECRET!) {
  const payload = JSON.stringify({ id: "evt_" + type + "_" + (object as { id: string }).id, type, object: "event", livemode: live, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return post(new Request("http://localhost/api/payment/webhook", { method: "POST", body: payload, headers: { "stripe-signature": signature } }));
}
before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-webhook-"));
  process.chdir(directory);
  receiveAt("LOCAL");
  Object.assign(process.env, { STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_test_fixture" });
  stripe = (await import("../../services/stripeClient")).getStripe();
  post = (await import("../../app/api/payment/webhook/route")).POST;
  file = path.join(directory, "data", "knowledge_system", "learning_guide", "product.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(await (await import("../../services/productStore")).readProductData()));
  Object.assign(stripe.checkout.sessions, { retrieve: async (id: string) => checkout(id.slice(3)) });
});
after(async () => {
  process.chdir(cwd);
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function captureLogs(t: import("node:test").TestContext) {
  const logs: Record<string, unknown>[] = [];
  t.mock.method(console, "info", (message: string) => {
    if (typeof message === "string" && message.startsWith("{")) {
      const entry = JSON.parse(message);
      if (entry.type === "payment.webhook") logs.push(entry);
    }
  });
  return logs;
}

test("signed Checkout delivery across five receivers only updates the owning order", async t => {
  const logs = captureLogs(t);
  const data = JSON.parse(await readFile(file, "utf8"));
  for (const receiver of receivers) {
    receiveAt(receiver);
    const own = checkout(receiver);
    data.orders = [{ id: own.metadata.orderId, paymentMode: "stripe", stripeCheckoutSessionId: own.id, stripeEnvironment: receiver,
      userId: "user", quoteId: "q", planId: "plan", status: "pending", kind: "purchase" }];
    await writeFile(file, JSON.stringify(data));
    for (const source of receivers) {
      const before = await readFile(file, "utf8");
      const response = await send("checkout.session.expired", checkout(source));
      assert.equal(response.status, 200, source + " -> " + receiver);
      assert.equal(logs.length, 1);
      const entry = logs.pop()!;
      assert.ok(Number(entry.durationMs) >= 0);
      assert.deepEqual(entry, {
        type: "payment.webhook", eventId: "evt_checkout.session.expired_cs_" + source, eventType: "checkout.session.expired",
        receiverEnvironment: receiver, sourceEnvironment: source, environmentSource: "checkout_metadata",
        decision: source === receiver ? "processed" : "different_environment", httpStatus: 200, errorCode: null, durationMs: entry.durationMs,
      });
      const after = await readFile(file, "utf8");
      if (source !== receiver) {
        assert.deepEqual(await response.json(), { ok: true, ignored: true, reason: "different_environment" });
        assert.equal(after, before);
      } else {
        assert.equal(JSON.parse(after).orders[0].status, "canceled");
        assert.equal(JSON.parse(after).stripeEvents.length, 1);
        assert.equal((await send("checkout.session.expired", checkout(source))).status, 200);
        assert.equal(logs.pop()?.decision, "duplicate");
      }
    }
  }
});

async function expectIgnored(type: string, object: object) {
  const before = await readFile(file, "utf8");
  const response = await send(type, object);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, ignored: true, reason: "different_environment" });
  assert.equal(await readFile(file, "utf8"), before);
}

function historic(origin: string) {
  const meta = { app: "learning_guide", orderId: "old", userId: "olduser", planId: "plan", quoteId: "oldq" };
  return { id: "cs_old", mode: "subscription", metadata: meta,
    success_url: origin + "/en-GB/account/my-learning/subscription?orderId=old",
    cancel_url: origin + "/zh-CN/portal/subscription/confirmation?quoteId=oldq" };
}

test("historical Checkout uses exact return origins, including both DEV aliases", async t => {
  const logs = captureLogs(t);
  const origins = ["http://127.0.0.1:3014", "http://localhost:3014", "http://[::1]:3014", "https://www.ilovelearningguide.com",
    "https://ilovelearningguide.com", "https://sit.ilovelearningguide.com", "https://uat.ilovelearningguide.com", "https://sandbox.ilovelearningguide.com"];
  for (const origin of origins) {
    receiveAt(origin.includes("sit.") ? "DEV" : "SIT");
    await expectIgnored("checkout.session.completed", historic(origin));
    assert.equal(logs.at(-1)?.environmentSource, "checkout_return_url");
  }
  receiveAt("DEV");
  const old = historic("https://uat.ilovelearningguide.com");
  const legacy = { ...old, metadata: { ...old.metadata, app: undefined } };
  await expectIgnored("checkout.session.completed", legacy);
  assert.equal(logs.at(-1)?.sourceEnvironment, "UAT");
  for (const origin of ["https://www.ilovelearningguide.com", "https://ilovelearningguide.com", "https://uat.ilovelearningguide.com.example.org",
    "https://uat.ilovelearningguide.com:8443", "https://user@uat.ilovelearningguide.com", "http://uat.ilovelearningguide.com"]) {
    const session = historic(origin);
    Object.assign(stripe.checkout.sessions, { retrieve: async () => session });
    assert.equal((await send("checkout.session.completed", session)).status, 400);
  }
  assert.equal((await send("checkout.session.completed", { ...old, success_url: old.success_url + "wrong" })).status, 400);
  assert.equal((await send("checkout.session.completed", { ...old, cancel_url: historic("https://sit.ilovelearningguide.com").cancel_url })).status, 400);
});

test("invoice snapshots, subscription, PaymentIntent and refund trace back to the owning sandbox", async () => {
  receiveAt("DEV");
  const old = historic("https://uat.ilovelearningguide.com");
  const metadata = checkout("SIT").metadata;
  const details = { subscription: "sub_other", metadata };
  const invoice = { id: "in_other", parent: { subscription_details: details } };
  await expectIgnored("invoice.paid", invoice);
  await expectIgnored("invoice.payment_failed", { id: "in_other", subscription_details: details });
  await expectIgnored("invoice.voided", { ...invoice, billing_reason: "subscription_update" });
  await expectIgnored("customer.subscription.pending_update_applied", { id: "sub_other", metadata });
  const subscription = { id: "sub_other", metadata: old.metadata };
  Object.assign(stripe.subscriptions, { retrieve: async () => subscription });
  Object.assign(stripe.invoices, { retrieve: async () => ({ id: "in_old", subscription: subscription.id }) });
  Object.assign(stripe.checkout.sessions, { list: async () => ({ data: [old] }), retrieve: async () => old });
  await expectIgnored("checkout.session.completed", { id: old.id, metadata: old.metadata });
  await expectIgnored("invoice.paid", { id: "in_old" });
  await expectIgnored("customer.subscription.deleted", subscription);
  await expectIgnored("payment_intent.processing", { id: "pi_old" });
  await expectIgnored("payment_intent.payment_failed", { id: "pi_old" });
  Object.assign(stripe.charges, { retrieve: async () => ({ id: "ch_old", payment_intent: "pi_old" }) });
  Object.assign(stripe.invoicePayments, { list: async () => ({ data: [{ invoice }] }) });
  await expectIgnored("charge.refunded", { id: "ch_old" });
});

test("invalid signatures, live events, conflicting records, same-environment missing orders and provider errors are not acknowledged", async t => {
  const logs = captureLogs(t);
  receiveAt("DEV");
  const type = "checkout.session.completed", foreign = checkout("UAT");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.orders = [{ id: "bound", stripeCheckoutSessionId: "cs_bound", stripePaymentIntentId: "pi_bound", stripeSubscriptionId: "sub_bound" },
    { id: "copied", stripeEnvironment: "SIT", stripeCheckoutSessionId: "cs_copied" }];
  await writeFile(file, JSON.stringify(data));
  const before = await readFile(file, "utf8");
  assert.equal((await send(type, foreign, false, "whsec_wrong")).status, 400);
  assert.equal(logs[0].eventId, null);
  assert.equal(logs[0].eventType, null);
  assert.equal(logs[0].sourceEnvironment, null);
  assert.equal(logs[0].decision, "invalid_signature");
  assert.equal((await send(type, foreign, true)).status, 400);
  assert.equal((await send(type, checkout("UNKNOWN"))).status, 400);
  assert.equal((await send(type, { ...foreign, id: "cs_bound" })).status, 400);
  assert.equal(logs.at(-1)?.decision, "environment_mismatch");
  assert.equal((await send(type, { ...checkout("DEV"), id: "cs_copied" })).status, 400);
  assert.equal((await send(type, { ...foreign, payment_intent: "pi_bound" })).status, 400);
  assert.equal((await send(type, { ...foreign, subscription: "sub_bound" })).status, 400);
  assert.equal((await send(type, { ...foreign, subscription: { id: "sub_other", metadata: checkout("SIT").metadata } })).status, 400);
  Object.assign(stripe.checkout.sessions, { retrieve: async () => checkout("DEV") });
  assert.equal((await send(type, checkout("DEV"))).status, 400);
  assert.equal(logs.at(-1)?.decision, "invalid_request");
  Object.assign(stripe.checkout.sessions, { retrieve: async () => { throw new Error("offline"); } });
  assert.equal((await send(type, checkout("DEV"))).status, 500);
  assert.equal(logs.at(-1)?.decision, "processing_failed");
  assert.equal(logs.at(-1)?.errorCode, "payment_sync_failed");
  assert.doesNotMatch(JSON.stringify(logs), /offline|whsec_|sk_test_|orderId|userId|signature=/);
  process.env.STRIPE_SANDBOX = "0";
  try { assert.equal((await send(type, foreign)).status, 500); }
  finally { process.env.STRIPE_SANDBOX = "1"; }
  assert.equal(await readFile(file, "utf8"), before);
});

test("webhook summaries isolate concurrent requests, unknown sources and early exits", async t => {
  receiveAt("LOCAL");
  const logs = captureLogs(t);
  const secret = process.env.STRIPE_WEBHOOK_SECRET, token = process.env.PORTAL_ORDERS_TOKEN;
  const before = await readFile(file, "utf8");
  try {
    const empty = () => new Request("http://localhost/api/payment/webhook", { method: "POST" });
    assert.equal((await post(empty())).status, 400);
    delete process.env.STRIPE_WEBHOOK_SECRET;
    assert.equal((await post(empty())).status, 503);
    process.env.STRIPE_WEBHOOK_SECRET = secret;
    process.env.PORTAL_ORDERS_TOKEN = "test-fixture";
    await send("refund.created", { id: "re_unknown" });
    await writeFile(file, JSON.stringify({ ...JSON.parse(before), orders: [], stripeResetReferences: { sessions: ["cs_reset"], subscriptions: [], invoices: [] } }));
    await send("checkout.session.expired", { id: "cs_reset" });
    assert.deepEqual(logs.map(log => [log.decision, log.httpStatus]), [
      ["invalid_signature", 400], ["webhook_unavailable", 503], ["manual_refund_confirmation", 200], ["reset_ignored", 200],
    ]);
    assert.equal(logs[2].sourceEnvironment, null);
    assert.equal(logs[2].environmentSource, "unknown_environment");
    await Promise.all(["SIT", "UAT"].map(environment => send("invoice.paid", {
      id: "in_" + environment, parent: { subscription_details: { metadata: checkout(environment).metadata } }, customer_email: "private@example.test",
    })));
    assert.equal(logs.length, 6);
    for (const source of ["SIT", "UAT"]) {
      const entry = logs.find(log => log.eventId === "evt_invoice.paid_in_" + source);
      assert.equal(entry?.sourceEnvironment, source);
      assert.equal(entry?.environmentSource, "subscription_metadata");
      assert.equal(entry?.decision, "different_environment");
    }
    assert.doesNotMatch(JSON.stringify(logs), /private|example.test|whsec_|test-fixture/);
  } finally {
    if (token === undefined) delete process.env.PORTAL_ORDERS_TOKEN;
    else process.env.PORTAL_ORDERS_TOKEN = token;
    process.env.STRIPE_WEBHOOK_SECRET = secret;
    await writeFile(file, before);
  }
});

test("logging failures leave successful and rejected webhook responses unchanged", async t => {
  receiveAt("DEV");
  t.mock.method(console, "info", () => { throw new Error("logger unavailable"); });
  await expectIgnored("checkout.session.completed", checkout("UAT"));
  const invalid = await send("checkout.session.completed", checkout("UAT"), false, "whsec_wrong");
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { ok: false, code: "invalid_signature" });
});

test("historical or conflicting orders keep the original refund parameters", async t => {
  receiveAt("DEV");
  const { createFullRefund } = await import("../../services/stripeClient");
  const calls: unknown[] = [];
  t.mock.method(stripe.refunds, "create", (params: unknown) => {
    calls.push(params);
    return { id: "re_fixture", status: "pending" };
  });
  await createFullRefund("pi_fixture", { id: "o" });
  await createFullRefund("pi_fixture", { id: "o", stripeEnvironment: "SIT" });
  process.env.STRIPE_SANDBOX = "0";
  try { await createFullRefund("pi_fixture", { id: "o", stripeEnvironment: "DEV" }); }
  finally { process.env.STRIPE_SANDBOX = "1"; }
  assert.deepEqual(calls, Array(3).fill({ payment_intent: "pi_fixture" }));
});
