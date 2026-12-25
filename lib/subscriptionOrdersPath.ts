import type { Locale } from "@/lib/i18n/config";

export function subscriptionOrdersPath(locale: Locale, orderId?: string, confirmPayment = false) {
  const path = `/${locale}/portal/payment/orders`;
  if (!orderId) return path;
  return `${path}?orderId=${encodeURIComponent(orderId)}${confirmPayment ? "&confirm=1" : ""}`;
}
