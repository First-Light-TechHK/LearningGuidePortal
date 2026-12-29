import type { ProductCourse, ProductOrder, ProductUser } from "@/contracts/product";

const orderFields = ["id", "status", "paymentMode", "kind", "amountMinor", "paidAt", "currency"] as const;
export const fields = {
  users: ["id", "role", "status", "createdAt", "mergedIntoUserId"],
  courses: ["id", "adminCourseId", "title"],
  orders: orderFields,
  orderLinks: [...orderFields, "stripeEnvironment", "stripePaymentIntentId", "stripeRefundChargeId",
    "stripeInvoiceId", "stripeCheckoutSessionId", "refundedAmountMinor", "refundOperation", "refundConfirmedAt"],
} as const;
type Facts = {
  users: Pick<ProductUser, (typeof fields.users)[number]>;
  courses: Pick<ProductCourse, (typeof fields.courses)[number]>;
  orders: Pick<ProductOrder, (typeof fields.orders)[number]>;
  orderLinks: Pick<ProductOrder, Exclude<(typeof fields.orderLinks)[number], "refundOperation" | "refundConfirmedAt">> & {
    refundOperation?: boolean; refundConfirmedAt?: boolean;
  };
};
export type Projection = keyof Facts;
export type Table = Exclude<Projection, "orderLinks">;
export type Fact<K extends Projection> = Facts[K];

// Only allowlisted columns enter the read model, including for old object storage snapshots.
export function legacyFacts<K extends Projection>(view: K, doc: unknown, hasOverlay: boolean): Fact<K>[] {
  const table = view === "orderLinks" ? "orders" : view;
  if (!doc || typeof doc !== "object") throw new Error("Incomplete report source");
  const source = doc as Record<string, unknown>;
  if (source.version !== 1 || !Array.isArray(source.users) || !Array.isArray(source.sessions) || !Array.isArray(source.courses))
    throw new Error("Incomplete report source");
  const records = source[table];
  if (table === "orders" && !Array.isArray(records) && hasOverlay) return [];
  if (!Array.isArray(records)) throw new Error("Missing report collection");
  return records.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Invalid report record");
    return Object.fromEntries(fields[view].filter(key => Object.hasOwn(row, key)).map(key =>
      [key, key === "refundOperation" || key === "refundConfirmedAt" ? row[key] != null : row[key]],
    )) as Fact<K>;
  });
}

// A null overlay marks the SQL LEFT JOIN for a verified empty collection.
// Hydration replaces the first matching row only. Preserve later duplicates for
// reporting conflict checks. No ID index is needed for an unmodified snapshot.
export function mergeReportFacts<T extends { id: string }>(
  legacy: readonly T[], rows: readonly { overlay: boolean | null; fact: T | null }[],
): T[] {
  const result = [...legacy];
  let positions: Map<string, number> | undefined;
  for (const { overlay, fact } of rows) {
    if (overlay === null) continue;
    if (!fact) throw new Error("Invalid report record");
    if (!overlay) {
      if (positions) throw new Error("Snapshot row after overlay");
      result.push(fact);
      continue;
    }
    if (!positions) {
      positions = new Map();
      for (const [index, { id }] of result.entries()) {
        if (!positions.has(id)) positions.set(id, index);
      }
    }
    const position = positions.get(fact.id);
    if (position !== undefined) result[position] = fact;
    else {
      positions.set(fact.id, result.length);
      result.push(fact);
    }
  }
  return result;
}
