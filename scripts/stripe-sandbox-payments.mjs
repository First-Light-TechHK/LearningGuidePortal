import assert from "node:assert/strict";

const identity = value => typeof value === "string" ? value : value?.id;
const subscriptionOf = invoice => identity(invoice.parent?.subscription_details?.subscription ?? invoice.subscription);
const providerDate = value => {
  assert(Number.isSafeInteger(value) && value > 0, "Stripe Sandbox payment time is missing.");
  return new Date(value * 1000).toISOString();
};

export function recordSandboxDelivery(delivered, line) {
  const match = line.match(/\[(\d{3})\].*\[(evt_[A-Za-z0-9_]+)\]/);
  if (!match) return;
  const [, status, eventId] = match;
  if (!delivered.has(eventId)) delivered.set(eventId, new Set());
  delivered.get(eventId).add(Number(status));
}

export async function readSandboxInvoicePayment(stripe, invoice, { customerId, subscriptionId, amountMinor }) {
  assert(invoice?.id && invoice.livemode === false && invoice.status === "paid" && invoice.paid_out_of_band !== true && invoice.amount_remaining === 0
    && identity(invoice.customer) === customerId && subscriptionId && subscriptionOf(invoice) === subscriptionId && invoice.currency === "usd"
    && Number.isSafeInteger(amountMinor) && amountMinor > 0 && invoice.amount_paid === amountMinor, "Expected an identified, settled Stripe Sandbox invoice.");
  const allocations = await stripe.invoicePayments.list({ invoice: invoice.id, status: "paid", limit: 10 });
  assert(!allocations.has_more && allocations.data.length === 1, "Expected exactly one paid invoice allocation.");
  const [allocation] = allocations.data;
  const paymentIntentId = identity(allocation.payment.payment_intent);
  assert(allocation.id && allocation.status === "paid" && allocation.livemode === false && identity(allocation.invoice) === invoice.id
    && allocation.currency === invoice.currency && allocation.amount_paid === amountMinor
    && allocation.payment.type === "payment_intent" && paymentIntentId, "Invoice payment allocation does not match this test invoice.");
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
  const charge = intent.latest_charge;
  assert(intent.object === "payment_intent" && intent.id === paymentIntentId && intent.livemode === false && intent.status === "succeeded"
    && identity(intent.customer) === customerId && intent.amount_received === amountMinor && intent.currency === invoice.currency
    && charge?.object === "charge" && charge.id && charge.livemode === false && identity(charge.customer) === customerId && identity(charge.payment_intent) === paymentIntentId
    && charge.status === "succeeded" && charge.paid && charge.captured && charge.amount_captured === amountMinor && charge.currency === invoice.currency,
  "Stripe did not capture the expected payment from this test customer.");
  return {
    paymentMethodId: identity(intent.payment_method),
    settlement: { kind: "invoice_payment", mode: "test", invoiceId: invoice.id, invoicePaymentId: allocation.id,
      paymentIntentId, chargeId: charge.id, amountMinor, currency: invoice.currency,
      paidAt: providerDate(allocation.status_transitions?.paid_at), invoiceSettledAt: providerDate(invoice.status_transitions?.paid_at) },
  };
}

export async function paySandboxInvoice(stripe, invoice, { customerId, subscriptionId, paymentMethodId, amountMinor }) {
  assert(invoice?.id && invoice.livemode === false && invoice.status === "open" && identity(invoice.customer) === customerId
    && subscriptionId && subscriptionOf(invoice) === subscriptionId
    && invoice.currency === "usd" && Number.isSafeInteger(amountMinor) && amountMinor > 0 && invoice.amount_due === amountMinor,
  "Refusing to pay a mismatched, unowned or live invoice.");
  assert(paymentMethodId, "The test customer's Hosted Checkout did not save a payment method.");
  const method = await stripe.paymentMethods.retrieve(paymentMethodId);
  assert(method.id === paymentMethodId && method.livemode === false && method.type === "card" && identity(method.customer) === customerId,
    "Refusing to charge a payment method outside this test customer.");
  const paid = await stripe.invoices.pay(invoice.id, { payment_method: method.id }, { idempotencyKey: `portal-sandbox-runner:${invoice.id}:pay` });
  assert.equal(paid.id, invoice.id, "Stripe returned a different invoice.");
  return { invoice: paid, payment: await readSandboxInvoicePayment(stripe, paid, { customerId, subscriptionId, amountMinor }) };
}

export function paidSandboxOrder(snapshot, settlement, eventId, { orderId, subscriptionId, status = "paid" } = {}) {
  const matches = snapshot.orders.filter(item => item.stripeInvoiceId === settlement.invoiceId);
  assert.equal(matches.length, 1, "Expected exactly one Portal order for this invoice.");
  const [order] = matches;
  if (orderId) assert.equal(order.id, orderId, "Stripe settlement must update the original Portal order.");
  if (subscriptionId) assert.equal(order.stripeSubscriptionId, subscriptionId, "Portal order belongs to a different Stripe subscription.");
  assert.equal(order.paymentMode, "stripe");
  assert.equal(order.status, status);
  assert.equal(order.amountMinor, settlement.amountMinor);
  assert.equal(order.currency, settlement.currency);
  assert.equal(order.paidAt, settlement.paidAt);
  assert.equal(order.stripePaymentIntentId, settlement.paymentIntentId);
  assert.deepEqual(order.settlement, settlement);
  assert.equal(snapshot.stripeEvents.filter(event => event.id === eventId).length, 1, "Expected one processed event receipt.");
  return order;
}

export function sandboxReviewResponse(invoice, allocations) {
  assert(invoice.livemode === false && invoice.status === "paid" && invoice.amount_paid > 0 && invoice.status_transitions?.paid_at,
    "Expected a settled out-of-band Sandbox invoice with a provider date.");
  assert(!allocations.has_more && allocations.data.every(item => item.payment.type === "payment_record"),
    "The out-of-band test invoice unexpectedly has a Stripe charge or PaymentIntent allocation.");
  if (invoice.paid_out_of_band === true) return { status: 202, body: { ok: true, reviewRequired: true, reason: "out_of_band" } };
  if (allocations.data.length > 1) return { status: 202, body: { ok: true, reviewRequired: true, reason: "split_payment" } };
  if (allocations.data.length === 1) return { status: 202, body: { ok: true, reviewRequired: true, reason: "unsupported_payment" } };
  return { status: 500, body: { ok: false, code: "settlement_evidence_unavailable", reason: "invoice_payment_missing" } };
}

export function assertSandboxReviewResponse(actual, expected) {
  assert.deepEqual(actual, expected, "Expected the exact Stripe settlement review or retry response.");
}

export function assertSandboxReview(before, after, invoiceId, eventId) {
  assert.equal(after.orders.some(order => order.stripeInvoiceId === invoiceId), false);
  assert.equal(after.stripeEvents.some(event => event.id === eventId), false);
  assert.deepEqual(after.orders, before.orders);
  assert.deepEqual(after.subscriptions, before.subscriptions);
  assert.deepEqual(after.entitlements, before.entitlements);
  assert.deepEqual(after.notifications, before.notifications);
}
