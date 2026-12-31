import { isDeepStrictEqual } from "node:util";
import { PaymentError } from "@/contracts/payment";
import type { ProductOrder } from "@/contracts/product";
import type { SqlClient } from "@/services/ormRuntime";

// Transaction-local evidence. Never put the order or its keys in diagnostic events.
export type CheckoutOrderCheck = {
  quoteId?: string;
  userId?: string;
  orderId?: string;
  persistence?: "batch" | "local";
  before?: ProductOrder;
  eligibilityMs?: number;
};

export async function checkCheckoutSources(check: CheckoutOrderCheck, base: unknown, rows: Record<string, unknown>[],
  quotes: unknown, db: SqlClient) {
  let quoteId = check.quoteId;
  if (check.userId && quoteId && Array.isArray(quotes)) {
    const quote = quotes.find(q => q?.userId === check.userId && q.replacesQuoteId === quoteId)
      ?? quotes.find(q => q?.userId === check.userId && q.id === quoteId);
    if (!quote || quote.kind !== "purchase") return;
    quoteId = quote.id;
  }
  // Documents win over both representations, including an empty array. The
  // ordinary checkpoint does not maintain doc:orders, so fallback is unsafe.
  if (rows.some(row => row.table_name === "doc:orders")) throw new PaymentError("payment_unavailable", 503);
  if (!quoteId && !check.orderId) return;
  if (!Array.isArray(base)) throw new PaymentError("payment_unavailable", 503);
  const candidates = new Set<string>();
  if (quoteId) {
    const consider = (o: ProductOrder) => {
      if (o?.paymentMode === "stripe" && o.quoteId === quoteId) candidates.add(o.id);
    };
    base.forEach(consider);
    for (const row of rows) if (row.table_name === "orders") consider(row.payload as ProductOrder);
    if (candidates.size > 1) throw new PaymentError("payment_pending", 409);
  }
  const id = check.orderId ?? candidates.values().next().value;
  const { rows: [keys] } = await db.query(`SELECT
    EXISTS (SELECT FROM app_files WHERE path='learning_guide/product.json' AND storage='db') AS local_base,
    (SELECT owner_id FROM product_payment_keys WHERE kind='quote' AND external_id=$1) AS quote_owner,
    ARRAY(SELECT external_id FROM product_payment_keys WHERE kind='checkout' AND owner_id=$2) AS checkout_keys`,
    [quoteId ?? null, id ?? null]);
  if (keys.quote_owner != null && keys.quote_owner !== id) throw new PaymentError("payment_pending", 409);
  if (!id) return;
  const checkoutKeys = keys.checkout_keys;
  if (!Array.isArray(checkoutKeys)) throw new PaymentError("payment_unavailable", 503);
  const originals = base.filter(o => o?.id === id);
  const stored = rows.filter(r => r.table_name === "orders" && (r.id === id || (r.payload as ProductOrder)?.id === id));
  const prior: ProductOrder | undefined = originals[0];
  const current = stored[0]?.payload as ProductOrder | undefined;
  const effective = current ?? prior;
  if (originals.length > 1 || stored.length > 1 || (stored.length && (current?.id !== id || stored[0].id !== id)) ||
      (prior && current && (prior.userId !== current.userId || prior.quoteId !== current.quoteId ||
        (prior.stripeCheckoutSessionId ?? null) !== (current.stripeCheckoutSessionId ?? null))) ||
      (quoteId && effective?.quoteId !== quoteId) ||
      checkoutKeys.some(key => key !== effective?.stripeCheckoutSessionId)) {
    throw new PaymentError("payment_pending", 409);
  }
  if (check.persistence === "local" && keys.local_base && check.orderId && prior && current && isDeepStrictEqual(prior, current)) {
    // Hydration replaces the base item. Keep its original value, not the mutable overlay.
    check.before = prior;
  }
}

export function isOnlyAttachment(before: ProductOrder, after: ProductOrder) {
  if (before.kind !== "purchase" || before.paymentMode !== "stripe" || before.status !== "pending" ||
      before.checkoutStage !== "started" || before.checkoutCreation?.state !== "started" || before.stripeCheckoutSessionId != null ||
      !after.stripeCheckoutSessionId || !after.checkoutCreatedAt || !after.checkoutExpiresAt ||
      !(Date.parse(after.checkoutExpiresAt) > Date.parse(after.checkoutCreatedAt))) return false;
  return isDeepStrictEqual(after, {
    ...before, stripeCheckoutSessionId: after.stripeCheckoutSessionId, checkoutStage: "attached",
    checkoutCreation: { ...before.checkoutCreation, state: "attached" },
    checkoutCreatedAt: after.checkoutCreatedAt, checkoutExpiresAt: after.checkoutExpiresAt,
  });
}
