/** Reserve the visible lesson toolbar for both scrolling and restoring bookmarks. */
export function readingViewportTop(surface: Element) {
  const header = document.querySelector<HTMLElement>(".portal-header");
  const headerTop = header && ["fixed", "sticky"].includes(getComputedStyle(header).position) ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  const page = surface.closest("[data-course-id]");
  const toolbar = page?.querySelector<HTMLElement>("[data-reading-toolbar]");
  return Math.max(headerTop, toolbar?.getBoundingClientRect().bottom ?? 0);
}
