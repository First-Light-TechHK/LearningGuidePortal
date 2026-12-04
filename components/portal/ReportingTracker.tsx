"use client";
import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { analyticsPreferenceChange, sendReportingEvent } from "./reportingClient";
export { saveAnalyticsPreference } from "./reportingClient";

export function ReportingTracker({ enabled }: { enabled: boolean }) {
  const path = usePathname();
  const opening = useRef<{ path: string; id: string } | null>(null);
  useEffect(() => {
    if (!enabled) return;
    if (!opening.current || opening.current.path !== path) {
      try { opening.current = { path, id: crypto.randomUUID() }; } catch { return; }
    }
    const id = opening.current.id;
    const record = () => { void sendReportingEvent(id, "visit").catch(() => {}); };
    record(); window.addEventListener(analyticsPreferenceChange, record);
    return () => window.removeEventListener(analyticsPreferenceChange, record);
  }, [path, enabled]);
  return null;
}
