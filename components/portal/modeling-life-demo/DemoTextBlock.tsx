"use client";
import { useEffect, useMemo, useState } from "react";
import type { LessonNode } from "@/contracts/lesson-content";
import type { Locale } from "@/lib/i18n/config";
import { demoMessages } from "./messages";
import styles from "./demo.module.css";

// markup is one block from TextExhibitContent's sanitized DOM.
export function DemoTextBlock({ markup, exhibits, locale, open }: { markup: string; exhibits: LessonNode[]; locale: Locale; open: (node: LessonNode) => void }) {
  const html = useMemo(() => {
    if (typeof DOMParser === "undefined") return "";
    const doc = new DOMParser().parseFromString(markup, "text/html");
    const image = doc.querySelector('img[src$="/lesson-1-image2.png"]');
    const caption = Array.from(doc.querySelectorAll("em")).find(el => /^展品\s*1\.4\b/.test(el.textContent?.trim() || ""));
    function button(node: LessonNode, label: string, className: string) {
      const button = doc.createElement("button");
      button.type = "button";
      button.dataset.demoExhibit = node.id;
      button.textContent = label;
      button.className = className;
      return button;
    }
    const coffee = exhibits.find(node => node.id === "modeling-life-l1-exhibit-1");
    if (image && coffee) {
      const frame = button(coffee, "", styles.frame);
      frame.setAttribute("aria-haspopup", "dialog");
      image.replaceWith(frame);
      const explore = doc.createElement("span");
      explore.className = styles.pill;
      explore.textContent = demoMessages[locale].explore;
      const icon = doc.createElement("img");
      icon.src = "/portal/course-detail/hand-tap.svg";
      icon.alt = "";
      icon.width = 14;
      icon.height = 16;
      explore.prepend(icon);
      frame.append(image, explore);
    }
    const states = exhibits.find(node => node.id === "modeling-life-l1-exhibit-2");
    if (caption && states) caption.replaceChildren(button(states, caption.textContent || states.title, styles.caption));
    return doc.body.innerHTML;
  }, [markup, exhibits, locale]);
  // The first server/client render must agree before DOMParser prepares the text.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return <div className="la-prose" data-text-ready={mounted ? "true" : undefined} onClick={event => {
    const id = event.target instanceof Element && event.target.closest("button")?.dataset.demoExhibit;
    const node = exhibits.find(item => item.id === id);
    if (node) open(node);
  }} dangerouslySetInnerHTML={{__html: mounted ? html : ""}}/>;
}
