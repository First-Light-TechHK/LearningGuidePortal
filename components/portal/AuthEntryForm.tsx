"use client";

import { PortalProvider } from "./ui/PortalProvider";
import { useHydrated } from "./ui/useHydrated";

import { Input } from "antd";
import { PortalButton } from "./ui/PortalButton";

import { FormEvent, useEffect, useRef, useState } from "react";
import { AuthProviders } from "@/components/portal/AuthProviders";
import Image from "next/image";
import Link from "next/link";
import { isBusinessEmail, isEmailTooLong, normaliseEmail } from "@/lib/emailValidation";
import { getRememberedEmail } from "@/lib/rememberedPortalEmail";

type Copy = { email: string; emailInvalid: string; emailTooLong: string; emailContinue: string; emailCheckFailed: string; or: string; google: string; wechat: string; createAccount: string };

export function AuthEntryForm(props: Parameters<typeof AuthEntryFormContent>[0]) {
  return <PortalProvider locale={props.locale}><AuthEntryFormContent {...props}/></PortalProvider>;
}

function AuthEntryFormContent({ locale, copy, returnTo, googleEnabled, wechatEnabled }: { locale: "en-GB" | "zh-CN"; copy: Copy; returnTo: string; googleEnabled?: boolean; wechatEnabled?: boolean }) {
  const ready = useHydrated();
  const [email, setEmail] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);

  useEffect(() => {
    const rememberedEmail = getRememberedEmail();
    if (rememberedEmail) setEmail(rememberedEmail);
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current) return;
    setError("");
    const normalizedEmail = normaliseEmail(email);
    if (isEmailTooLong(normalizedEmail)) { setError(copy.emailTooLong); return; }
    if (!isBusinessEmail(normalizedEmail)) { setError(copy.emailInvalid); return; }
    submitting.current = true;
    setBusy(true);
    const fail = (message: string) => {
      submitting.current = false;
      setError(message);
      setBusy(false);
    };
    try {
      const response = await fetch("/api/auth/check-email", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: normalizedEmail }) });
      const data = await response.json() as { ok?: boolean; code?: string; data?: { exists?: boolean; pending?: boolean } };
      if (!response.ok || !data.ok) return fail(data.code === "EMAIL_TOO_LONG" ? copy.emailTooLong : data.code === "EMAIL_INVALID" ? copy.emailInvalid : copy.emailCheckFailed);
      const destination = data.data?.pending ? "check-email" : data.data?.exists ? "sign-in?step=password" : "sign-up";
      const query = new URLSearchParams({ email: normalizedEmail, returnTo }).toString();
      window.location.assign(`/${locale}/portal/${destination}${destination.includes("?") ? "&" : "?"}${query}`);
    } catch {
      fail(copy.emailCheckFailed);
    }
  }

  return <form className="portal-form auth-entry-form" onSubmit={submit}><div className="auth-entry-fields"><label>{copy.email}<span className="auth-input"><Image src="/portal/figma-signin-mail.svg" width={16} height={16} alt="" /><Input disabled={!ready} onInput={event => event.currentTarget.setCustomValidity("")} type="email" value={email} onChange={(event) => { const value = event.target.value; setEmail(value); if (isEmailTooLong(value)) setError(copy.emailTooLong); else if (error === copy.emailTooLong) setError(""); }} onInvalid={(event) => event.currentTarget.setCustomValidity(isEmailTooLong(event.currentTarget.value) ? copy.emailTooLong : copy.emailInvalid)} required autoComplete="email" placeholder="you@example.com" /></span></label>{error ? <p className="portal-form-error" role="alert">{error}</p> : null}<PortalButton disabled={!ready || busy} type="primary" htmlType="submit" loading={busy}>{copy.emailContinue}<Image src="/portal/figma-signin-arrow.svg" width={16} height={16} alt="" /></PortalButton></div><AuthProviders locale={locale} returnTo={returnTo} copy={copy} googleEnabled={googleEnabled} wechatEnabled={wechatEnabled} variant="signin" /><Link className="auth-entry-create-account" href={`/${locale}/portal/sign-up?returnTo=${encodeURIComponent(returnTo)}`}>{copy.createAccount}</Link></form>;
}
