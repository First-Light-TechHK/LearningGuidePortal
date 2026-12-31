"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import type { ManagedOrder } from "@/contracts/order-management";
import type { Locale } from "@/lib/i18n/config";

type ReturnStatus = Pick<ManagedOrder, "id" | "status">;
const fastWindow = 30_000;
const localInterval = 30_000;
const pollingWindow = 5 * 60_000;

export function PaymentReturnSync({ orderId, locale }: { orderId: string; locale: Locale }) {
  const router = useRouter();
  useEffect(() => {
    const controller = new AbortController();
    const fast = new AbortController();
    const fastSignal = AbortSignal.any([controller.signal, fast.signal]);
    const started = performance.now();
    let reading = false, checking = false;
    const statusUrl = `/api/my-learning/orders?locale=${locale}&orderId=${encodeURIComponent(orderId)}`;
    const checkUrl = `/api/my-learning/orders/${encodeURIComponent(orderId)}?locale=${locale}`;

    function finish(status?: ReturnStatus["status"]) {
      if (controller.signal.aborted) return;
      controller.abort();
      performance.measure?.("payment.return_confirmation", { start: started });
      if (status === "paid" || status === "refunded") router.refresh();
    }

    async function poll(provider: boolean, signal = fastSignal) {
      if (signal.aborted || (provider ? checking : reading)) return;
      if (provider) checking = true;
      else reading = true;
      try {
        const response = await fetch(provider ? checkUrl : statusUrl, provider ? {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "check" }), signal,
        } : { cache: "no-store", signal });
        if (signal.aborted) return;
        if ([401, 403, 404].includes(response.status)) return finish();
        if (!response.ok) return;
        const body = await response.json() as { ok?: boolean; data?: { orders?: ReturnStatus[]; order?: ReturnStatus } };
        if (signal.aborted) return;
        const order = provider ? body.data?.order : body.data?.orders?.find(item => item.id === orderId);
        if (!body.ok || order?.id !== orderId) return;
        if (order.status !== "pending") finish(order.status);
      } catch {
        // A network failure leaves the next scheduled check and signed Webhook in control.
        if (!signal.aborted) performance.mark?.("payment.return_check_failed");
      } finally {
        if (provider) checking = false;
        else reading = false;
      }
    }

    // A slow Stripe check must never block a local read that can see a committed Webhook.
    const timers = [0, 3000, 10000, 20000].map(ms => setTimeout(() => void poll(true), ms));
    for (let ms = 300; ms < fastWindow; ms += ms < 6000 ? 300 : ms < 10000 ? 1000 : 2000) {
      timers.push(setTimeout(() => void poll(false), ms));
    }
    timers.push(setTimeout(() => fast.abort(), fastWindow));
    // Only fetch the local snapshot after the rapid checks. A later reconnect or
    // tab restore can see fulfilment that occurred while this page was inactive.
    const refreshLocal = () => {
      if (document.visibilityState === "hidden" || reading || controller.signal.aborted) return;
      void poll(false, AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]));
    };
    for (let ms = fastWindow + localInterval; ms <= pollingWindow; ms += localInterval) {
      timers.push(setTimeout(refreshLocal, ms));
    }
    const options = { signal: controller.signal };
    window.addEventListener("online", refreshLocal, options);
    window.addEventListener("focus", refreshLocal, options);
    window.addEventListener("pageshow", event => { if (event.persisted) refreshLocal(); }, options);
    document.addEventListener("visibilitychange", refreshLocal, options);
    controller.signal.addEventListener("abort", () => timers.forEach(clearTimeout), { once: true });
    return () => controller.abort();
  }, [orderId, locale, router]);

  return null;
}
