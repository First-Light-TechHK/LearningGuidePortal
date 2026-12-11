import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  readSandboxInvoicePayment, paySandboxInvoice, paidSandboxOrder, recordSandboxDelivery,
  assertSandboxReview, assertSandboxReviewResponse, sandboxReviewResponse,
} from "../../scripts/stripe-sandbox-payments.mjs";

const customerId = "cus_sandbox_fixture";
const subscriptionId = "sub_sandbox";
const expectedAmount = 500;
const paidAt = 1797000001;
const openInvoice = { id: "in_sandbox_fixture", status: "open", livemode: false, customer: customerId, currency: "usd", amount_due: expectedAmount, parent: { subscription_details: { subscription: subscriptionId } } };
const paidInvoice = { ...openInvoice, status: "paid", amount_paid: expectedAmount, amount_remaining: 0, status_transitions: { paid_at: paidAt + 15 } };

function stripeFixture() {
  const calls = [];
  const payment = { id: "inpay_sandbox", invoice: openInvoice.id, livemode: false, status: "paid", amount_paid: expectedAmount,
    currency: "usd", status_transitions: { paid_at: paidAt }, payment: { type: "payment_intent", payment_intent: "pi_sandbox" } };
  const charge = { id: "ch_sandbox", object: "charge", livemode: false, customer: customerId, payment_intent: "pi_sandbox", status: "succeeded",
    paid: true, captured: true, currency: "usd", amount_captured: expectedAmount };
  const intent = { id: "pi_sandbox", object: "payment_intent", customer: customerId, livemode: false, status: "succeeded", currency: "usd", amount_received: expectedAmount,
    payment_method: "pm_sandbox", latest_charge: charge };
  const method = { id: "pm_sandbox", customer: customerId, livemode: false, type: "card" };
  const stripe = {
    invoices: { pay: async (...args) => { calls.push(args); return paidInvoice; } },
    invoicePayments: { list: async () => ({ data: [payment], has_more: false }) },
    paymentIntents: { retrieve: async () => intent },
    paymentMethods: { retrieve: async () => method },
  };
  return { calls, stripe, payment, charge, method };
}

test("Sandbox launcher refuses a live-mode fixture key before launching Stripe or the Portal", async t => {
  const cwd = await mkdtemp(path.join(tmpdir(), "lg-runner-mode-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entry = fileURLToPath(new URL("../../scripts/local-stripe-sandbox.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [entry, "--payment-e2e"], {
    cwd, env: { ...process.env, STRIPE_SANDBOX: "1", STRIPE_SECRET_KEY: "sk_live_fixture_no_network" }, encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Stripe Sandbox test key required/);
  assert.equal(result.stdout, "");
});

test("Sandbox runner charges only the stored test card on the authorised sandbox customer's own USD invoice", async () => {
  const { calls, stripe, method } = stripeFixture();
  const { invoice, payment } = await paySandboxInvoice(stripe, openInvoice, { customerId, subscriptionId, paymentMethodId: "pm_sandbox", amountMinor: expectedAmount });
  assert.strictEqual(invoice, paidInvoice);
  assert.deepEqual(calls, [[openInvoice.id, { payment_method: "pm_sandbox" }, { idempotencyKey: `portal-sandbox-runner:${openInvoice.id}:pay` }]]);
  assert.equal(payment.settlement.paidAt, new Date(paidAt * 1000).toISOString());
  assert.notEqual(payment.settlement.paidAt, payment.settlement.invoiceSettledAt);
  await assert.rejects(paySandboxInvoice(stripe, { ...openInvoice, livemode: true }, { customerId, subscriptionId, paymentMethodId: method.id, amountMinor: expectedAmount }));
  await assert.rejects(paySandboxInvoice(stripe, openInvoice, { customerId, subscriptionId: "sub_other", paymentMethodId: method.id, amountMinor: expectedAmount }));
  method.customer = "cus_wrong";
  await assert.rejects(paySandboxInvoice(stripe, openInvoice, { customerId, subscriptionId, paymentMethodId: method.id, amountMinor: expectedAmount }));
  assert.equal(calls.length, 1);
});

test("Sandbox runner verifies capture and checks one matching Portal order, date, amount, proof and event marker", async () => {
  const { stripe, charge, payment } = stripeFixture();
  const { settlement } = await readSandboxInvoicePayment(stripe, paidInvoice, { customerId, subscriptionId, amountMinor: expectedAmount });
  const order = { id: "order_sandbox", stripeInvoiceId: paidInvoice.id, stripePaymentIntentId: settlement.paymentIntentId,
    stripeSubscriptionId: "sub_sandbox", amountMinor: expectedAmount, currency: "usd", paymentMode: "stripe", status: "paid", paidAt: settlement.paidAt, settlement };
  const snapshot = { orders: [order], stripeEvents: [{ id: "evt_paid" }] };
  assert.strictEqual(paidSandboxOrder(snapshot, settlement, "evt_paid", { orderId: order.id, subscriptionId: "sub_sandbox" }), order);
  assert.throws(() => paidSandboxOrder(snapshot, settlement, "evt_paid", { subscriptionId: "sub_other" }));
  assert.throws(() => paidSandboxOrder(snapshot, settlement, "evt_paid", { orderId: "order_other" }));
  assert.throws(() => paidSandboxOrder({ ...snapshot, orders: [{ ...order, currency: "hkd" }] }, settlement, "evt_paid"));
  assert.throws(() => paidSandboxOrder({ ...snapshot, orders: [{ ...order, amountMinor: 0 }] }, settlement, "evt_paid"));
  assert.throws(() => paidSandboxOrder({ ...snapshot, orders: [order, { ...order, id: "order_duplicate" }] }, settlement, "evt_paid"));
  assert.throws(() => paidSandboxOrder({ ...snapshot, orders: [{ ...order, paidAt: settlement.invoiceSettledAt }] }, settlement, "evt_paid"));
  assert.throws(() => paidSandboxOrder({ ...snapshot, stripeEvents: [] }, settlement, "evt_paid"));
  payment.invoice = "in_other";
  await assert.rejects(readSandboxInvoicePayment(stripe, paidInvoice, { customerId, subscriptionId, amountMinor: expectedAmount }));
  payment.invoice = paidInvoice.id;
  charge.captured = false;
  await assert.rejects(readSandboxInvoicePayment(stripe, paidInvoice, { customerId, subscriptionId, amountMinor: expectedAmount }));
});

test("Sandbox runner recognises deliberate out-of-band review and missing source separately without accepting either as confirmation", () => {
  const deliveries = new Map();
  recordSandboxDelivery(deliveries, "2026-12-11 --> invoice.paid [evt_outside]");
  recordSandboxDelivery(deliveries, "2026-12-11 <-- [202] POST http://127.0.0.1:3014/api/payment/webhook [evt_outside]");
  assert.deepEqual([...deliveries.get("evt_outside")], [202]);
  const absent = sandboxReviewResponse(paidInvoice, { data: [] });
  assert.deepEqual(absent, { status: 500, body: { ok: false, code: "settlement_evidence_unavailable", reason: "invoice_payment_missing" } });
  assert.equal(sandboxReviewResponse({ ...paidInvoice, paid_out_of_band: true }, { data: [] }).body.reason, "out_of_band");
  assert.equal(sandboxReviewResponse(paidInvoice, { data: [{ payment: { type: "payment_record" } }] }).body.reason, "unsupported_payment");
  assert.doesNotThrow(() => assertSandboxReviewResponse(absent.body, absent.body));
  assert.throws(() => assertSandboxReviewResponse({ ok: false, code: "payment_sync_failed" }, absent.body));
  assert.throws(() => sandboxReviewResponse(paidInvoice, { data: [{ payment: { type: "payment_intent" } }] }));
  assert.throws(() => sandboxReviewResponse(paidInvoice, { data: [{ payment: { type: "charge" } }] }));
  const before = { orders: [], subscriptions: [{ id: "sub_existing", state: "cancel_at_period_end" }], entitlements: [{ id: "grant_active", state: "active" }], notifications: [], stripeEvents: [] };
  assert.doesNotThrow(() => assertSandboxReview(before, structuredClone(before), paidInvoice.id, "evt_outside"));
  assert.throws(() => assertSandboxReview(before, { ...before, stripeEvents: [{ id: "evt_outside" }] }, paidInvoice.id, "evt_outside"));
  assert.throws(() => assertSandboxReview(before, { ...before, entitlements: [] }, paidInvoice.id, "evt_outside"));
});
