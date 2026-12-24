import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { applyLocalPortalIntegrations } from "../../scripts/local-integration-env.mjs";

function notificationServiceToken() {
  const configured = process.env.NOTIFICATIONS_SERVICE_TOKEN?.trim();
  if (configured || process.env.NODE_ENV !== "development") return configured;

  // Plain next dev skips the local launcher. Resolve only this credential without changing process.env.
  const local: Record<string, string | undefined> = {
    APP_ENV: process.env.APP_ENV,
    STORAGE_BACKEND: process.env.STORAGE_BACKEND,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    PORTAL_ORDERS_TOKEN: process.env.PORTAL_ORDERS_TOKEN,
  };
  applyLocalPortalIntegrations(local);
  return local.NOTIFICATIONS_SERVICE_TOKEN;
}

/**
 * Admin → Portal service authentication (design §1).
 * Header X-Notifications-Token, expected value NOTIFICATIONS_SERVICE_TOKEN.
 * Read per request so a rotated environment value takes effect immediately.
 */
export function notificationsServiceTokenValid(request: Request): boolean {
  const expected = notificationServiceToken();
  if (!expected) return false;
  const provided = request.headers.get("x-notifications-token")?.trim() || "";
  if (!provided) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(provided), digest(expected));
}

export function requireNotificationsService(request: Request): NextResponse | null {
  if (notificationsServiceTokenValid(request)) return null;
  const configured = Boolean(notificationServiceToken());
  return NextResponse.json(
    { ok: false, error: configured ? "The service token is missing or invalid." : "Notification integration is not configured on Portal." },
    { status: 401, headers: { "Cache-Control": "private, no-store" } },
  );
}
