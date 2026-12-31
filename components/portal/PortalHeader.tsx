"use client";

import { AuthNavigationLink } from "@/components/portal/AuthNavigationLink";
import Link from "next/link";
import { Suspense, useContext, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { classifyLoginDevice, mergeLoginDeviceLabels, sameLoginDeviceLabels } from "@/lib/loginDeviceLabels";
import type { PortalSessionResponse } from "@/contracts/portal-session";
import { Globe } from "lucide-react";
import Image from "next/image";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { PortalLanguageLink } from "@/components/portal/PortalLanguageLink";
import { SettingsAvatar } from "./SettingsAvatar";
import { pictureUrl } from "@/lib/avatarUrl";
import { AccountMenu } from "@/components/portal/AccountMenu";
import { NotificationBell } from "@/components/portal/NotificationBell";
import styles from "./portal-header.module.css";

type HeaderSection = "courses" | "study-groups" | "my-learning" | "subscription";

export function PortalHeader({ locale, active, signedIn: initialSignedIn = false, displayName: initialName, avatarUrl: initialAvatar, serverUserId }: { locale: Locale; active?: HeaderSection; signedIn?: boolean; displayName?: string; avatarUrl?: string; serverUserId?: string | null }) {
  const messages = getMessages(locale);
  const copy = messages.portal;
  const pathname = usePathname();
  const router = useRouter();
  const scope = useContext(SettingsAvatar);
  const current = scope?.current;
  const unversioned = useRef(0);
  const apply = scope?.apply;
  const changedOwner = scope?.changedOwner;
  const [identity, setIdentity] = useState({ signedIn: initialSignedIn, displayName: initialName, avatarUrl: initialAvatar });
  useEffect(() => {
    setIdentity({ signedIn: initialSignedIn, displayName: initialName, avatarUrl: initialAvatar });
  }, [initialSignedIn, initialName, initialAvatar, serverUserId]);

  useEffect(() => {
    let controller: AbortController;
    let refreshRequested = false;
    const refresh = async () => {
      controller?.abort();
      const request = controller = new AbortController();
      const atStart = current?.current;
      try {
        const response = await fetch("/api/auth/me", { cache: "no-store", credentials: "same-origin", signal: request.signal });
        if (!response.ok) return;
        const data = await response.json() as PortalSessionResponse;
        if (!data.ok || request.signal.aborted) return;
        const completion = data.deviceCompletion;
        if (completion) {
          const reported = classifyLoginDevice(navigator.userAgent);
          const merged = mergeLoginDeviceLabels(completion.labels, reported);
          if (!sameLoginDeviceLabels(completion.labels, merged)) {
            void fetch("/api/auth/me", {
              method: "PATCH",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ proof: completion.proof, browserDevice: reported }),
              signal: request.signal,
            }).catch(() => {});
          }
        }
        const version = response.headers?.get("X-Avatar-Version");
        const changed = serverUserId !== undefined && serverUserId !== (data.user?.id ?? null);
        if (changed) changedOwner?.(true);
        const url = data.user?.avatarUrl || undefined;
        if (!changed && atStart && version) {
          const cleanup = response.headers.get("X-Avatar-Cleanup");
          // An empty picture alone does not confirm that file removal finished.
          const retryCleanup = !url && (cleanup === "pending" ||
            (cleanup !== "clear" && version === atStart.version && atStart.retryCleanup));
          if (atStart.version !== version || atStart.retryCleanup !== retryCleanup) {
            apply?.(atStart, { version, retryCleanup, src: url ? pictureUrl(version) : undefined });
          }
        }
        // A proxy may omit the version. Recheck the authenticated image in that case only.
        const image = url && (version ? pictureUrl(version) : url + "?refresh=" + ++unversioned.current);
        setIdentity({ signedIn: Boolean(data.user), displayName: data.user?.nickname, avatarUrl: image });
        // Course access belongs to the server render, not just the refreshed header.
        if (changed && (data.user === null || typeof data.user?.id === "string") && !refreshRequested) {
          refreshRequested = true;
          router.refresh();
        }
      } catch { /* Keep the server-rendered identity on transient failures. */ }
    };
    void refresh();
    const onRestore = (event: PageTransitionEvent) => { if (event.persisted) void refresh(); };
    window.addEventListener("pageshow", onRestore);
    return () => { controller?.abort(); window.removeEventListener("pageshow", onRestore); };
  }, [pathname, initialSignedIn, initialName, initialAvatar, serverUserId, router, current, apply, changedOwner]);
  const { signedIn, displayName, avatarUrl } = identity;
  function imageFailed(src: string) {
    // Show the initial until the next successful identity check retries the image.
    setIdentity(last => last.avatarUrl === src ? { ...last, avatarUrl: undefined } : last);
  }

  return (
    <header className={`${styles.header} portal-header ${signedIn ? "portal-header--signed-in" : "portal-header--visitor"}`}>
      <div className="portal-header-inner">
        <Link prefetch={false} className="portal-brand" href={`/${locale}/portal`}>
          <span className="portal-brand-mark" aria-hidden="true"><Image src="/portal/logo.png" width={35} height={35} alt="" /></span>
          <span>{messages.brand}</span>
        </Link>
        <nav className="portal-nav" aria-label={copy.navigation.primaryLabel}>
          <Link prefetch={false} className={active === "courses" ? "active" : ""} href={`/${locale}/portal/courses`}>{copy.navigation.courses}</Link>
          <Link prefetch={false} className={active === "study-groups" ? "active" : ""} href={`/${locale}/portal/study-groups`}>{copy.navigation.studyGroups}</Link>
          {/* Resolve the current Session and subscription coverage on every entry, including same-page reentry. */}
          <a className={active === "subscription" ? "active" : ""} href={`/${locale}/subscription`}>{copy.navigation.pricing}</a>
          <a href={`/${locale}/portal#why-us`}>{copy.navigation.about}</a>
        </nav>
        <div className="portal-header-actions">
          <Suspense fallback={<span className="portal-language"><Globe className="portal-language-globe" size={14} strokeWidth={1.8} aria-hidden="true" /><span>{copy.navigation.language}</span><span className="portal-language-caret" aria-hidden="true" /></span>}><PortalLanguageLink locale={locale} label={copy.navigation.language} /></Suspense>
          {signedIn ? null : <Suspense fallback={<Link prefetch={false} className="portal-header-link" href={`/${locale}/portal/sign-in`}>{copy.signIn}</Link>}><AuthNavigationLink locale={locale} className="portal-header-link">{copy.signIn}</AuthNavigationLink></Suspense>}
          {signedIn ? <NotificationBell locale={locale} /> : null}
          {signedIn ? null : <Suspense fallback={<Link prefetch={false} className="portal-button portal-button-primary portal-header-cta" href={`/${locale}/portal/sign-up`}>{copy.navigation.getStarted}</Link>}><AuthNavigationLink locale={locale} mode="sign-up" className="portal-button portal-button-primary portal-header-cta">{copy.navigation.getStarted}</AuthNavigationLink></Suspense>}
          {signedIn ? <AccountMenu locale={locale} displayName={displayName} avatarUrl={scope ? scope.picture.src : avatarUrl} onAvatarError={scope ? undefined : imageFailed} labels={{ myLearning: copy.myLearning, settings: messages.account.settings, notifications: copy.notifications, signOut: messages.learning.signOut }} /> : null}
        </div>
      </div>
    </header>
  );
}
