"use client";

import { PortalProvider } from "./ui/PortalProvider";

import { PortalButton } from "./ui/PortalButton";

import { formatPlanPrice } from "@/lib/planPricing";

import { useEffect, useId, useRef, useState } from "react";
import { getMessages } from "@/lib/i18n/messages";
import { subscriptionPlanLabel } from "@/lib/subscriptionPlanLabel";
import { usePaymentAction } from "./usePaymentAction";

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
  const { begin, pendingAction, busy, error } = usePaymentAction(locale);
  const initialPlanRead = useRef(false);


  useEffect(() => {
    // The return URL seeds the first selection only. Refreshing server plans
    // must retain a term the user subsequently selected in this panel.
    const planId = initialPlanRead.current ? null : new URLSearchParams(window.location.search).get("planId");
    initialPlanRead.current = true;
    setSelectedPlan(current => plans.find(plan => plan.id === planId && isSelectable(plan))?.id || plans.find(plan => plan.id === current && isSelectable(plan))?.id || plans.find(isSelectable)?.id || "");
  }, [plans]);

  function startTrial() {
    if (!blocked) void begin({ kind: "trial", planId: selectedPlan });
  }

  function purchase() {
    if (!blocked) void begin({ kind: "purchase", planId: selectedPlan });
  }

  return (
    <div className="purchase-panel">
      {!compact ? <><h2>{copy.choosePlan}</h2>
      <div className="purchase-plans">
        {plans.map((plan) => <label className={`purchase-plan ${selectedPlan === plan.id ? "selected" : ""}`} key={plan.id}><input type="radio" name={groupId} disabled={busy || !isSelectable(plan)} checked={selectedPlan === plan.id} onChange={() => setSelectedPlan(plan.id)} /><span><strong>{subscriptionPlanLabel(plan.name, locale)}</strong>{plan.alreadySubscribed && <small>{messages.pricingDesign.alreadySubscribed}</small>}<small>{formatPlanPrice(locale, plan)}</small></span></label>)}
      </div></> : null}
      {subscribed && <p role="status">{messages.pricingDesign.alreadySubscribed}</p>}
      {error ? <p className="portal-form-error" role="alert">{error}</p> : null}
      <div className="purchase-actions">{allowTrial ? <PortalButton loading={pendingAction === "trial"} disabled={busy || blocked} onClick={startTrial}>{copy.startTrial}</PortalButton> : null}<PortalButton loading={pendingAction === "purchase"} disabled={busy || blocked} onClick={purchase} type="primary">{copy.buy}</PortalButton></div>
    </div>
  );
}
