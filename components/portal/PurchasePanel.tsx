"use client";

import { PortalProvider } from "./ui/PortalProvider";

import { PortalButton } from "./ui/PortalButton";

import { formatPlanPrice } from "@/lib/planPricing";

import { useEffect, useId, useRef, useState } from "react";
import { getMessages } from "@/lib/i18n/messages";
import { subscriptionPlanLabel } from "@/lib/subscriptionPlanLabel";
import { subscriptionOrdersPath } from "@/lib/subscriptionOrdersPath";
import Link from "next/link";

type Plan = { alreadySubscribed?: boolean; upgradeUnavailable?: boolean; available?: boolean; id: string; name: string; termMonths: 6 | 12; device: "pc" | "mobile"; amountMinor: number; currency: string; aiPoints?: number };

function isSelectable(plan: Plan) { return !plan.alreadySubscribed && !plan.upgradeUnavailable && plan.available !== false; }

export function PurchasePanel(props: Parameters<typeof PurchasePanelContent>[0]) {
  return <PortalProvider locale={props.locale}><PurchasePanelContent {...props}/></PortalProvider>;
}

function PurchasePanelContent({ locale, courseId, plans, allowTrial = true, compact = false, copy }: { locale: "en-GB" | "zh-CN"; courseId: string; plans: Plan[]; allowTrial?: boolean; compact?: boolean; copy: { startTrial: string; buy: string; choosePlan: string } }) {
  const groupId = useId();
  const [selectedPlan, setSelectedPlan] = useState(plans.find(isSelectable)?.id || "");
  const selected = plans.find(plan => plan.id === selectedPlan);
  const blocked = !selected || !isSelectable(selected);
  const subscribed = plans.length > 0 && plans.every(plan => plan.alreadySubscribed);
  const messages = getMessages(locale);
  const [error, setError] = useState("");
  const [blockingOrderId, setBlockingOrderId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingAction, setPendingAction] = useState<"trial" | "purchase" | null>(null);
  const submitting = useRef(false);
  const initialPlanRead = useRef(false);

  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) { submitting.current = false; setBusy(false); setPendingAction(null); }
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, []);

  useEffect(() => {
    // The return URL seeds the first selection only. Refreshing server plans
    // must retain a term the user subsequently selected in this panel.
    const planId = initialPlanRead.current ? null : new URLSearchParams(window.location.search).get("planId");
    initialPlanRead.current = true;
    setSelectedPlan(current => plans.find(plan => plan.id === planId && isSelectable(plan))?.id || plans.find(plan => plan.id === current && isSelectable(plan))?.id || plans.find(isSelectable)?.id || "");
  }, [plans]);

  function signInForPlan() {
    const target = new URL(window.location.href);
    target.searchParams.set("planId", selectedPlan);
    window.location.assign(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(target.pathname + target.search)}`);
  }

  async function startTrial() {
    if (blocked || submitting.current) return;
    submitting.current = true; setPendingAction("trial"); setBusy(true); setError("");
    try {
      const response = await fetch("/api/subscription/quote", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planId: selectedPlan, kind: "trial" }) });
      const data = await response.json() as { error?: string; quote?: { id: string }; code?: string; blockingOrderId?: string };
      setBlockingOrderId(data.blockingOrderId || null);
      if (response.status === 401) { signInForPlan(); return; }
      if (!response.ok) throw new Error(data.code === "already_subscribed" || data.code === "upgrade_unavailable" ? messages.paymentErrors[data.code] : data.error || "Trial activation failed.");
      if (!data.quote) throw new Error("Trial quote was not created.");
      window.location.assign(`/${locale}/portal/subscription/confirmation?quoteId=${encodeURIComponent(data.quote.id)}`);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Trial activation failed."); submitting.current = false; setPendingAction(null); setBusy(false); }
  }

  async function purchase() {
    if (blocked || submitting.current) return;
    submitting.current = true; setPendingAction("purchase"); setBusy(true); setError("");
    try {
      const quoteResponse = await fetch("/api/subscription/quote", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ planId: selectedPlan, kind: "purchase" }) });
      const quoteData = await quoteResponse.json() as { quote?: { id: string }; resumePending?: boolean; error?: string; code?: string; blockingOrderId?: string };
      setBlockingOrderId(quoteData.blockingOrderId || null);
      if (quoteResponse.status === 401) { signInForPlan(); return; }
      if (!quoteResponse.ok || !quoteData.quote) throw new Error(quoteData.code === "already_subscribed" || quoteData.code === "upgrade_unavailable" ? messages.paymentErrors[quoteData.code] : quoteData.error || "Price calculation failed.");
      let destination = `/${locale}/portal/subscription/confirmation?quoteId=${encodeURIComponent(quoteData.quote.id)}`;
      if (quoteData.resumePending) {
        const response = await fetch("/api/purchase/checkout", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ quoteId: quoteData.quote.id, locale, resumeOnly: true }) });
        const result = await response.json() as { checkoutUrl?: string | null; error?: string; blockingOrderId?: string };
        setBlockingOrderId(result.blockingOrderId || null);
        if (!response.ok) throw new Error(result.error || messages.paymentErrors.payment_unavailable);
        destination = result.checkoutUrl || destination;
      }
      window.location.assign(destination);
    } catch (requestError) { setError(requestError instanceof Error ? requestError.message : "Checkout failed."); submitting.current = false; setPendingAction(null); setBusy(false); }
  }

  return (
    <div className="purchase-panel">
      {!compact ? <><h2>{copy.choosePlan}</h2>
      <div className="purchase-plans">
        {plans.map((plan) => <label className={`purchase-plan ${selectedPlan === plan.id ? "selected" : ""}`} key={plan.id}><input type="radio" name={groupId} disabled={!isSelectable(plan)} checked={selectedPlan === plan.id} onChange={() => setSelectedPlan(plan.id)} /><span><strong>{subscriptionPlanLabel(plan.name, locale)}</strong>{plan.alreadySubscribed && <small>{messages.pricingDesign.alreadySubscribed}</small>}<small>{formatPlanPrice(locale, plan)}</small></span></label>)}
      </div></> : null}
      {subscribed && <p role="status">{messages.pricingDesign.alreadySubscribed}</p>}
      {error ? <p className="portal-form-error" role="alert">{error}</p> : null}
      {blockingOrderId && <p><Link href={subscriptionOrdersPath(locale, blockingOrderId)}>{messages.orderManagement.viewOrders}</Link></p>}
      <div className="purchase-actions">{allowTrial ? <PortalButton loading={pendingAction === "trial"} disabled={busy || blocked} onClick={startTrial}>{copy.startTrial}</PortalButton> : null}<PortalButton loading={pendingAction === "purchase"} disabled={busy || blocked} onClick={purchase} type="primary">{copy.buy}</PortalButton></div>
    </div>
  );
}
