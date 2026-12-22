import type Stripe from "stripe";
import type { ProductData, StripeSandboxEnvironment } from "@/contracts/product";
import { readProductData } from "./productStore";
import { getStripe } from "./stripeClient";
import { stripeEnvironmentEvidence } from "./stripeSandboxEnvironment";

export type WebhookTrace = {
  eventId?: string;
  eventType?: string;
  sourceEnvironment?: StripeSandboxEnvironment;
  environmentSource?: string;
};

export function webhookEnvironment(localSnapshot?: ProductData, trace?: WebhookTrace) {
  const { receiver, references, inspect } = stripeEnvironmentEvidence((sourceEnvironment, environmentSource) => {
    if (trace) Object.assign(trace, { sourceEnvironment, environmentSource });
  });
  let snapshot = localSnapshot;
  let checkedCount = -1, bound = false;
  async function locallyBound() {
    if (checkedCount === references.size) return bound;
    snapshot ??= await readProductData();
    const matches = (id?: string | null) => Boolean(id && references.has(id));
    const orders = snapshot.orders.filter(order => matches(order.id) || matches(order.stripeCheckoutSessionId)
      || matches(order.stripeSubscriptionId) || matches(order.stripeInvoiceId) || matches(order.stripePaymentIntentId)
      || matches(order.checkoutPaymentAttempt?.paymentIntentId));
    if (orders.some(order => order.stripeEnvironment && order.stripeEnvironment !== receiver)) throw new Error("Stripe order environment mismatch.");
    checkedCount = references.size;
    bound = orders.length > 0 || snapshot.subscriptions.some(sub => matches(sub.stripeSubscriptionId));
    return bound;
  }

  async function check(object: object) {
    if (!receiver) return;
    const source = inspect(object);
    const local = await locallyBound();
    if (!source || source === receiver) return;
    if (local) throw new Error("Stripe local binding mismatch.");
    return { ignored: true, reason: "different_environment" } as const;
  }

  // Pre-marker subscriptions have no return URLs. Only look up their original Checkout if unbound.
  async function subscription(sub: Stripe.Subscription) {
    const ignored = await check(sub);
    if (ignored || !receiver || sub.metadata?.environment || !sub.metadata?.orderId || bound) return ignored;
    const sessions = await getStripe().checkout.sessions.list({ subscription: sub.id, limit: 2 });
    if (sessions.has_more || sessions.data.length > 1) throw new Error("Ambiguous Checkout subscription.");
    if (sessions.data[0]) return check(sessions.data[0]);
  }

  return { check, subscription };
}

export type CheckWebhookEnvironment = ReturnType<typeof webhookEnvironment>["check"];
