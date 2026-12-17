import type { PoolClient } from "pg";
import type { PaymentReceipt } from "@/contracts/paymentEvidence";
import { appEnvironment } from "@/services/runtimeConfig";

// Use this projection only on stripe_payment_receipts, never on a JSON order.
// The numeric amount is checked again for safe-integer equality at consumption.
export const receiptProjection = `json_build_object(
  'environment', environment, 'orderId', order_id, 'userId', user_id, 'kind', kind,
  'paymentIntentId', payment_intent_id, 'live', live, 'currency', currency,
  'amountMinor', amount_minor, 'paidAt', paid_at)`;

export async function storedReceipt(client: PoolClient, orderId: string) {
  const result = await client.query<{receipt: PaymentReceipt}>(`SELECT ${receiptProjection} AS receipt
    FROM stripe_payment_receipts WHERE environment = $1 AND order_id = $2`, [appEnvironment(), orderId]);
  return result.rows[0]?.receipt;
}

// Only the payment transaction calls this. Never update a previous attribution,
// even on retries. A conflict rolls the transaction back for reconciliation.
export async function insertPaymentReceipt(client: PoolClient, r: PaymentReceipt) {
  const values = [r.environment, r.orderId, r.paymentIntentId, r.live, r.userId, r.kind, r.amountMinor, r.currency, r.paidAt];
  const result = await client.query(`INSERT INTO stripe_payment_receipts
    (environment, order_id, payment_intent_id, live, user_id, kind, amount_minor, currency, paid_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, values);
  if (result.rowCount) return;
  const existing = await client.query(`SELECT 1 FROM stripe_payment_receipts
    WHERE environment=$1 AND order_id=$2 AND payment_intent_id=$3 AND live=$4 AND user_id=$5
    AND kind=$6 AND amount_minor=$7 AND currency=$8 AND paid_at=$9`, values);
  if (!existing.rowCount) throw new Error("Conflicting Stripe payment attribution.");
}
