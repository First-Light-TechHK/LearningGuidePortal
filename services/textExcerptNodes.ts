import type { LessonContent } from "@/contracts/lesson-content";
import { imageSources } from "@/contracts/inline-images";
import { textExhibitCardIds } from "@/lib/textExhibitLayout";
import { sanitiseRichHtml } from "./lessonContent";

/** Resolve references from the same sanitised markup the reader can render.
 * The HTML parser discards comments and non-rendered containers. */
export function excerptNodes(content: LessonContent, courseId: string) {
  const activeNodes = content.nodes.filter(node => node.active !== false);
  if (content.type !== "text" || content.previewHtml === undefined) return activeNodes;

  const nodeIds = activeNodes.map(node => node.id);
  const imageUrls = new Set(activeNodes.flatMap(node =>
    node.type === "image" && node.url ? [node.url] : []));
  const clean = (html: string) => sanitiseRichHtml(html, courseId, nodeIds, imageUrls);
  const excerpt = clean(content.previewHtml);
  const ids = textExhibitCardIds(excerpt);
  const linkedIds = textExhibitCardIds(clean(content.html ?? ""));
  const images = new Set(imageSources(excerpt).map(({ src }) => src));
  return activeNodes.filter(node =>
    ids.has(node.id) ||
    (node.id.startsWith("inline-") && !linkedIds.has(node.id) &&
      node.type === "image" && node.url && images.has(node.url)));
}
