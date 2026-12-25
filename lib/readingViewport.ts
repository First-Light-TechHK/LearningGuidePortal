/** Reserved space for the always-visible learning header / compact reading navigation.
 * Both the immersive LearningHeader and the upstream first-render compact bar are
 * visible immediately, so anchors and scroll tracking reserve them before reveal. */
export function readingViewportTop(surface: Element) {
  const header = document.querySelector<HTMLElement>("[data-learning-header]") ?? document.querySelector<HTMLElement>(".portal-header");
  const headerTop = header && ["fixed", "sticky"].includes(getComputedStyle(header).position) ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
  const page = surface.closest("[data-course-id]");
  const toolbar = page?.querySelector<HTMLElement>("[data-reading-toolbar]");
  return Math.max(headerTop, toolbar?.getBoundingClientRect().bottom ?? 0);
}
