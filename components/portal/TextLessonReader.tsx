"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import type { LessonContent } from "@/contracts/lesson-content";
import type { TextLessonPreview } from "@/contracts/text-lesson-preview";
import type { Locale } from "@/lib/i18n/config";
import { LegacyLessonBody, LessonContentPlayer } from "./LessonContentPlayer";
import styles from "./text-lesson-reader.module.css";
import { readingViewportTop } from "@/lib/readingViewport";

// Accept the same explicit delimiters as the course editor. Never remove
// a different number, a subsection such as 4.1.2, or a unit such as 4.1GHz.
function withoutOwnNumber(number: string, text: string) {
  const prefix = /^(\d+(?:\.\d+)*)(?:[.、](?!\d)\s*|\s+)(?=\S)/u.exec(text);
  return prefix?.[1] === number ? text.slice(prefix[0].length) : text;
}

export function textPointLabel(number: string, title: string) {
  const text = title.trim();
  return text === number || withoutOwnNumber(number, text) !== text ? text : `${number} ${text}`;
}

function sourceText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent || "";
  return node.nodeName === "BR" ? " " : Array.from(node.childNodes, sourceText).join("");
}

// Read only the existing sanitised blocks. Entities have already been decoded once.
function syncPointTitle(section: HTMLElement) {
  const heading = section.querySelector<HTMLElement>(":scope > h2");
  const number = heading?.dataset.pointNumber;
  if (!heading || !number) return;
  const opening = section.querySelector(".la-prose")?.firstElementChild;
  const firstHeading = section.querySelector(".la-prose > h1");
  const normalize = (text: string) => withoutOwnNumber(number, text.trim()).normalize("NFC").replace(/\s+/gu, " ").toLowerCase();
  const title = normalize(heading.textContent || "");
  const matches = (block: Element) => normalize(sourceText(block)) === title;
  const duplicate = (firstHeading && matches(firstHeading))
    || (opening?.matches("p,h1,h2,h3,h4,h5,h6") && matches(opening));
  heading.classList.toggle(styles.sourceTitle, Boolean(duplicate));
}

/** One persistent reading surface; selection follows its scroll position. */
export function TextLessonReader({ contents, body, locale, lessonNumber, initialContentId, navigationRequest, onContentChange, preview, previewEnd, ending, className, label }: {
  contents: LessonContent[]; body: string; locale: Locale; lessonNumber: string;
  initialContentId: string; navigationRequest?: { id: string; request: number };
  onContentChange: (id: string) => void; preview?: TextLessonPreview; previewEnd?: ReactNode; ending?: ReactNode;
  className: string; label: string;
}) {
  const root = useRef<HTMLDivElement>(null), contentRoot = useRef<HTMLDivElement>(null);
  const prefix = useId(), active = useRef(initialContentId), onChange = useRef(onContentChange);
  const initialized = useRef(false), frame = useRef<number | null>(null);
  onChange.current = onContentChange;
  const points = contents.filter(point => point.active !== false && point.type !== "video");
  const readable = points.map((point, index) => ({ point, number: `${Number(lessonNumber)}.${index + 1}` }))
    .filter(({ point }) => preview?.points[point.id] !== "locked" && !(preview && point.type === "text" && !point.html?.trim()));

  function select(id: string) {
    if (id && active.current !== id) { active.current = id; onChange.current(id); }
  }
  function track() {
    const element = root.current;
    if (!element || !initialized.current) return;
    const sections = Array.from(element.querySelectorAll<HTMLElement>("[data-text-point-id]"));
    const pageScroll = getComputedStyle(element).overflowY === "visible";
    const top = (pageScroll ? Math.max(readingViewportTop(element), element.getBoundingClientRect().top) : element.getBoundingClientRect().top) + element.clientTop + 32;
    let current: HTMLElement | undefined = sections[0];
    for (const section of sections) {
      if (section.getBoundingClientRect().top <= top) current = section;
      else break;
    }
    if (element.scrollTop > 0 && element.scrollHeight - element.clientHeight - element.scrollTop < 2) current = sections.at(-1);
    if (current?.dataset.textPointId) select(current.dataset.textPointId);
  }
  function schedule() {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => { frame.current = null; track(); });
  }
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    if (contentRoot.current) observer.observe(contentRoot.current);
    window.addEventListener("scroll", schedule, { passive: true });
    return () => { observer.disconnect(); window.removeEventListener("scroll", schedule); if (frame.current !== null) cancelAnimationFrame(frame.current); frame.current = null; };
  }, []);
  useEffect(() => {
    // Rich-text blocks are prepared after mount. Do not measure empty chapters.
    let frameId: number | undefined;
    const observer = new MutationObserver(prepare);
    function prepare() {
      const element = root.current, id = navigationRequest?.id || initialContentId;
      if (!element) return;
      const sections = Array.from(element.querySelectorAll<HTMLElement>("[data-text-point-id]"));
      if (readable.some(({ point }) => {
        const section = sections.find(section => section.dataset.textPointId === point.id);
        return point.type === "text" && (!section?.querySelector('[data-text-ready="true"]') || section.querySelector('.la-prose:not([data-text-ready="true"])'));
      })) return;
      observer.disconnect();
      sections.forEach(syncPointTitle);
      if (frameId !== undefined) cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => {
        const target = sections.find(section => section.dataset.textPointId === id);
        initialized.current = true;
        element.dataset.bookmarkReady = "true";
        if (getComputedStyle(element).overflowY === "visible") {
          if (target && (navigationRequest || target !== sections[0])) {
            const targetTop = target.getBoundingClientRect().top;
            const previousY = window.scrollY;
            window.scrollTo({ top: previousY + targetTop - readingViewportTop(element) - 12, behavior: "auto" });
            // A click clamped to the current position does not dispatch a scroll event.
            if (navigationRequest && window.scrollY === previousY) {
              track();
              return;
            }
          }
        } else {
          element.scrollTo({ top: !target || target === sections[0] ? 0 : element.scrollTop + target.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientTop - 12, behavior: "auto" });
        }
        if (target) select(id);
      });
    }
    if (contentRoot.current) observer.observe(contentRoot.current, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-text-ready"] });
    prepare();
    return () => { observer.disconnect(); if (frameId !== undefined) cancelAnimationFrame(frameId); };
  }, [navigationRequest, initialContentId]);

  return <div ref={root} className={className} tabIndex={0} aria-label={label} onScroll={schedule} onLoadCapture={schedule} data-text-reader>
    <div ref={contentRoot}>
      {readable.map(({ point, number }) => <section key={point.id} id={`${prefix}-${encodeURIComponent(point.id)}`} data-text-point-id={point.id} className={styles.point} aria-labelledby={`${prefix}-${encodeURIComponent(point.id)}-title`}>
        <h2 data-point-number={point.type === "text" ? number : undefined} id={`${prefix}-${encodeURIComponent(point.id)}-title`}>
          {point.type === "text" ? textPointLabel(number, point.title) : `${number} ${point.title}`}
        </h2>
        <LessonContentPlayer contents={[point]} locale={locale} hideNavigation/>
      </section>)}
      {!points.length && body.trim() && <section data-text-point-id="body"><LegacyLessonBody body={body} locale={locale}/></section>}
      {previewEnd}
      {ending}
    </div>
  </div>;
}
