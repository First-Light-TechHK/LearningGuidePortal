"use client";

import { useCallback, useEffect, useState } from "react";
import type { LessonNode } from "@/contracts/lesson-content";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { textExhibitPositions } from "@/lib/textExhibitLayout";
import { textExhibitSamples } from "@/lib/textExhibitSamples";
import { COURSE_FONT_TAGS, isCourseFontValue } from "@/contracts/course-fonts";
import { SafeLessonHtml, sanitiseLessonHtml } from "./CourseMediaPreview";
import { VideoExhibitBar } from "./VideoExhibitBar";
import { ExhibitDialog } from "./ExhibitDialog";
import styles from "./text-exhibit-content.module.css";

const NO_NODES: LessonNode[] = [];

export function TextExhibitContent({ html, locale, exhibitMode, nodes = NO_NODES }: { html: string; locale: Locale; exhibitMode?: "authored" | "samples"; nodes?: LessonNode[] }) {
  const [blocks, setBlocks] = useState<{ html: string; exhibit?: LessonNode }[]>([]), [active, setActive] = useState<LessonNode | null>(null);
  const openExhibit = useCallback((id: string) => {
    const node = nodes.find(item => item.id === id && item.active !== false && ["image", "video", "model3d"].includes(item.type));
    if (node) setActive(node);
  }, [nodes]);
  const [preparedHtml, setPreparedHtml] = useState<string | null>(null);
  useEffect(() => {
    setActive(null);
    const document = new DOMParser().parseFromString(sanitiseLessonHtml(html), "text/html");
    // Inline exhibit references are reading text, including legacy imported markers.
    document.body.querySelectorAll(".instance-node, [data-instance-type], [data-node-id]").forEach(marker => {
      const font = marker.getAttribute("data-font");
      if (COURSE_FONT_TAGS.has(marker.localName) && isCourseFontValue(font)) {
        // Keep an author-chosen font when its wrapper marker is removed.
        const span = document.createElement("span");
        span.setAttribute("data-font", font);
        span.append(...Array.from(marker.childNodes));
        marker.replaceWith(span);
      } else {
        marker.replaceWith(...Array.from(marker.childNodes));
      }
    });
    const elements = Array.from(document.body.childNodes);
    const count = document.body.querySelectorAll(":scope > p").length;
    const authored = new Map(nodes.filter(node => node.active !== false && ["image", "video", "model3d"].includes(node.type)).map(node => [node.id, node]));
    // Stale references remain readable and cannot become interactive.
    document.body.querySelectorAll<HTMLElement>('[data-exhibit-card]').forEach(marker => {
      if (!authored.has(marker.dataset.exhibitCard || '')) {
        if (marker.localName === 'div') marker.remove();
        else marker.removeAttribute('data-exhibit-card');
      }
    });
    const inserted = new Set<string>();
    const samples = exhibitMode !== "samples" || document.body.querySelector('[data-exhibit-card]') ? [] : textExhibitSamples(locale), positions = textExhibitPositions(count, samples.length);
    const result: { html: string; exhibit?: LessonNode }[] = [];
    let paragraph = 0;
    elements.forEach(element => {
      if (element instanceof Element && element.tagName === "DIV" && element.hasAttribute("data-exhibit-card")) {
        const id = element.getAttribute("data-exhibit-card")!, exhibit = authored.get(id);
        if (exhibit) {
          const link = document.createElement("span");
          link.setAttribute("data-exhibit-card", id);
          link.textContent = exhibit.title;
          result.push({ html: link.outerHTML });
          inserted.add(id);
        }
        return;
      }
      const block = element instanceof Element ? element.outerHTML : element.textContent?.trim() ? `<p>${element.textContent.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>` : "";
      if (block) result.push({ html: block });
      if (element instanceof Element && element.tagName === "P") {
        paragraph++;
        positions.forEach((position, index) => { if (position === paragraph) result.push({ html:"", exhibit:samples[index] }); });
      }
    });
    if (!count) samples.forEach(exhibit => result.push({html:"",exhibit}));
    setBlocks(result);
    setPreparedHtml(html);
  }, [html, locale, exhibitMode, nodes]);
  return <div className={styles.content} data-text-ready={preparedHtml === html ? "true" : undefined}>{blocks.map((block, index) => block.exhibit ? <VideoExhibitBar key={block.exhibit.id} node={block.exhibit} locale={locale} variant="text" onView={() => setActive(block.exhibit!)}/> : <SafeLessonHtml key={index} html={block.html} onExhibit={openExhibit} exhibitLabel={getMessages(locale).videoExhibit.inlineExplore}/>)}{active && <ExhibitDialog key={active.id} node={active} locale={locale} onClose={() => setActive(null)}/>}</div>;
}
