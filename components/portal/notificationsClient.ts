import type { LearnerNotificationItem } from "@/services/notifications/types";
import type { Locale } from "@/lib/i18n/config";

/** Legacy count-only updates. Confirmed changes are now scoped to the mounted page. */
export const UNREAD_EVENT = "lg:notifications-unread";

export type NotificationPage = {
  items: LearnerNotificationItem[];
  unreadCount: number;
  total: number;
  nextCursor: string | null;
};

async function request<T extends { unreadCount: number }>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, { ...init, credentials: "same-origin", cache: "no-store" });
  let body: (T & { ok?: boolean }) | null = null;
  try { body = await response.json(); } catch { /* a non-JSON body is an error below */ }
  if (!response.ok || !body || body.ok === false || !Number.isSafeInteger(body.unreadCount) || body.unreadCount < 0) throw new Error(`Notification request failed (${response.status}).`);
  return body;
}

export function fetchNotifications({ filter, limit, cursor, locale, signal }: {
  filter: "all" | "unread";
  limit: number;
  cursor?: string | null;
  locale: Locale;
  signal?: AbortSignal;
}) {
  const query = new URLSearchParams({ filter, limit: String(limit), locale });
  if (cursor) query.set("cursor", cursor);
  return request<NotificationPage>(`/api/my-learning/notifications?${query}`, { signal });
}

export function setNotificationRead(id: string, read: boolean, { keepalive = false }: { keepalive?: boolean } = {}) {
  return request<{ notification: { id: string; read: boolean; readAt: string | null }; unreadCount: number }>("/api/my-learning/notifications/read", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ notificationId: id, read }),
    keepalive,
  });
}


/** Best effort: only event name and opaque notification id leave the browser. */
export function trackNotificationInteraction(event: 'notification_bell_opened' | 'notification_item_clicked' | 'notification_cta_clicked' | 'notification_center_opened' | 'notification_filter_changed', notificationId?: string, filter?: 'all' | 'unread') {
  try {
    if (window.localStorage.getItem("learning-guide-cookie-preference") !== "optional") return;
    const consent = document.cookie.split(";").map(part => part.trim()).filter(part => part.startsWith("lg_analytics_consent="));
    // Older saved choices used local storage alone. Keep a recorded withdrawal authoritative.
    if (consent.length > 0 && (consent.length !== 1 || consent[0] !== "lg_analytics_consent=optional")) return;
    if (!consent.length) {
      document.cookie = `lg_analytics_consent=optional; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === "https:" ? "; Secure" : ""}`;
    }
  } catch { return; }
  void fetch('/api/my-learning/notifications/analytics', {method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({event,...(notificationId ? {notificationId} : {}),...(filter ? {filter} : {})}),keepalive:true}).catch(() => undefined);
}
