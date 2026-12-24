import type Stripe from "stripe";

import { subscriptionPrices, type StripeBillingPeriod, type StripePriceSnapshot } from "@/contracts/payment";
import { stripeSandboxEnvironment } from "./stripeSandboxEnvironment";

export const stripePlanDefinitions = subscriptionPrices.map(plan => ({
  id: plan.id, env: plan.env, months: plan.termMonths,
  category: plan.scope === "everything" ? null : plan.scopeId,
}));

export function configuredStripePrice(planId: string) {
  const definition = stripePlanDefinitions.find(plan => plan.id === planId);
  return definition ? process.env[definition.env]?.trim() : undefined;
}

export function readStripeBillingPeriod(price: Stripe.Price): StripeBillingPeriod {
  const recurring = price.recurring;
  if (!recurring || !Number.isSafeInteger(recurring.interval_count) || recurring.interval_count <= 0) throw new Error("Invalid Stripe billing period.");
  const interval = recurring.interval;
  if (interval !== "day" && interval !== "week" && interval !== "month" && interval !== "year") throw new Error("Unsupported Stripe interval.");
  return { interval: interval as StripeBillingPeriod["interval"], intervalCount: recurring.interval_count };
}

export function sameBillingPeriod(a: StripeBillingPeriod, b: StripeBillingPeriod) {
  return a.interval === b.interval && a.intervalCount === b.intervalCount;
}

export function assertPurchasedPeriod(price: Stripe.Price, snapshot: StripePriceSnapshot) {
  if (snapshot.billingPeriod && (price.id !== snapshot.stripePriceId || !sameBillingPeriod(readStripeBillingPeriod(price), snapshot.billingPeriod))) {
    throw new Error("Purchased Stripe period mismatch.");
  }
}

export function matchesTerm(period: StripeBillingPeriod, months: number) {
  return period.interval === "month" && period.intervalCount === months
    || period.interval === "year" && period.intervalCount * 12 === months;
}

export function matchingPriceSnapshots(a: StripePriceSnapshot, b: StripePriceSnapshot) {
  if (a.stripePriceId !== b.stripePriceId || a.termMonths !== b.termMonths) return false;
  if (a.billingPeriod && b.billingPeriod) return sameBillingPeriod(a.billingPeriod, b.billingPeriod);
  const known = a.billingPeriod ?? b.billingPeriod;
  return !known || matchesTerm(known, a.termMonths);
}

type PriceExpectation = { months: number; amountMinor?: number; currency?: string; period?: StripeBillingPeriod | "catalogue" };

export function validateStripeBillingPeriod(price: Stripe.Price, expected: PriceExpectation) {
  if (process.env.STRIPE_SANDBOX === "1" && price.livemode) throw new Error("Live prices are not allowed in this sandbox.");
  const period = readStripeBillingPeriod(price);
  if (!price.id || !price.active || price.type !== "recurring" || price.recurring?.usage_type !== "licensed") {
    throw new Error("An active licensed recurring Stripe price is required.");
  }
  // A legacy quote only proves its original month-based term. Never infer a replacement period for it.
  if (!matchesTerm(period, expected.months) && (!expected.period || price.livemode !== false
    || !["LOCAL", "DEV", "SIT", "UAT"].includes(stripeSandboxEnvironment() || ""))) {
    throw new Error("Stripe price does not match the plan term.");
  }
  if (expected.period && expected.period !== "catalogue" && !sameBillingPeriod(period, expected.period)) {
    throw new Error("Stripe price does not match the quoted billing period.");
  }
  if (price.billing_scheme !== "per_unit" || price.unit_amount === null || !Number.isSafeInteger(price.unit_amount) || price.unit_amount <= 0 || price.transform_quantity || price.currency !== (expected.currency || "usd")) {
    throw new Error(`Stripe price ${price.id} has an unsupported amount or currency.`);
  }
  if (expected.amountMinor !== undefined && price.unit_amount !== expected.amountMinor) {
    throw new Error("The Stripe price has changed. Synchronise the catalogue and request a new quote before paying.");
  }
  return period;
}

export function validateStripePrice(price: Stripe.Price, expected: PriceExpectation) {
  validateStripeBillingPeriod(price, expected);
  return price;
}
