import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { COURSE_ID, writeProductData } from "./helpers/my-learning";

// Break: D3 — a paid legacy renewal leaves course access dead. applyStripePaidInvoice
// (the invoice path every legacy Stripe subscription with no price snapshot takes)
// revives the subscription but only extends the entitlement `if state === "active"`;
// a swept/expired entitlement stays expired, so the Subscription surface shows
// "Active — valid until <future>" while My Learning's current access is empty and
// the Study Group dropdown refuses the course.

const DAY = 86_400_000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

const USER_ID = "u-legacy-renewal";
const PLAN_ID = "epicureanism-pc-6";
const SUBSCRIPTION_ID = "s-legacy";
const STRIPE_SUBSCRIPTION_ID = "sub_legacy_1";

const originalCwd = process.cwd();
const originalStorageBackend = process.env.STORAGE_BACKEND;
let isolatedCwd: string;
let store: typeof import("../../services/productStore");

before(async () => {
  isolatedCwd = await mkdtemp(path.join(tmpdir(), "lg-product-legacy-renewal-"));
  process.chdir(isolatedCwd);
  process.env.STORAGE_BACKEND = "local";
  store = await import("../../services/productStore");
});

after(async () => {
  process.chdir(originalCwd);
  if (originalStorageBackend === undefined) delete process.env.STORAGE_BACKEND;
  else process.env.STORAGE_BACKEND = originalStorageBackend;
  if (isolatedCwd && path.dirname(isolatedCwd) === tmpdir()) {
    await rm(isolatedCwd, { recursive: true, force: true });
  }
});

test("a paid legacy renewal keeps the entitlement alive alongside the revived subscription", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const now = new Date().toISOString();
  const initialPeriodStart = iso(-200 * DAY), initialPeriodEnd = iso(-10 * DAY);
  const data = await store.ensureProductData();
  data.users.push({ id: USER_ID, email: "d3-legacy@example.test", passwordHash: null, nickname: "Legacy Renewal", locale: "en-GB", role: "student", status: "active", emailVerifiedAt: now, createdAt: now });
  // Legacy shape: the Stripe order predates price snapshots (no `price` field),
  // which is what routes real invoice.paid events through applyStripePaidInvoice.
  data.orders.push({ id: "o-legacy", userId: USER_ID, planId: PLAN_ID, quoteId: "q-legacy", amountMinor: 4900, currency: "usd", status: "paid", paymentMode: "stripe", kind: "purchase", stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, createdAt: iso(-200 * DAY) });
  data.subscriptions.push({ id: SUBSCRIPTION_ID, userId: USER_ID, planId: PLAN_ID, courseId: COURSE_ID, state: "active", source: "purchase", validFrom: initialPeriodStart, validTo: initialPeriodEnd, cancelAtPeriodEnd: false, scope: "course", scopeId: COURSE_ID, device: "pc", stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, stripeCustomerId: "cus_legacy_1" });
  data.entitlements.push({ id: "e-legacy", userId: USER_ID, courseId: COURSE_ID, state: "active", source: "purchase", validTo: initialPeriodEnd, scope: "course", scopeId: COURSE_ID, device: "pc" });
  await writeProductData(data);

  // Control: the legacy marker selects applyStripePaidInvoice for real events.
  assert.equal(await store.isLegacyStripeSubscription(STRIPE_SUBSCRIPTION_ID), true, "control: an order without a price snapshot marks the subscription legacy");

  // My Learning projects expired access without rewriting the historical records.
  const effective = await store.getLearningOverview(USER_ID);
  assert.equal(effective.subscriptions.find(item => item.id === SUBSCRIPTION_ID)?.state, "expired");
  assert.equal((await store.checkEntitlement(USER_ID, COURSE_ID)).allowed, false);
  const unswept = await store.readProductAggregate();
  assert.equal(unswept.subscriptions.find(item => item.id === SUBSCRIPTION_ID)?.state, "active");
  assert.equal(unswept.entitlements.find(item => item.id === "e-legacy")?.state, "active");

  // Exercise the existing signed-in course lifecycle sweep before the late invoice.
  await store.getCoursePage(COURSE_ID, USER_ID);
  const swept = await store.readProductAggregate();
  assert.equal(swept.subscriptions.find((item) => item.id === SUBSCRIPTION_ID)?.state, "expired", "precondition: the sweep expires the subscription");
  assert.equal(swept.entitlements.find((item) => item.id === "e-legacy")?.state, "expired", "precondition: the sweep expires the entitlement");

  // The paid renewal arrives on the legacy invoice path.
  const periodEnd = iso(150 * DAY);
  await store.applyStripePaidInvoice({
    subscriptionId: STRIPE_SUBSCRIPTION_ID,
    invoiceId: "in_legacy_1",
    billingReason: "subscription_cycle",
    amountMinor: 4900,
    paymentIntentId: "pi_legacy_1",
    currentPeriodStart: now,
    currentPeriodEnd: periodEnd,
  });

  // The Subscription surface shows the delivered renewal.
  const overview = await store.getLearningOverview(USER_ID);
  const subscription = overview.subscriptions.find((item) => item.id === SUBSCRIPTION_ID);
  assert.equal(subscription?.state, "active", "control: the renewal revives the subscription");
  assert.equal(subscription?.validTo, periodEnd);
  const renewedData = await store.readProductData();
  assert.equal(renewedData.orders.find((item) => item.id === "o-legacy")?.stripeInvoiceId, undefined, "a cycle invoice must not consume the original purchase order");
  assert.equal(renewedData.orders.filter((item) => item.stripeSubscriptionId === STRIPE_SUBSCRIPTION_ID && item.stripeInvoiceId === "in_legacy_1").length, 1);
  assert.equal(renewedData.notifications.filter((item) => item.userId === USER_ID && item.templateId === "SUB_RENEWAL_SUCCESS").length, 1);

  // The persisted entitlement must now agree with the subscription and the access API.
  const check = await store.checkEntitlement(USER_ID, COURSE_ID);
  assert.equal(check.allowed, true, "D3: a paid legacy renewal must leave the entitlement alive, matching the Subscription surface");
  assert.equal(check.validTo, periodEnd);

  const nextPeriodEnd = iso(330 * DAY);
  await store.applyStripePaidInvoice({ subscriptionId: STRIPE_SUBSCRIPTION_ID, invoiceId: "in_legacy_2", amountMinor: 4900,
    currentPeriodStart: periodEnd, currentPeriodEnd: nextPeriodEnd, billingReason: "subscription_cycle" });
  assert.equal((await store.readProductData()).notifications.filter((item) => item.userId === USER_ID && item.templateId === "SUB_RENEWAL_SUCCESS").length, 2);

  assert.equal((await store.checkEntitlement(USER_ID, COURSE_ID)).validTo, periodEnd);
  t.mock.timers.setTime(Date.parse(periodEnd));
  await store.applyStripePaidInvoice({ subscriptionId: STRIPE_SUBSCRIPTION_ID, invoiceId: "in_legacy_initial_late", amountMinor: 4900,
    currentPeriodStart: initialPeriodStart, currentPeriodEnd: initialPeriodEnd, billingReason: "subscription_create" });
  const afterLateInitial = await store.readProductData();
  const original = afterLateInitial.orders.find((item) => item.id === "o-legacy");
  assert.equal(original?.stripeInvoiceId, "in_legacy_initial_late");
  assert.equal(original?.servicePeriodStart, initialPeriodStart);
  assert.equal(original?.servicePeriodEnd, initialPeriodEnd);
  assert.equal(afterLateInitial.notifications.filter((item) => item.userId === USER_ID && item.templateId === "SUB_RENEWAL_SUCCESS").length, 2);
  let latest = afterLateInitial.subscriptions.find((item) => item.id === SUBSCRIPTION_ID);
  assert.equal(latest?.validTo, nextPeriodEnd, "a delayed initial invoice cannot move the current entitlement period backwards");
  await store.markStripeSubscriptionGrace(STRIPE_SUBSCRIPTION_ID, 4900, periodEnd, "in_legacy_2", nextPeriodEnd);
  const afterLateFailure = await store.readProductData();
  latest = afterLateFailure.subscriptions.find((item) => item.id === SUBSCRIPTION_ID);
  assert.equal(latest?.state, "active", "a delayed failure for an invoice already paid cannot move the subscription into grace");
  assert.equal(latest?.validTo, nextPeriodEnd);
  assert.equal(afterLateFailure.notifications.filter((item) => item.userId === USER_ID && item.templateId === "SUB_RENEWAL_FAILED").length, 0);
});
