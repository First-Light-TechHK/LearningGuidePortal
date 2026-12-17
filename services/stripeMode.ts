import type Stripe from "stripe";
import { stripePaymentMode } from "./runtimeConfig";

export function stripeModeMatches(live: unknown) {
  const mode = stripePaymentMode();
  return mode === "live" ? live === true && process.env.STRIPE_SANDBOX !== "1" : mode === "test" && live === false;
}

/** A provider object must state its mode. A synthetic refresh command need
 * not be a webhook, but its server-retrieved objects are subject to this too. */
export function assertStripeMode(...objects: { livemode: boolean }[]) {
  for (const object of objects) {
    if (!stripeModeMatches(object.livemode)) throw new Error("Stripe mode mismatch.");
  }
}

export function assertStripeReconciliationMode(event: { livemode?: boolean }, source: { livemode: boolean }) {
  assertStripeMode(source);
  if (event.livemode !== undefined && event.livemode !== source.livemode) throw new Error("Stripe mode mismatch.");
}

export function assertStripeEventMode(event: Stripe.Event) {
  assertStripeMode(event);
  const object = event.data.object;
  // Some objects (e.g. refunds) carry no mode of their own.
  if ("livemode" in object) assertStripeMode(object);
}
