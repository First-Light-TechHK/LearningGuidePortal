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

test("signed Checkout delivery across five receivers only updates the owning order", async () => {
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
      const after = await readFile(file, "utf8");
      if (source !== receiver) {
        assert.deepEqual(await response.json(), { ok: true, ignored: true, reason: "different_environment" });
        assert.equal(after, before);
      } else {
        assert.equal(JSON.parse(after).orders[0].status, "canceled");
        assert.equal(JSON.parse(after).stripeEvents.length, 1);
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

test("historical Checkout uses exact return origins, including both DEV aliases", async () => {
  const origins = ["http://127.0.0.1:3014", "http://localhost:3014", "http://[::1]:3014", "https://www.ilovelearningguide.com",
    "https://ilovelearningguide.com", "https://sit.ilovelearningguide.com", "https://uat.ilovelearningguide.com", "https://sandbox.ilovelearningguide.com"];
  for (const origin of origins) {
    receiveAt(origin.includes("sit.") ? "DEV" : "SIT");
    await expectIgnored("checkout.session.completed", historic(origin));
  }
  receiveAt("DEV");
  const old = historic("https://uat.ilovelearningguide.com");
  const legacy = { ...old, metadata: { ...old.metadata, app: undefined } };
  await expectIgnored("checkout.session.completed", legacy);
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

test("invalid signatures, live events, conflicting records, same-environment missing orders and provider errors are not acknowledged", async () => {
  receiveAt("DEV");
  const type = "checkout.session.completed", foreign = checkout("UAT");
  const data = JSON.parse(await readFile(file, "utf8"));
  data.orders = [{ id: "bound", stripeCheckoutSessionId: "cs_bound", stripePaymentIntentId: "pi_bound", stripeSubscriptionId: "sub_bound" },
    { id: "copied", stripeEnvironment: "SIT", stripeCheckoutSessionId: "cs_copied" }];
  await writeFile(file, JSON.stringify(data));
  const before = await readFile(file, "utf8");
  assert.equal((await send(type, foreign, false, "whsec_wrong")).status, 400);
  assert.equal((await send(type, foreign, true)).status, 400);
  assert.equal((await send(type, checkout("UNKNOWN"))).status, 400);
  assert.equal((await send(type, { ...foreign, id: "cs_bound" })).status, 400);
  assert.equal((await send(type, { ...checkout("DEV"), id: "cs_copied" })).status, 400);
  assert.equal((await send(type, { ...foreign, payment_intent: "pi_bound" })).status, 400);
  assert.equal((await send(type, { ...foreign, subscription: "sub_bound" })).status, 400);
  assert.equal((await send(type, { ...foreign, subscription: { id: "sub_other", metadata: checkout("SIT").metadata } })).status, 400);
  Object.assign(stripe.checkout.sessions, { retrieve: async () => checkout("DEV") });
  assert.equal((await send(type, checkout("DEV"))).status, 400);
  Object.assign(stripe.checkout.sessions, { retrieve: async () => { throw new Error("offline"); } });
  assert.equal((await send(type, checkout("DEV"))).status, 500);
  process.env.STRIPE_SANDBOX = "0";
  try { assert.equal((await send(type, foreign)).status, 500); }
  finally { process.env.STRIPE_SANDBOX = "1"; }
  assert.equal(await readFile(file, "utf8"), before);
});
