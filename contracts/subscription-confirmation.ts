import type { StripeBillingPeriod } from "./payment";
import type { ProductQuote } from "./product";

export function confirmedPurchasePreview(quote: ProductQuote) {
  const preview = quote.stripeSubscriptionPreview, price = quote.price;
  if (quote.kind !== "purchase" || !preview || !price?.billingPeriod ||
      !["day", "week", "month", "year"].includes(price.billingPeriod.interval) ||
      !Number.isSafeInteger(price.billingPeriod.intervalCount) || price.billingPeriod.intervalCount < 1 ||
      !price.stripePriceId || preview.stripePriceId !== price.stripePriceId ||
      preview.currency !== price.currency || price.currency !== quote.currency ||
      preview.amountDueMinor !== price.amountMinor || price.amountMinor !== quote.amountMinor ||
      !Number.isSafeInteger(preview.periodStart) || !Number.isSafeInteger(preview.periodEnd) ||
      preview.periodStart <= 0 || preview.periodEnd <= preview.periodStart ||
      !Number.isFinite(new Date(preview.periodEnd * 1000).getTime())) return null;
  return { ...preview, billingPeriod: price.billingPeriod };
}

// Presentation only: purchase dates are estimates; Stripe owns the paid period.
export type SubscriptionConfirmationDisplay = {
  billingPeriod?: StripeBillingPeriod;
  planKind: "category" | "everything" | "course";
  categoryCount: number;
  schedule: { startsAt: string; endsAt: string; renewsAt: string } | null;
  upgrade: {
    sourceCategory: string;
    sourceAiPoints: number;
    validUntil: string;
    renewsAt: string;
    remainingDays: number | null;
  } | null;
};
