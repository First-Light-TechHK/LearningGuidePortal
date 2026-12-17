import { createHash } from "node:crypto";
import type { PaymentReceipt } from "@/contracts/paymentEvidence";
import { checkedPayment, matchesReceipt } from "@/services/paymentEvidence";
import type { Fact } from "@/modules/reporting/projection";

// The verifier needs the owner and provider ID. Neither belongs in a report.
// Never accept a precomputed "receipt" field from JSON or ORM overlays.
type ReportOrder = Omit<Fact<"orders">, "userId" | "currency"> & { userId?: string; currency: unknown };

export function projectOrder(row: ReportOrder) {
  return projectReceipt(row, checkedPayment(row));
}

export function projectReceipt(row: ReportOrder, stored?: PaymentReceipt) {
  const receipt = stored && matchesReceipt(row, stored) ? stored : undefined;
  const keys = ["id", "paymentMode", "kind", "status", "currency", "paidAt", "amountMinor"] as const;
  const result = Object.fromEntries(keys.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])) as Pick<typeof row, (typeof keys)[number]>;
  return { ...result, ...(receipt ? { receipt: { live: receipt.live,
    key: createHash("sha256").update(receipt.paymentIntentId).digest("hex") } } : {}) };
}
