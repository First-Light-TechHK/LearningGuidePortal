import type { ProductOrder } from "@/contracts/product";
import { fields, type Fact } from "@/modules/reporting/projection";
import { persistenceEnabled } from "@/services/persistence/config";
import { s3Get } from "@/services/persistence/s3";
import { reportRead } from "./reportingRead";
import { readProjectedFacts, withinOrderWindow } from "./reportingRepository";
import { requiredMigrations, rowCoverage } from "./rowCoverage";

export type OrderLink = Pick<ProductOrder, Exclude<(typeof fields.orderLinks)[number], "refundOperation" | "refundConfirmedAt">>;

type Scope = {
  start: number; end: number; intentIds: string[]; chargeIds: string[];
  invoiceIds?: string[]; checkoutIds?: string[];
};

// A refund can belong to an earlier payment. Never limit explicit identity matches
// by payment date or status: conflicting links must reach the reconciliation check.
// Only project the presence of a pending operation, never its grant or user data.
const sql = `SELECT (
    SELECT json_object_agg(key, CASE WHEN key IN ('refundOperation','refundConfirmedAt')
      THEN to_jsonb(jsonb_typeof(value) <> 'null') ELSE value END)
    FROM jsonb_each(o.payload) WHERE key = ANY($2::text[])
  ) AS fact
  FROM product_row_state
  LEFT JOIN orm_rows o ON o.table_name = 'orders' AND (
    (o.payload->>'stripePaymentIntentId') COLLATE "C" = ANY($5::text[])
    OR (o.payload->>'stripeRefundChargeId') COLLATE "C" = ANY($6::text[])
    OR (o.payload->>'stripeInvoiceId') COLLATE "C" = ANY($7::text[])
    OR (o.payload->>'stripeCheckoutSessionId') COLLATE "C" = ANY($8::text[])
    OR (o.payload->>'paymentMode' = 'stripe' AND o.payload->>'status' IN ('paid','refunded')
      AND o.payload->>'kind' IS DISTINCT FROM 'trial_activation'
      AND upper((o.payload->>'currency') COLLATE "C") = 'USD'
      AND o.payload->'amountMinor' IS DISTINCT FROM '0'::jsonb
      AND (o.payload->>'status' = 'refunded' OR o.payload->>'stripeRefundChargeId' IS NOT NULL
        OR o.payload->>'refundOperation' IS NOT NULL OR o.payload->>'refundConfirmedAt' IS NOT NULL
        OR coalesce(o.payload->>'refundedAmountMinor', '0') <> '0' OR ${withinOrderWindow}))
  )
  WHERE ${rowCoverage(["orders"])}
  ORDER BY o.study_position, o.id`;

export async function readOrderLinks(scope: Scope, parent?: AbortSignal): Promise<OrderLink[]> {
  if (!persistenceEnabled()) throw new Error("Product persistence unavailable");
  const { start, end } = scope;
  const intents = new Set(scope.intentIds);
  const charges = new Set(scope.chargeIds);
  const invoices = new Set(scope.invoiceIds);
  const checkouts = new Set(scope.checkoutIds);
  return reportRead(async (query, signal) => {
    const { rows } = await query<{ fact: Fact<"orderLinks"> | null }>(sql, [
      requiredMigrations, fields.orderLinks, new Date(start).toISOString(), new Date(end).toISOString(),
      [...intents], [...charges], [...invoices], [...checkouts],
    ]);
    // Merge the legacy rows before filtering, including replacements that move
    // a payment across a boundary. A certified empty join must stay empty.
    const facts = rows.length ? rows.flatMap(({ fact }) => fact ? [fact] : [])
      : await readProjectedFacts("orderLinks", s3Get, query, signal);
    const result: OrderLink[] = [];
    for (const { refundOperation, refundConfirmedAt, ...order } of facts) {
      const matched = order.stripePaymentIntentId && intents.has(order.stripePaymentIntentId)
        || order.stripeRefundChargeId && charges.has(order.stripeRefundChargeId)
        || order.stripeInvoiceId && invoices.has(order.stripeInvoiceId)
        || order.stripeCheckoutSessionId && checkouts.has(order.stripeCheckoutSessionId);
      if (!matched) {
        if (order.paymentMode !== "stripe" || order.kind === "trial_activation" || !/^usd$/i.test(order.currency)
          || (order.status !== "paid" && order.status !== "refunded") || order.amountMinor === 0) continue;
        if (!Number.isSafeInteger(order.amountMinor) || order.amountMinor < 0) throw new Error("Invalid payment amount");
        const paidAt = order.paidAt && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(order.paidAt) ? Date.parse(order.paidAt) : NaN;
        const refund = refundOperation || refundConfirmedAt || order.status === "refunded"
          || order.stripeRefundChargeId || order.refundedAmountMinor;
        if (!refund && Number.isFinite(paidAt) && (paidAt < start || paidAt >= end)) continue;
      }
      result.push(order);
    }
    return result;
  }, undefined, parent);
}
