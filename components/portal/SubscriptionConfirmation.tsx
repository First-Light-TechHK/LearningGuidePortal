"use client";

import { PortalProvider } from "./ui/PortalProvider";

import { PortalButton } from "./ui/PortalButton";

import { useEffect, useRef, useState } from "react";
import Image from "next/image";
import { formatBillingPeriod, formatPlanPrice } from "@/lib/planPricing";
import { keepFocusInDialog } from "@/lib/dialogFocus";
import { formatSubscriptionDate } from "@/lib/hktDate";
import { getMessages } from "@/lib/i18n/messages";
import { usePaymentAction } from "./usePaymentAction";
import { LegalDialog } from "./LegalDialog";
import { legalPaths, type LegalTopic } from "./LegalDocument";
import type { StripeUpgradeProration, StripeUpgradeCredit } from "@/contracts/stripe-upgrade";
import type { SubscriptionConfirmationDisplay } from "@/contracts/subscription-confirmation";
import type { StripeBillingPeriod } from "@/contracts/payment";

type Quote = { id: string; expiresAt?: string; kind?: "purchase" | "trial" | "upgrade"; amountMinor: number; currency: string; creditMinor?: number; sourceSubscriptionId?: string | null; upgradeProration?: StripeUpgradeProration; upgradeCredit?: StripeUpgradeCredit; price?: { billingPeriod?: StripeBillingPeriod } };
type Plan = { id: string; name: string; termMonths: number; device: "pc" | "mobile"; amountMinor: number; currency: string; aiPoints?: number };

type Copy = {
  eyebrow: string; title: string; description: string; plan: string; scope: string; device: string; term: string; aiPoints: string;
  pcDevice: string; mobileDevice: string; amount: string; trialAmount: string; consentRenewal: string; consentTerms: string;
  consentRefund: string; continue: string; expired: string; processing: string;
  cancel: string; close: string; selectedPlan: string; paymentRenewal: string; confirmations: string; months: string;
};

export function SubscriptionConfirmation(props: Parameters<typeof SubscriptionConfirmationContent>[0]) {
  return <PortalProvider locale={props.locale}><SubscriptionConfirmationContent key={props.quote.id} {...props}/></PortalProvider>;
}

function SubscriptionConfirmationContent({ locale, quote, plan, copy, planHeading, planSubtitle, scopeDescription, upgradeSource, display }: { locale: "en-GB" | "zh-CN"; quote: Quote; plan: Plan; copy: Copy; planHeading: string; planSubtitle?: string; scopeDescription: string; upgradeSource?: { name: string; validTo: string }; display?: SubscriptionConfirmationDisplay }) {
  const { confirmationDetails: details, upgradeConfirmation: upgrade, pricingDesign } = getMessages(locale);
  const dialog = useRef<HTMLDialogElement>(null);
  const [policy, setPolicy] = useState<LegalTopic | null>(null);
  const policyTrigger = useRef<HTMLAnchorElement | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [renewal, setRenewal] = useState(false);
  const [terms, setTerms] = useState(false);
  const [refund, setRefund] = useState(false);
  const { begin, busy, error } = usePaymentAction(locale);
  const isTrial = quote.kind === "trial";
  const isUpgrade = quote.kind === "upgrade" && Boolean(upgradeSource);
  const money = (amount: number) => formatPlanPrice(locale, { amountMinor: amount, currency: quote.currency });
  const dateLabel = (value: string) => formatSubscriptionDate(locale, value);
  const source = display?.upgrade;
  const sourceCategory = source?.sourceCategory || upgradeSource?.name || "";
  const renewalDate = source ? dateLabel(source.renewsAt) : details.billingSchedule;
  const remainingDays = source?.remainingDays;
  const credit = quote.upgradeCredit;
  const isPlan = !isTrial && (isUpgrade || display?.planKind === "category" || display?.planKind === "everything");
  const period = display?.billingPeriod && formatBillingPeriod(display.billingPeriod, details.periodUnits);
  const cycle = credit && quote.price?.billingPeriod ? formatBillingPeriod(quote.price.billingPeriod, details.periodUnits)
    : period ?? `${plan.termMonths} ${copy.months}`;
  const dates = display?.schedule && `${dateLabel(display.schedule.startsAt)} – ${dateLabel(display.schedule.endsAt)}`;
  const termDescription = period ? details.firstPeriod.replace("{period}", period)
    : details.termPayment.replace("{months}", String(plan.termMonths));
  const renewalPrice = isPlan ? details.recurring.replace("{price}", money(plan.amountMinor)).replace("{period}", cycle)
    : period ? details.renewalPeriod.replace("{price}", money(plan.amountMinor)).replace("{period}", period)
    : `${money(plan.amountMinor)} ${details.currentPrice}`;
  const everything = display?.planKind === "everything";
  const category = isPlan && display?.planKind === "category";
  const heading = category && planSubtitle ? planSubtitle : planHeading;
  const scope = everything ? details.allCategories.replace("{count}", String(display.categoryCount)) : planSubtitle;
  const subtitle = isPlan ? `${category ? pricingDesign.category : scope} · ${cycle}` : scope;
  const scopeCopy = category ? details.categoryAccess : everything
    ? (isPlan ? details.allAccess : details.everythingAccess).replace("{count}", String(display.categoryCount)) : scopeDescription;
  const upgradeNote = credit ? upgrade.newRenewalNote.replace("{category}", sourceCategory)
    .replace("{credit}", money(credit.creditMinor)).replace("{price}", money(credit.listAmountMinor)).replace("{period}", cycle)
    : upgrade.renewalNote.replace("{category}", sourceCategory).replace("{date}", renewalDate)
      .replace("{price}", money(plan.amountMinor)).replace("{months}", String(plan.termMonths));
  const authorisation = details.authorisation.split(/(\{terms\}|\{privacy\}|\{subscription\})/).map(part => {
    const topic = part === "{terms}" ? "terms" : part === "{privacy}" ? "privacy" : part === "{subscription}" ? "subscription" : null;
    if (!topic) return part;
    return <a key={topic} href={`/${locale}/${legalPaths[topic]}`} aria-haspopup="dialog" onClick={event => {
      event.preventDefault();
      policyTrigger.current = event.currentTarget;
      setPolicy(topic);
    }}>{details[topic]}</a>;
  });

  function dismissPolicy() {
    setPolicy(null);
    requestAnimationFrame(() => policyTrigger.current?.focus({ preventScroll: true }));
  }
  const consentCopy = isPlan ? [details.refund, details.renewal, authorisation] : [copy.consentRefund, copy.consentRenewal, copy.consentTerms];
  const consentFields = [{ checked: refund, setChecked: setRefund }, { checked: renewal, setChecked: setRenewal }, { checked: terms, setChecked: setTerms }];
  const subscriptionPath = `/${locale}/subscription`;
  function dismiss() {
    if (busy || !dialog.current?.open) return;
    // The subscription page is already mounted. A pending navigation could cancel the next purchase.
    const query = isUpgrade ? `upgradeFrom=${encodeURIComponent(quote.sourceSubscriptionId || "")}` : `planId=${encodeURIComponent(plan.id)}`;
    window.history.replaceState(null, "", `${subscriptionPath}?${query}`);
    setDismissed(true);
  }
  useEffect(() => {
    const element = dialog.current;
    // History traversal can restore the original route tree at the subscription URL.
    if (!element || window.location.pathname === subscriptionPath) return;
    element.showModal();
    element.focus({ preventScroll: true });
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => { element.close(); document.body.style.overflow = overflow; };
  }, [dismissed, subscriptionPath]);

  function submit() {
    if (!renewal || !terms || !refund || busy) return;
    const input = quote.kind === "upgrade"
      ? { kind: "upgrade" as const, subscriptionId: quote.sourceSubscriptionId || "" }
      : { kind: quote.kind ?? "purchase", planId: plan.id };
    void begin(input, quote, true);
  }

  if (dismissed) return null;
  return <><dialog ref={dialog} tabIndex={-1} className={`subscription-confirmation${isUpgrade ? " upgrade-confirmation" : ""}`} data-plan={isPlan || undefined} aria-labelledby="subscription-confirmation-title" aria-describedby="subscription-confirmation-intro" onKeyDown={keepFocusInDialog} onCancel={(event) => { event.preventDefault(); dismiss(); }}>
    <header className="confirmation-heading">
      <h1 id="subscription-confirmation-title">{copy.title}</h1><p id="subscription-confirmation-intro" className={!isUpgrade ? "confirmation-intro-hidden" : undefined}>{isUpgrade ? upgrade.intro : copy.description}</p>
      <button className="confirmation-close" type="button" aria-label={copy.close} title={copy.close} onClick={dismiss} disabled={busy}><Image src="/portal/subscription-confirmation/close.svg" width={20} height={20} alt="" /></button>
    </header>
    {isUpgrade && upgradeSource ? <>
      <p className="confirmation-label">{upgrade.upgradingPlan}</p>
      <section className="upgrade-summary" aria-label={upgrade.upgradingPlan}><div className="upgrade-plan-columns">
        <div className="upgrade-source"><h2>{upgrade.source}</h2><strong>{sourceCategory}</strong><span>{pricingDesign.category} · {cycle}</span></div>
        <Image className="upgrade-arrow" src="/portal/subscription-confirmation/upgrade.svg" width={40} height={40} alt="" />
        <div className="upgrade-target"><h2>{upgrade.target}</h2><strong>{planHeading}</strong><p>{upgrade.tutor}</p></div>
      </div><div className="upgrade-validity">
        <h2>{credit ? details.subscriptionDates : upgrade.validDate}</h2>
        <p>{credit ? upgrade.newCycle : upgrade.retainDate}</p>
        <p>{credit ? upgrade.newTerm.replace("{period}", cycle) : upgrade.validUntil.replace("{date}", dateLabel(source?.validUntil || upgradeSource.validTo))}</p>
      </div></section>
      <section className="upgrade-price" aria-labelledby="upgrade-price-heading"><h2 id="upgrade-price-heading">{upgrade.price}</h2><dl>
        <div><dt>{credit ? `${planHeading} · ${cycle}` : remainingDays != null ? upgrade.remainingDays.replace("{days}", String(remainingDays)) : quote.upgradeProration ? upgrade.remainingPrice : upgrade.targetPrice}</dt><dd>{!credit && "+ "}{money(credit?.listAmountMinor ?? quote.upgradeProration?.debitMinor ?? plan.amountMinor)}</dd><Image className="upgrade-price-divider" src="/portal/subscription-confirmation/divider.svg" width={656} height={1} alt="" /></div>
        <div><dt>{credit ? upgrade.fullCredit.replace("{category}", sourceCategory) : remainingDays != null ? upgrade.creditDays.replace("{category}", sourceCategory).replace("{days}", String(remainingDays)) : upgrade.credit}</dt><dd>− {money(credit?.creditMinor ?? quote.upgradeProration?.creditMinor ?? quote.creditMinor ?? 0)}</dd><Image className="upgrade-price-divider" src="/portal/subscription-confirmation/divider-credit.svg" width={656} height={1} alt="" /></div>
        {Boolean(quote.upgradeProration?.adjustmentsMinor) && <div><dt>{upgrade.adjustments}</dt><dd>{money(quote.upgradeProration!.adjustmentsMinor)}</dd></div>}
        <div className="upgrade-total"><dt>{upgrade.payToday}</dt><dd>{money(quote.amountMinor)}</dd></div>
      </dl></section>
    </> : <><p className="confirmation-label">{isPlan ? details.selectedPlan : copy.selectedPlan}</p><section className="confirmation-plan" aria-label={isPlan ? details.selectedPlan : copy.selectedPlan}>
      <h2>{heading}</h2>{subtitle ? <span className="confirmation-plan-chip">{subtitle}</span> : null}
      <div className="confirmation-benefits"><p>{scopeCopy}</p>
        <p>{isPlan && plan.device === "pc" ? details.devices : (plan.device === "pc" ? copy.pcDevice : copy.mobileDevice) + (locale === "en-GB" ? "." : "。")}</p>
        <p>{isPlan ? details.tutor : `${(plan.aiPoints ?? 0).toLocaleString(locale)} ${copy.aiPoints}`}</p>
      </div>
    </section>
    <section className="confirmation-payment" aria-labelledby="confirmation-payment-heading">
      <h2 id="confirmation-payment-heading">{copy.paymentRenewal}</h2>
      <dl className="confirmation-payment-grid">
        <div><dt>{details.payToday}</dt><dd>{isTrial ? copy.trialAmount : money(quote.amountMinor)}</dd><p>{isTrial ? details.trialPayment : isPlan ? details.chargedToday : termDescription}</p></div>
        {isPlan && dates ? <div><dt>{details.subscriptionDates}</dt><dd>{dates}</dd><p>{details.startsToday}</p></div>
          : <div><dt>{copy.term}</dt><dd>{cycle}</dd><p>{isTrial ? details.trialDates : dates ? (period ? details.estimatedDates : details.termDates).replace("{dates}", dates) : details.datesAfterPayment}</p></div>}
      </dl>
      <dl className="confirmation-renewal-grid">
        <div><dt>{!isPlan && period ? details.estimatedNextCharge : details.nextCharge}</dt><dd>{display?.schedule ? dateLabel(display.schedule.renewsAt) : details.billingSchedule}</dd><p>{isPlan ? details.autoRenew : details.automaticRenewal}</p></div>
        <div><dt>{isPlan ? details.priceLabel : details.renewalPrice}</dt><dd>{renewalPrice}</dd><p>{isPlan ? details.reminder : details.priceNotice}</p></div>
      </dl>
    </section></>}
    <fieldset className="subscription-consents" disabled={busy}><legend>{isPlan ? details.required : copy.confirmations}</legend>
      {consentFields.map(({ checked, setChecked }, index) => <label key={index}><span className="confirmation-checkbox"><input type="checkbox" checked={checked} onChange={event => setChecked(event.target.checked)} /><Image src={`/portal/subscription-confirmation/${checked ? "checkbox-checked" : "checkbox"}.svg`} width={20} height={20} alt="" /></span><span>{consentCopy[index]}</span></label>)}
    </fieldset>
    {isUpgrade && <p className="upgrade-renewal-note">{upgradeNote}</p>}
    {error ? <p className="portal-form-error" role="alert">{error}</p> : null}
    <footer className="confirmation-actions"><PortalButton type="primary" loading={busy} disabled={!renewal || !terms || !refund || busy} onClick={() => void submit()}>{busy ? copy.processing : isPlan ? details.continuePayment : copy.continue}</PortalButton></footer>
  </dialog>
  {policy && <LegalDialog initialLocale={locale} initialTopic={policy} onDismiss={dismissPolicy} />}
  </>;
}
