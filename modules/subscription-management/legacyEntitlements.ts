import type { ProductSubscription, ProductEntitlement, ProductData } from "@/contracts/product";


export function scopedValue(item: { courseId: string; scope?: ProductEntitlement["scope"] | ProductSubscription["scope"]; scopeId?: string | null }) {
  if (item.scope === "category") return { scope: "category" as const, scopeId: item.scopeId || null };
  if (item.scope === "everything" || item.courseId === "*") return { scope: "everything" as const, scopeId: "*" };
  return { scope: "course" as const, scopeId: item.scopeId || item.courseId };
}

export function sameScope(left: { courseId: string; scope?: ProductEntitlement["scope"]; scopeId?: string | null }, right: { courseId: string; scope?: ProductSubscription["scope"]; scopeId?: string | null }) {
  const a = scopedValue(left);
  const b = scopedValue(right);
  return a.scope === b.scope && a.scopeId === b.scopeId;
}

// Only unambiguous historical evidence may associate an old access grant.
// This projection is persisted by the next aggregate transaction, not by a read.
export function bindLegacyEntitlements(data: Pick<ProductData, "entitlements" | "subscriptions">) {
  for (const entitlement of data.entitlements) {
    if (entitlement.subscriptionId) continue;
    const candidates = data.subscriptions.filter(subscription => subscription.userId === entitlement.userId
      && subscription.source === entitlement.source && sameScope(entitlement, subscription)
      && (!entitlement.device || !subscription.device || entitlement.device === subscription.device));
    const period = candidates.filter(subscription => subscription.validTo === entitlement.validTo);
    const matches = period.length ? period : candidates;
    if (matches.length === 1) entitlement.subscriptionId = matches[0].id;
  }
}
