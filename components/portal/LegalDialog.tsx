"use client";

import { useEffect, useRef, useState } from "react";
import { keepFocusInDialog } from "@/lib/dialogFocus";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { LegalDocument, type LegalTopic } from "./LegalDocument";

export function LegalDialog({ initialTopic, initialLocale, onDismiss }: {
  initialTopic: LegalTopic;
  initialLocale: Locale;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [topic, setTopic] = useState(initialTopic);
  const [locale, setLocale] = useState(initialLocale);
  const { brand, legal, portal } = getMessages(locale);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  return <dialog ref={dialog} lang={locale} className="policy-dialog" aria-labelledby="policy-title"
    onKeyDown={keepFocusInDialog} onCancel={event => { event.preventDefault(); onDismiss(); }}>
    <header>
      <strong>{brand}</strong>
      <div className="policy-languages" role="group" aria-label={legal.languageLabel}>
        <button type="button" lang="zh-CN" aria-pressed={locale === "zh-CN"} onClick={() => setLocale("zh-CN")}>{legal.chineseLabel}</button>
        <button type="button" lang="en-GB" aria-pressed={locale === "en-GB"} onClick={() => setLocale("en-GB")}>{legal.englishLabel}</button>
      </div>
      <button className="policy-close" type="button" aria-label={portal.subscriptionConfirmation.close} onClick={onDismiss}>×</button>
    </header>
    <LegalDocument locale={locale} topic={topic} onSelect={setTopic} />
  </dialog>;
}
