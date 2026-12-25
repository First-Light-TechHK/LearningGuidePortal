import type { LessonContent } from "@/contracts/lesson-content";
import type { TextLessonPreview } from "@/contracts/text-lesson-preview";
import type { LessonPreviewConfiguration } from "@/contracts/lesson-resources";

export type TextPointPreview = "full" | "locked";

/** A projected excerpt is readable only when it contains non-blank markup. */
export function previewHtmlState(previewHtml: unknown): TextPointPreview {
  return typeof previewHtml === "string" && previewHtml.trim() ? "full" : "locked";
}

/**
 * Preview access for a lesson. Newer Admin projections split text into one
 * content per heading and state each content's boundary with `previewHtml`:
 * a non-blank excerpt is readable and an empty one is locked. Projections
 * without `previewHtml` retain the first-point rule. `excerptStates` supplies
 * the per-content state after `buildTextLessonPreview` consumes the excerpts
 * and sanitisation drops the raw property.
 */
export function textLessonPreviewPolicy(
  contents: LessonContent[],
  preview?: LessonPreviewConfiguration,
  excerptStates?: ReadonlyMap<string, TextPointPreview>,
): TextLessonPreview {
  const points = contents.filter(point => point.active !== false && point.type !== "video");
  const legacy = points.length === 0 && !preview;
  return {
    rule: legacy ? "half-text" : "first-point",
    points: Object.fromEntries(points.map((point, index) => {
      const excerptState = excerptStates?.get(point.id) ?? (
        point.type === "text" && point.previewHtml !== undefined
          ? previewHtmlState(point.previewHtml)
          : undefined
      );
      return [point.id, excerptState ?? (index === 0 && point.type === "text" && preview?.textPointCount !== 0 ? "full" : "locked")];
    })),
    legacy,
  };
}
