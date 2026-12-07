"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Mail } from "lucide-react";

type Copy = { checkEmailTitle: string; checkEmailDescription: string; resendEmail: string; resendSent: string; email: string; resendCountdown: string; verificationDailyLimit: string; requestFailed: string; emailDeliveryNotConfigured: string; activationDeliveryFailed: string; checkEmailSignIn: string };

export function CheckEmail({ locale, copy, initialEmail = "", initialDeliveryFailed = false, returnTo = `/${locale}/portal` }: { locale: "en-GB" | "zh-CN"; copy: Copy; initialEmail?: string; initialDeliveryFailed?: boolean; returnTo?: string }) {
  const email = initialEmail;
  const statusRevision = useRef(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(initialDeliveryFailed ? copy.activationDeliveryFailed : "");
  const [busy, setBusy] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [ready, setReady] = useState(false);
  useEffect(() => { if (seconds <= 0) return; const timer = window.setInterval(() => setSeconds(value => Math.max(0, value - 1)), 1000); return () => window.clearInterval(timer); }, [seconds]);
  useEffect(() => {
    const normalisedEmail = email.trim().toLowerCase();
    if (!normalisedEmail) return;
    let cancelled = false;
    let timer: number;
    // The failure notice describes the previous registration attempt only.
    if (initialDeliveryFailed) {
      const url = new URL(window.location.href);
      url.searchParams.delete("delivery");
      window.history.replaceState(window.history.state, "", url);
    }
    async function checkActivation() {
      const revision = statusRevision.current;
      try {
        const response = await fetch("/api/auth/check-email", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: normalisedEmail }) });
        const result = await response.json() as { ok?: boolean; data?: { exists?: boolean; pending?: boolean; retryAfter?: number } };
        if (!cancelled && revision === statusRevision.current && response.ok && result.ok && typeof result.data?.retryAfter === "number") {
          setSeconds(result.data.retryAfter);
        }
        if (!cancelled && response.ok && result.ok && result.data?.exists && !result.data.pending) {
          window.location.assign(`/${locale}/portal/verify-email?email=${encodeURIComponent(normalisedEmail)}&returnTo=${encodeURIComponent(returnTo)}`);
        }
      } catch {
        // A later status check can recover while the learner can still request a new email.
      } finally {
        if (!cancelled) { setReady(true); timer = window.setTimeout(checkActivation, 2000); }
      }
    }
    void checkActivation();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [email, locale, returnTo, initialDeliveryFailed]);
  async function resend(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setMessage("");
    try {
      const response = await fetch("/api/auth/resend-verification", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, locale, returnTo }) });
      const result = await response.json() as { ok?: boolean; code?: string; data?: { retryAfter?: number } };
      if (typeof result.data?.retryAfter === "number") setSeconds(result.data.retryAfter);
      if (result.code === "VERIFICATION_RATE_LIMITED" && result.data?.retryAfter) return;
      if (!response.ok || !result.ok) {
        const reason = result.code === "VERIFICATION_DAILY_LIMIT" ? copy.verificationDailyLimit
          : result.code === "EMAIL_DELIVERY_NOT_CONFIGURED" ? copy.emailDeliveryNotConfigured
          : result.code === "EMAIL_DELIVERY_FAILED" ? copy.activationDeliveryFailed
          : copy.requestFailed;
        setError(reason);
        return;
      }
      setMessage(copy.resendSent);
    } catch { setError(copy.requestFailed); }
    finally { statusRevision.current++; setBusy(false); }
  }
  const disabled = busy || !ready || seconds > 0 || !email.trim();
  return <section className="portal-form check-email-form">
    <div className="check-email-icon" aria-hidden="true"><Mail size={28} strokeWidth={3} /></div>
    <h1>{copy.checkEmailTitle}</h1>
    <p className="check-email-description">{copy.checkEmailDescription}</p>
    <form onSubmit={resend}>
      <label>{copy.email}<input type="email" value={email} readOnly required autoComplete="email" /></label>
      {error ? <p className="portal-form-error" role="alert">{error}</p> : null}
      {message ? <p className="portal-success" role="status">{message}</p> : null}
      <button className="portal-button portal-button-secondary" disabled={disabled}>{seconds > 0 ? copy.resendCountdown.replace("{seconds}", String(seconds)) : copy.resendEmail}</button>
    </form>
    <Link href={`/${locale}/portal/sign-in?email=${encodeURIComponent(email)}&returnTo=${encodeURIComponent(returnTo)}`}>{copy.checkEmailSignIn}</Link>
  </section>;
}
