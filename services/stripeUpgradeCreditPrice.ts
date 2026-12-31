import type Stripe from "stripe";
import { PaymentError, type StripePriceSnapshot } from "@/contracts/payment";
import type { StripeUpgradeCredit } from "@/contracts/stripe-upgrade";
import { getStripe } from "./stripeClient";
import { assertStripeEnvironment } from "./stripeSandboxEnvironment";
import { validateSubscriptionPrice } from "./stripePriceService";
import { matchesTerm, sameBillingPeriod } from "./stripePrices";
import { stripeIdentity } from "./stripeUpgradeProration";

export function validateUpgradeCoupon(coupon: Stripe.Coupon, months: 6 | 12, productId: string) {
  if (!coupon.valid || coupon.duration !== "once" || coupon.currency !== "usd" || coupon.percent_off !== null
    || coupon.amount_off !== (months === 6 ? 3900 : 7800) || !coupon.applies_to?.products?.includes(productId)
    || process.env.STRIPE_SANDBOX === "1" && coupon.livemode) throw new PaymentError("price_unavailable", 503);
}

export async function resolveUpgradeCredit(input: { sourceOrderId: string; subscriptionId: string; customerId: string; sourcePriceId: string; paidAmountMinor: number; price: StripePriceSnapshot }, freshTarget?: Stripe.Price): Promise<StripeUpgradeCredit> {
  const { price } = input, stripe = getStripe();
  const couponId = process.env[price.termMonths === 6 ? "STRIPE_COUPON_UPGRADE_SIX_MONTHS" : "STRIPE_COUPON_UPGRADE_ONE_YEAR"]?.trim();
  if (!couponId) throw new PaymentError("price_unavailable", 503);
  try {
    // Only the quote builder has a fresh Price. Confirmation rechecks all three objects.
    const [target, coupon, source] = await Promise.all([
      freshTarget ?? stripe.prices.retrieve(price.stripePriceId),
      stripe.coupons.retrieve(couponId, { expand: ["applies_to"] }),
      stripe.subscriptions.retrieve(input.subscriptionId, { expand: ["latest_invoice"] }),
    ]);
    if (target.id !== price.stripePriceId || coupon.id !== couponId) throw new PaymentError("price_unavailable", 503);
    const targetPeriod = validateSubscriptionPrice(target, price.termMonths, price.billingPeriod);
    const productId = stripeIdentity(target.product);
    if (!productId || target.unit_amount !== (price.termMonths === 6 ? 9900 : 19800) || target.unit_amount !== price.amountMinor) throw new PaymentError("price_unavailable", 503);
    validateUpgradeCoupon(coupon, price.termMonths, productId);
    assertStripeEnvironment(source);
    const item = source.items.data[0];
    const latest = typeof source.latest_invoice === "string" ? await stripe.invoices.retrieve(source.latest_invoice) : source.latest_invoice;
    if (source.id !== input.subscriptionId || stripeIdentity(source.customer) !== input.customerId) throw new PaymentError("upgrade_unavailable");
    if (source.pending_update) throw new PaymentError("upgrade_in_progress", 409);
    if (source.status !== "active"
      || source.cancel_at_period_end || source.schedule || source.pause_collection || source.collection_method !== "charge_automatically"
      || source.items.data.length !== 1 || !item || item.quantity !== 1 || item.price.id !== input.sourcePriceId || latest?.status !== "paid"
      || process.env.STRIPE_SANDBOX === "1" && source.livemode) throw new PaymentError("upgrade_unavailable");
    const sourcePeriod = validateSubscriptionPrice(item.price, price.termMonths, price.billingPeriod ? "catalogue" : undefined);
    if (!sameBillingPeriod(sourcePeriod, targetPeriod) && !(matchesTerm(sourcePeriod, 12) && matchesTerm(targetPeriod, 12))) throw new PaymentError("upgrade_unavailable");
    const creditMinor = price.termMonths === 6 ? 3900 : 7800;
    if (item.price.unit_amount !== creditMinor || input.paidAmountMinor !== creditMinor || !Number.isFinite(item.current_period_end)
      || item.current_period_end <= Date.now() / 1000 + 40 * 60) throw new PaymentError("upgrade_unavailable");
    return { strategy: "new_subscription_credit", sourceOrderId: input.sourceOrderId, sourceStripeSubscriptionId: source.id,
      customerId: input.customerId, sourcePriceId: item.price.id, sourcePeriodEnd: item.current_period_end,
      couponId: coupon.id, productId, listAmountMinor: price.amountMinor, creditMinor, amountDueMinor: price.amountMinor - creditMinor };
  } catch (error) {
    if (error instanceof PaymentError) throw error;
    throw new PaymentError("payment_unavailable", 503);
  }
}
