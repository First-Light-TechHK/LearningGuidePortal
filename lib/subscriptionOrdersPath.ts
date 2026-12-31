import type { Locale } from "@/lib/i18n/config";

export function subscriptionReturnPath(locale: Locale, orderId?: string | string[]) {
  const path = `/${locale}/account/my-learning/subscription`;
  return typeof orderId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(orderId)
    ? `${path}?orderId=${encodeURIComponent(orderId)}` : path;
}
