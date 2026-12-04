"use client";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

const preference = "learning-guide-cookie-preference";
const visitor = "learning-guide-analytics-id";
const change = "learning-guide-consent-changed";
export function saveAnalyticsPreference(value: "optional" | "essential") {
  localStorage.setItem(preference, value);
  document.cookie = `lg_analytics_consent=${value}; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === "https:" ? "; Secure" : ""}`;
  if (value !== "optional") localStorage.removeItem(visitor);
  window.dispatchEvent(new Event(change));
}
async function send(id: string, kind: "visit" | "course" | "lesson", courseId?: string, lessonId?: string) {
  if (localStorage.getItem(preference) !== "optional" || location.hostname.startsWith("admin.") || location.pathname.includes("/backoffice")) return;
  let configured = false;
  try {
    const response = await fetch("/api/reporting/events", { cache: "no-store" });
    configured = response.ok && (await response.json()).enabled === true;
  } catch { return; }
  if (!configured || localStorage.getItem(preference) !== "optional") return;
  let visitorId = localStorage.getItem(visitor);
  if (!visitorId) { visitorId = crypto.randomUUID(); localStorage.setItem(visitor, visitorId); }
  document.cookie = `lg_analytics_consent=optional; Path=/; SameSite=Lax; Max-Age=31536000${location.protocol === "https:" ? "; Secure" : ""}`;
  void fetch("/api/reporting/events", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id, visitorId, type: kind, ...(courseId ? { courseId } : {}), ...(lessonId ? { lessonId } : {}) }), keepalive: true }).catch(() => {});
}
export function ReportingTracker({ enabled }: { enabled: boolean }) {
  const path = usePathname();
  const opening = useRef<{ path: string; id: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (!opening.current || opening.current.path !== path) opening.current = { path, id: crypto.randomUUID() };
    const id = opening.current.id;
    const record = () => send(id, "visit");
    record(); window.addEventListener(change, record);
    return () => window.removeEventListener(change, record);
  }, [path, enabled]);
  return null;
}
export function ReportingPageView({ enabled, courseId, lessonId }: { enabled: boolean; courseId: string; lessonId?: string }) {
  const opening = useRef<{ key: string; id: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const key = `${courseId}:${lessonId || ""}`;
    if (!opening.current || opening.current.key !== key) opening.current = { key, id: crypto.randomUUID() };
    const id = opening.current.id;
    const record = () => send(id, lessonId ? "lesson" : "course", courseId, lessonId);
    record(); window.addEventListener(change, record);
    return () => window.removeEventListener(change, record);
  }, [enabled, courseId, lessonId]);
  return null;
}
