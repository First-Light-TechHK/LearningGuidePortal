import assert from "node:assert/strict";
import { test } from "node:test";
import type Stripe from "stripe";
import { invoiceServicePeriod } from "@/services/stripeInvoicePayment";

const period = { start: 1000, end: 9000 };
const subscription = "sub_1";
const line = { subscription, pricing: { price_details: { price: "price_1" } }, period };
function pick(data: object[], priceId?: string, has_more = false) {
  return invoiceServicePeriod({ lines: { data, has_more } } as unknown as Stripe.Invoice, subscription, priceId);
}

test("selects only an unambiguous service period across legacy and current Stripe invoice lines", () => {
  const other = { ...line, pricing: { price_details: { price: "price_2" } }, period: { start: 1, end: 2 } };
  assert.deepEqual(pick([{ period }]), period);
  assert.deepEqual(pick([line], "price_newer_plan"), period);
  assert.deepEqual(pick([other, line], "price_1"), period);
  assert.deepEqual(pick([other, { period, price: { id: "price_1" } }], "price_1"), period);
  assert.deepEqual(pick([{ period, parent: { invoice_item_details: {} } }, line]), period);
  assert.deepEqual(pick([{ period, parent: { subscription_item_details: { proration: true } } }, line]), period);
  assert.deepEqual(pick([{ period, type: "invoiceitem" }, { period, proration: true }, line]), period);
  assert.equal(pick([other, line]), undefined);
  assert.equal(pick([line, line], "price_1"), undefined);
  assert.equal(pick([other, line], "price_absent"), undefined);
});

test("never derives service dates from incomplete, foreign, prorated or malformed lines", () => {
  assert.equal(pick([line], "price_1", true), undefined);
  assert.equal(pick([]), undefined);
  for (const item of [
    { subscription: "sub_other" }, { parent: { subscription_item_details: { subscription: "sub_other" } } },
    { proration: true }, { parent: { type: "invoice_item_details" } },
    { period: { start: period.end, end: period.start } }, { period: { start: 0, end: 1 } },
    { period: { start: 1, end: Number.MAX_SAFE_INTEGER } }, { period: null },
  ]) assert.equal(pick([{ ...line, ...item }]), undefined, JSON.stringify(item));
});
