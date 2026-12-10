"use client";

import { useLayoutEffect, useRef } from "react";
import { demoMessages } from "./messages";
import type { Locale } from "@/lib/i18n/config";
import styles from "./demo.module.css";

export function DemoVideoPrompt({ time, locale, onOpen }: { time: number; locale: Locale; onOpen: () => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = ref.current, player = button?.parentElement;
    const marker = player?.querySelector<HTMLElement>(`[data-demo-time="${time}"]`);
    const toolbar = marker?.closest<HTMLElement>(".la-video-controls");
    if (!button || !player || !marker || !toolbar) return;
    function position() {
      const box = player!.getBoundingClientRect(), dot = marker!.getBoundingClientRect();
      const center = dot.left + dot.width / 2 - box.left;
      const half = button!.offsetWidth / 2;
      const left = Math.max(half + 6, Math.min(box.width - half - 6, center));
      button!.style.left = left + "px";
      button!.style.setProperty("--pointer-x", (center - left + half) + "px");
      button!.style.setProperty("--toolbar-height", toolbar!.offsetHeight + "px");
    }
    position();
    const observer = new ResizeObserver(position);
    for (const el of [player, toolbar, marker.parentElement!, button]) observer.observe(el);
    return () => observer.disconnect();
  }, [time]);
  return <button ref={ref} className={styles.videoPill} type="button" onClick={onOpen}>
    <img src="/portal/course-detail/hand-tap.svg" alt="" width={14} height={16}/>
    {demoMessages[locale].videoExplore}
  </button>;
}
