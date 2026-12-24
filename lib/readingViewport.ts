/** The immersive learning header is sticky and always visible, so restored anchors and scroll tracking reserve its height. */
export function readingViewportTop(surface: Element) {
  const header = document.querySelector<HTMLElement>("[data-learning-header]") ?? document.querySelector<HTMLElement>(".portal-header");
  const headerTop = header && ["fixed", "sticky"].includes(getComputedStyle(header).position) ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  const page = surface.closest("[data-course-id]");
  const toolbar = page?.querySelector<HTMLElement>("[data-reading-toolbar]");
  const breadcrumb = page?.querySelector("[data-lesson-breadcrumb]");
  // Compatibility with the legacy scroll-triggered reading bar as well as the always-visible header.
  const toolbarVisible = toolbar?.dataset.visible === "true" || Boolean(breadcrumb && breadcrumb.getBoundingClientRect().bottom <= 0);
  return Math.max(headerTop, toolbar && toolbarVisible ? toolbar.getBoundingClientRect().bottom : 0);
}

export function readingTargetTop(surface: Element, targetTop: number, gap = 12) {
  const page = surface.closest("[data-course-id]");
  const toolbar = page?.querySelector<HTMLElement>("[data-reading-toolbar]");
  const breadcrumb = page?.querySelector<HTMLElement>("[data-lesson-breadcrumb]");
  if (!toolbar || !breadcrumb) return readingViewportTop(surface);
  const height = toolbar.getBoundingClientRect().height;
  // A sticky header always reserves its height; the comparison keeps the legacy
  // compact bar's reveal behavior when the header sits in normal flow.
  return targetTop - height - gap >= breadcrumb.getBoundingClientRect().bottom
    ? Math.max(height, readingViewportTop(surface)) : readingViewportTop(surface);
}
