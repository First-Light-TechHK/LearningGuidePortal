"use client";

import Image from "next/image";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import styles from "./reading-navigation.module.css";

/** Immersive lesson chrome: sticky in-flow header with only the two course/account exits. */
export function LearningHeader({ locale, courseHref, accountHref, beforeNavigate, onBack }: {
  locale: Locale;
  courseHref: string;
  accountHref?: string;
  beforeNavigate?: () => Promise<void>;
  onBack?: () => void;
}) {
  const { brand, readingNavigation: copy } = getMessages(locale);
  const bar = useRef<HTMLElement>(null);
  const save = useRef(beforeNavigate), back = useRef(onBack), navigating = useRef(false), mounted = useRef(true);
  save.current = beforeNavigate;
  back.current = onBack;
  const myLearningHref = accountHref ?? `/${locale}/account/my-learning`;

  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // The header is sticky and in flow, so sticky sidebars and restored reading
  // anchors reserve its measured height at every scroll position.
  useLayoutEffect(() => {
    const element = bar.current;
    if (!element) return;
    const page = element.closest<HTMLElement>("[data-course-id]");
    let frame = 0;
    const update = () => {
      frame = 0;
      const height = Math.ceil(element.getBoundingClientRect().height);
      if (height <= 0) return;
      element.style.setProperty("--reading-toolbar-height", `${height}px`);
      if (page) {
        page.style.setProperty("--reading-toolbar-height", `${height}px`);
        page.style.setProperty("--reading-top-inset", `${height}px`);
      }
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    update();
    return () => {
      observer.disconnect(); cancelAnimationFrame(frame);
      element.style.removeProperty("--reading-toolbar-height");
      if (page) { page.style.removeProperty("--reading-toolbar-height"); page.style.removeProperty("--reading-top-inset"); }
    };
  }, []);

  async function navigate(href: string, isBack: boolean) {
    if (navigating.current) return;
    navigating.current = true;
    try {
      await save.current?.().catch(() => undefined);
      if (isBack) back.current?.();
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
      if (!anchor.closest("[data-learning-header],[data-reading-toolbar],[data-reading-tools]")) return;
      const destination = new URL(anchor.href, window.location.href);
      if (destination.origin !== window.location.origin || destination.pathname === location.pathname && destination.search === location.search && destination.hash) return;
      event.preventDefault();
      void navigateRef.current(destination.href, destination.href === new URL(courseHref, window.location.href).href);
    };
    document.addEventListener("click", follow, true);
    return () => document.removeEventListener("click", follow, true);
  }, [courseHref]);

  return <header ref={bar} className={styles.bar} data-learning-header data-reading-toolbar data-visible="true" aria-label={copy.label}>
    <div className={styles.row}>
      <Link prefetch={false} className={styles.back} href={courseHref}><ArrowLeft size={16} aria-hidden="true" />{copy.backToCourse}</Link>
      <span className={styles.brand}><Image src="/portal/logo.png" width={26} height={26} alt=""/><span>{brand}</span></span>
      <Link className={styles.actions} prefetch={false} href={myLearningHref}>{copy.myLearning}</Link>
    </div>
  </header>;
}
