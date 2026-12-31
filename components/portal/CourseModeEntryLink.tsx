"use client";

import { useLayoutEffect, useRef, type ComponentPropsWithoutRef, type MouseEvent } from "react";

const positionKey = "course-mode-entry-position";

function rememberPosition(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const { pathname, search } = event.currentTarget;
  const position = { target: pathname + search, y: window.scrollY };
  // The browser may restore scroll before the streamed syllabus has height.
  // Keep a copy on this history entry, independent of the chooser document.
  try {
    history.replaceState({ ...history.state, [positionKey]: position }, "");
  } catch { /* Back navigation still uses the browser's own restoration. */ }
  try {
    sessionStorage.setItem(positionKey, JSON.stringify(position));
  } catch { /* Storage is optional. Never interrupt the link. */ }
}

// A same-page Next transition can lose the wake-up for the streamed chooser.
// Let the browser load the server-checked URL, including before hydration.
export function CourseModeEntryLink(props: ComponentPropsWithoutRef<"a">) {
  const link = useRef<HTMLAnchorElement>(null);
  useLayoutEffect(() => {
    const node = link.current;
    if (!node) return;
    const target = node.pathname + node.search;
    if (target !== location.pathname + location.search) {
      const previous = history.state?.[positionKey];
      if (previous?.target !== target || !Number.isFinite(previous.y)) return;
      const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      if (navigation?.type === "back_forward") {
        node.focus({ preventScroll: true });
        window.scrollTo({ top: previous.y, behavior: "instant" });
      }
      return;
    }
    // Give the native dialog a return focus target before it calls showModal.
    node.focus({ preventScroll: true });
    try {
      const saved = sessionStorage.getItem(positionKey);
      sessionStorage.removeItem(positionKey);
      if (!saved) return;
      const position = JSON.parse(saved);
      if (position?.target === target && Number.isFinite(position.y)) {
        window.scrollTo({ top: position.y, behavior: "instant" });
      }
    } catch { /* Direct links and storage-disabled browsers still open normally. */ }
  }, [props.href]);
  return <a {...props} ref={link} onClick={rememberPosition} />;
}
