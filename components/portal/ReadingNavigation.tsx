"use client";

import Image from "next/image";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { Suspense, useEffect, useRef, type ReactNode, type RefObject } from "react";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "./reading-navigation.module.css";

export function ReadingNavigation({ root, locale, courseHref, beforeNavigate, languageSwitch }: {
  root: RefObject<HTMLDivElement | null>; locale: Locale; courseHref: string;
  languageSwitch?: ReactNode;
  beforeNavigate?: () => Promise<void>;
}) {
  const { brand, readingNavigation: copy } = getMessages(locale);
  const save = useRef(beforeNavigate), navigating = useRef(false), mounted = useRef(true);
  save.current = beforeNavigate;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function navigate(href: string) {
    if (navigating.current) return;
    navigating.current = true;
    try {
      await save.current?.().catch(() => undefined);
      if (mounted.current) window.location.assign(href);
    } finally {
      navigating.current = false;
    }
  }
  const navigateRef = useRef(navigate); navigateRef.current = navigate;
  useEffect(() => {
    const follow = (event: MouseEvent) => {
      if (!save.current) return;
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || !(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLAnchorElement>("a[href]");
      if (!anchor || anchor.hasAttribute("download") || anchor.target && anchor.target !== "_self") return;
      if (!anchor.closest("[data-reading-toolbar],[data-reading-tools]")) return;
      // The language link saves the current mode and position before resuming.
      if (anchor.closest("[data-reading-language]")) return;
      const destination = new URL(anchor.href, window.location.href);
      if (destination.origin !== window.location.origin || destination.pathname === location.pathname && destination.search === location.search && destination.hash) return;
      event.preventDefault();
      void navigateRef.current(destination.href);
    };
    const page = root.current;
    page?.addEventListener("click", follow, true);
    return () => page?.removeEventListener("click", follow, true);
  }, [root]);

  return <nav className={styles.bar} data-reading-toolbar data-visible="true" aria-label={copy.label}>
    <div className={styles.row}>
      <Link prefetch={false} className={styles.back} href={courseHref}><ArrowLeft size={16} aria-hidden="true"/>{copy.backToCourse}</Link>
      <span className={styles.brand}><Image src="/portal/logo.png" width={26} height={26} alt=""/><span>{brand}</span></span>
      <div className={styles.actions}>
        <Link prefetch={false} href={`/${locale}/account/my-learning`}>{copy.myLearning}</Link>
        {languageSwitch && <span data-reading-language><Suspense fallback={null}>{languageSwitch}</Suspense></span>}
      </div>
    </div>
  </nav>;
}
