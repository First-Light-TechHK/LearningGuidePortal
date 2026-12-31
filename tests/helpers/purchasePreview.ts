import type Stripe from "stripe";

export function purchasePreview(price: string, amount: number, start = 1791849600, end = 1807574400) {
  return {
    id: "upcoming_in_purchase", amount_due: amount, total: amount, currency: "usd", livemode: false,
    lines: { has_more: false, data: [{
      amount, currency: "usd", quantity: 1, period: { start, end },
      parent: { type: "subscription_item_details", subscription_item_details: { proration: false } },
      pricing: { price_details: { price } },
    }] },
  } as unknown as Stripe.Invoice;
}
