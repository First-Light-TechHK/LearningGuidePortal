import { getPool } from "@/services/persistence/db";
import { storedReceipt } from "./paymentReceiptRepository";
import { readPersistedProductSnapshot } from "./productRepository";

export class MissingReceiptMigration extends Error {}

// Never use the application query wrapper here. Its automatic schema bootstrap
// performs DDL on older databases. The snapshot, ORM rows and existing receipt
// must all come from the same read-only transaction, closed before Stripe I/O.
export async function readReconciliationInput(orderId: string) {
  const client = await getPool().connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const migration = await client.query("SELECT to_regclass('stripe_payment_receipts') IS NOT NULL AS ready");
    if (!migration.rows[0]?.ready) throw new MissingReceiptMigration();
    const stored = await storedReceipt(client, orderId);
    const data = await readPersistedProductSnapshot((sql, params) => client.query(sql, params));
    return { data, stored };
  } finally {
    try { await client.query("ROLLBACK"); }
    catch { discard = true; }
    client.release(discard);
  }
}
