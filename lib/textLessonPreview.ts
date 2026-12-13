import type { LessonContent } from "@/contracts/lesson-content";
import { imageSources } from "@/contracts/inline-images";
import type { TextLessonPreview } from "@/contracts/text-lesson-preview";
import type { LessonPreviewConfiguration } from "@/contracts/lesson-resources";

export function textLessonPreviewPolicy(contents: LessonContent[], preview?: LessonPreviewConfiguration): TextLessonPreview {
  const points = contents.filter(point => point.active !== false && point.type !== "video");
  const legacy = points.length === 0 && !preview;
  return {
    rule: legacy ? "half-text" : "first-point",
    points: Object.fromEntries(points.map((point, index) => [point.id, index === 0 && point.type === "text" && preview?.textPointCount !== 0 ? "full" : "locked"])),
    legacy,
  };
}

/** A preview must carry only nodes actually present in the published excerpt. */
export function excerptNodes(content: LessonContent) {
  if (content.type !== "text" || content.previewHtml === undefined) return content.nodes;
  const ids = new Set(Array.from(content.previewHtml.matchAll(/<div\b[^>]*?\sdata-exhibit-card=["']([^"']+)["']/gi), match => match[1]));
  const images = new Set(imageSources(content.previewHtml).map(({ src }) => src));
  return content.nodes.filter(node => ids.has(node.id) || (node.type === "image" && node.url && images.has(node.url)));
}
