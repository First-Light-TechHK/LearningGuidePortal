"use client";
import { useEffect, useRef } from "react";
import { isReportingUuid } from "@/modules/reporting/events";

const preference = "learning-guide-cookie-preference";
const visitor = "learning-guide-analytics-id";
const change = "learning-guide-consent-changed";
export function saveAnalyticsPreference(value: "optional" | "essential") {
  localStorage.setItem(preference, value);
  document.cookie = `lg_analytics_consent=${value}; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === "https:" ? "; Secure" : ""}`;
  if (value !== "optional") {
    localStorage.removeItem(visitor);
    for (const request of pending.values()) request.abort();
    pending.clear();
  }
  window.dispatchEvent(new Event(change));
}
const pending = new Map<string, AbortController>();
const endpoint = "/api/reporting/events";
const transient = (status: number) => status === 408 || status === 429 || status >= 500;
const localDay = () => Math.floor((Date.now() + 8 * 3600_000) / 86400_000);

/** Only a short in-memory replay window. Never persist browsing history for later delivery. */
export async function sendReportingEvent(id: string, kind: "visit" | "course" | "lesson", courseId?: string, lessonId?: string) {
  if (pending.has(id) || pending.size >= 16 || location.hostname.startsWith("admin.") || location.pathname.includes("/backoffice")) return;
  const day = localDay();
  const controller = new AbortController();
  const optedIn = () => !controller.signal.aborted && day === localDay() && localStorage.getItem(preference) === "optional";
  if (!optedIn()) return;
  pending.set(id, controller);
  let body: string | undefined;
  let context: string | null = null;
  try {
    let visitorId = localStorage.getItem(visitor);
    document.cookie = `lg_analytics_consent=optional; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === "https:" ? "; Secure" : ""}`;
    for (const delay of [0, 300, 1200]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (!optedIn() || (isReportingUuid(visitorId) && visitorId !== localStorage.getItem(visitor))) return;
      const attempt = new AbortController();
      const signal = attempt.signal;
      const cancel = () => attempt.abort();
      controller.signal.addEventListener("abort", cancel, { once: true });
      const deadline = setTimeout(cancel, 5000);
      try {
        if (!body) {
          const approval = await fetch(endpoint, { cache: "no-store", headers: { "x-reporting-event": id }, signal });
          if (transient(approval.status)) continue;
          if (!approval.ok || (await approval.json()).enabled !== true || !optedIn()) return;
          context = approval.headers.get("x-reporting-context");
          const current = localStorage.getItem(visitor);
          if (isReportingUuid(visitorId) && current !== visitorId) return;
          visitorId = isReportingUuid(current) ? current : crypto.randomUUID();
          if (current !== visitorId) localStorage.setItem(visitor, visitorId);
          body = JSON.stringify({ id, visitorId, type: kind, ...(courseId ? { courseId } : {}), ...(lessonId ? { lessonId } : {}) });
        }
        const response = await fetch(endpoint, {
          method: "POST", headers: { "Content-Type": "application/json", ...(context ? { "x-reporting-context": context } : {}) },
          body, keepalive: true, signal,
        });
        if (!transient(response.status)) return;
      } catch {
        if (controller.signal.aborted) return;
      } finally {
        clearTimeout(deadline);
        controller.signal.removeEventListener("abort", cancel);
      }
      // Older servers support a single delivery but cannot bind a retry to an account and day.
      if (body && !context) return;
    }
  } finally {
    if (pending.get(id) === controller) pending.delete(id);
  }
}
export function useReportingPageView(courseId?: string, lessonId?: string) {
  const opening = useRef<{ key: string; id: string } | null>(null);
  useEffect(() => {
    if (!courseId) return;
    const key = `${courseId}:${lessonId || ""}`;
    if (!opening.current || opening.current.key !== key) {
      try { opening.current = { key, id: crypto.randomUUID() }; } catch { return; }
    }
    const id = opening.current.id;
    const record = () => { void sendReportingEvent(id, lessonId ? "lesson" : "course", courseId, lessonId).catch(() => {}); };
    record(); window.addEventListener(change, record);
    return () => window.removeEventListener(change, record);
  }, [courseId, lessonId]);
}
export { change as analyticsPreferenceChange };
