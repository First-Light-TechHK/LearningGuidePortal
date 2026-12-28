"use client";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import { getMessages } from "@/lib/i18n/messages";

type BindingProps = {
  ownerId: string;
  locale: "en-GB" | "zh-CN";
  returnTo: string;
  pendingBinding?: { email: string; retryAfter: number } | null;
};

export function EmailBindingForm(props: BindingProps) {
  // Refreshes can replace the signed-in user without navigating off this page.
  return <BindingDraft key={props.ownerId} {...props} />;
}

function BindingDraft({ ownerId, locale, returnTo, pendingBinding }: BindingProps) {
  const { auth: copy, lessonBookmark } = getMessages(locale);
  const [accountChanged, setAccountChanged] = useState(false);
  const router = useRouter();
  const [email, setEmail] = useState(pendingBinding?.email || "");
  const [sent, setSent] = useState(Boolean(pendingBinding));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(pendingBinding?.retryAfter || 0);
  const [pendingEmail, setPendingEmail] = useState(pendingBinding?.email);
  const submitting = useRef(false);
  useEffect(() => { if (!seconds) return; const timer = setTimeout(() => setSeconds(value => Math.max(0, value - 1)), 1000); return () => clearTimeout(timer); }, [seconds]);
  useEffect(() => { if (!sent) return; const timer = setInterval(() => router.refresh(), 5000); return () => clearInterval(timer); }, [sent, router]);

  // A refresh can replace or expire a receipt. It must not discard a draft.
  if (!busy && pendingEmail !== pendingBinding?.email) {
    setPendingEmail(pendingBinding?.email);
    if (sent) {
      setEmail(pendingBinding?.email ?? "");
      setSent(Boolean(pendingBinding));
      setSeconds(pendingBinding?.retryAfter ?? 0);
      setError("");
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current || seconds > 0 || accountChanged) return;
    const recipient = email.trim().toLowerCase();
    submitting.current = true;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/auth/email-binding/request", { method: "POST", headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({ email: recipient, locale, returnTo }) });
      const data = await response.json();
      const wait = Number.isSafeInteger(data.retryAfter) && data.retryAfter >= 0 ? data.retryAfter : 60;
      if (!response.ok || !data.ok) {
        if (response.status === 403 && data.code === "account_changed") {
          setSent(false); setEmail(""); setAccountChanged(true);
          return;
        }
        if (data.code === "already_bound") { router.refresh(); return; }
        if (data.code === "cooldown") setSeconds(wait);
        if (response.status === 503) setSent(false);
        setError(data.code === "email_in_use" ? copy.bindingEmailInUse : data.code === "account_unavailable" || data.code === "account_conflict" ? copy.bindingAccountUnavailable : data.code === "cooldown" ? copy.bindingCooldown : response.status === 401 ? copy.bindingSignIn : copy.bindingError);
        return;
      }
      setEmail(recipient); setSent(true); setSeconds(wait);
      router.refresh();
    } catch { setSent(false); setError(copy.bindingError); }
    finally { submitting.current = false; setBusy(false); }
  }
  async function exit() { await fetch("/api/auth/logout", { method: "POST" }); window.location.assign(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(returnTo)}`); }
  if (accountChanged) return <section className="portal-form">
    <p role="alert" className="portal-form-error">{lessonBookmark.accountChanged}</p>
    <button type="button" className="portal-button portal-button-primary" onClick={() => window.location.reload()}>{lessonBookmark.reload}</button>
  </section>;
  return <form className="portal-form" onSubmit={submit}><h1>{sent ? copy.checkEmailTitle : copy.bindingTitle}</h1><p>{sent ? copy.bindingSent : copy.bindingDescription}</p>
    {sent ? <p role="status">{email}</p> : <label>{copy.email}<input type="email" required readOnly={busy} autoComplete="email" value={email} onChange={event => setEmail(event.target.value)} /></label>}
    {error ? <p role="alert" className="portal-form-error">{error}</p> : null}
    <button className="portal-button portal-button-primary" disabled={busy || seconds > 0}>{sent ? copy.bindingResend : copy.bindingSend}</button>
    {seconds > 0 ? <p role="status">{copy.resetWait.replace("{seconds}", String(seconds))}</p> : null}
    {sent ? <button type="button" disabled={busy} className="portal-text-button" onClick={() => { setSent(false); setError(""); }}>{copy.bindingChange}</button> : null}
    <button type="button" className="portal-text-button" onClick={() => void exit()}>{copy.bindingExit}</button>
  </form>;
}
