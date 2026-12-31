import assert from "node:assert/strict";
import { test } from "node:test";
import type Stripe from "stripe";
import type { ProductQuote, ProductPlan } from "../../contracts/product";
import type { StripePriceSnapshot } from "../../contracts/payment";
import { getMessages } from "../../lib/i18n/messages";
import { formatBillingPeriod } from "../../lib/planPricing";
import { buildSubscriptionConfirmationDisplay } from "../../services/subscriptionConfirmationDisplay";
import { readPurchasePreview } from "../../services/stripeSubscriptionPreview";
import { validateSubscriptionPrice } from "../../services/stripePriceService";
import { purchasePreview } from "../helpers/purchasePreview";

const price: StripePriceSnapshot = { stripePriceId: "price_test", lookupKey: "test", amountMinor: 3900,
  termMonths: 6, currency: "usd", billingPeriod: { interval: "day", intervalCount: 6 } };
const invoice = () => purchasePreview(price.stripePriceId, price.amountMinor);
const display = (quote: ProductQuote) => buildSubscriptionConfirmationDisplay({
  quote, plan: { termMonths: 6, scope: "category" } as ProductPlan, categoryCount: 3 });

for (const [interval, intervalCount, en, zh] of [
  ["month", 6, "6 months", "6 个月"], ["month", 12, "12 months", "12 个月"],
  ["year", 1, "1 year", "1 年"], ["day", 31, "31 days", "31 天"], ["day", 6, "6 days", "6 天"],
  ["week", 1, "1 week", "1 周"], ["week", 2, "2 weeks", "2 周"],
] as const) test(`preserve Stripe unit and count: ${en}`, () => {
  const quote = { kind: "purchase", createdAt: "2001-01-01", amountMinor: 3900, currency: "usd",
    price: { ...price, billingPeriod: { interval, intervalCount } },
    stripeSubscriptionPreview: readPurchasePreview(invoice(), price, false) } as ProductQuote;
  const period = display(quote).billingPeriod!;
  assert.equal(formatBillingPeriod(period, getMessages("en-GB").confirmationDetails.periodUnits), en);
  assert.equal(formatBillingPeriod(period, getMessages("zh-CN").confirmationDetails.periodUnits), zh);
});

for (const [from, to] of [
  ["2028-02-23T14:58:00.000Z", "2028-02-29T14:58:00.000Z"],
  ["2026-12-28T23:59:00.000Z", "2027-01-03T23:59:00.000Z"],
  ["2027-01-25T00:00:00.000Z", "2027-01-31T00:00:00.000Z"],
]) test(`use the exact Stripe boundary ${to} regardless of quote time and local plan`, () => {
  const raw = purchasePreview(price.stripePriceId, price.amountMinor, Date.parse(from) / 1000, Date.parse(to) / 1000);
  const quote = { kind: "purchase", price, createdAt: "2001-01-01", amountMinor: 3900, currency: "usd",
    stripeSubscriptionPreview: readPurchasePreview(raw, price, false) } as ProductQuote;
  assert.deepEqual(display(quote).schedule, { startsAt: from, endsAt: to, renewsAt: to });
  for (const change of [{ periodEnd: NaN }, { periodStart: 0 }, { stripePriceId: "other" }, { amountDueMinor: 1 }]) {
    assert.equal(display({ ...quote, stripeSubscriptionPreview: { ...quote.stripeSubscriptionPreview!, ...change } }).schedule, null);
  }
  assert.equal(display({ ...quote, stripeSubscriptionPreview: undefined }).schedule, null);
});

test("a new purchase requires a unique complete subscription line for this price and amount", () => {
  const invalid: Record<string, (i: Stripe.Invoice) => void> = {
    missing: i => { i.lines.data = []; },
    duplicate: i => { i.lines.data.push(i.lines.data[0]); },
    paginated: i => { i.lines.has_more = true; },
    wrongPrice: i => { i.lines.data[0].pricing!.price_details!.price = "other"; },
    proration: i => { i.lines.data[0].parent!.subscription_item_details!.proration = true; },
    start: i => { Reflect.deleteProperty(i.lines.data[0].period, "start"); },
    end: i => { Reflect.deleteProperty(i.lines.data[0].period, "end"); },
    reversed: i => { i.lines.data[0].period.end = 1; },
    overflow: i => { i.lines.data[0].period.end = Number.MAX_SAFE_INTEGER; },
    quantity: i => { i.lines.data[0].quantity = 2; },
    lineAmount: i => { i.lines.data[0].amount++; },
    total: i => { i.total++; },
    due: i => { i.amount_due++; },
    currency: i => { i.currency = "eur"; },
    mode: i => { i.livemode = true; },
  };
  for (const [key, change] of Object.entries(invalid)) {
    const raw = invoice();
    change(raw);
    assert.throws(() => readPurchasePreview(raw, price, false), { code: "price_unavailable" }, key);
  }
});

test("missing recurring, invalid count and non-internal term mismatches fail closed", () => {
  const raw = { id: "price_test", unit_amount: 3900, currency: "usd", type: "recurring", active: true,
    billing_scheme: "per_unit", livemode: true } as Stripe.Price;
  for (const recurring of [null, { interval: "month", interval_count: 0, usage_type: "licensed" },
    { interval: "day", interval_count: 6, usage_type: "licensed" }]) {
    assert.throws(() => validateSubscriptionPrice({ ...raw, recurring } as Stripe.Price, 6, "catalogue"), { code: "price_unavailable" });
  }
});
