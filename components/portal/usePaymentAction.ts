"use client";

import { useEffect, useRef, useState } from "react";
import type { Locale } from "@/lib/i18n/config";
import { paymentDeadline, paymentErrorText, PaymentRequestError, purchaseDestination } from "./paymentRequest";

type Input = Parameters<typeof purchaseDestination>[1];
type Selection = Parameters<typeof purchaseDestination>[3];

// Different cards on one page may be waiting for a quote at the same time.
// Only the most recent choice may navigate. Confirmed payments are never superseded.
let currentSelection: AbortController | undefined;

export function usePaymentAction(locale: Locale) {
  const active = useRef<AbortController | null>(null);
  const [pendingAction, setPendingAction] = useState<Input["kind"] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    function cancel() {
      if (currentSelection === active.current) currentSelection = undefined;
      active.current?.abort();
      active.current = null;
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) { cancel(); setPendingAction(null); }
    }
    window.addEventListener("pagehide", cancel);
    window.addEventListener("pageshow", restore);
    return () => {
      cancel();
      window.removeEventListener("pagehide", cancel);
      window.removeEventListener("pageshow", restore);
    };
  }, []);

  async function begin(input: Input, selected?: Selection, confirmed = false) {
    if (active.current) return;
    currentSelection?.abort();
    const controller = new AbortController();
    if (!confirmed) {
      currentSelection = controller;
      controller.signal.addEventListener("abort", () => {
        if (active.current === controller) { active.current = null; setPendingAction(null); }
      }, { once: true });
    }
    active.current = controller;
    setPendingAction(input.kind);
    setError("");
    try {
      const url = await purchaseDestination(locale, input, paymentDeadline(controller.signal), selected, confirmed);
      if (!controller.signal.aborted) window.location.assign(url);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof PaymentRequestError && failure.code === "unauthenticated") {
        const target = new URL(window.location.href);
        if (!confirmed && input.kind !== "upgrade") target.searchParams.set("planId", input.planId);
        window.location.assign(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(target.pathname + target.search)}`);
        return;
      }
      setError(paymentErrorText(locale, failure));
      active.current = null;
      setPendingAction(null);
    } finally {
      if (currentSelection === controller) currentSelection = undefined;
    }
  }
  return { begin, pendingAction, busy: pendingAction !== null, error, clearError: () => setError("") };
}
