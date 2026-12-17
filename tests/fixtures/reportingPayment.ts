import { projectOrder } from "@/services/reportOrderProjection";
import { recordedOrderSummary as summarise } from "@/modules/reporting/orders";
import type { ReportingPeriod, ReportingWindowMode } from "@/modules/reporting/window";
import { attachPaymentEvidence } from "@/services/paymentEvidence";
import type { ProductOrder } from "@/contracts/product";

export function paymentFixture(id: string, amountMinor: number, paidAt: string, live = false, intent = "pi_" + id) {
  const row: ProductOrder = { id, paymentMode: "stripe", amountMinor, paidAt, currency: "usd",
    status: "paid", userId: "test-learner", quoteId: "fixture", planId: "test", createdAt: paidAt,
    kind: "purchase", stripePaymentIntentId: intent };
  attachPaymentEvidence(row, { amountMinor, currency: "usd", paymentIntentId: intent, live, paidAt });
  return row;
}

export function recordedOrderSummary(rows: Parameters<typeof projectOrder>[0][], period: ReportingPeriod, now: Date, window?: ReportingWindowMode) {
  return summarise(rows.map(projectOrder), period, now, window);
}
