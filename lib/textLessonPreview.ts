import type { LessonContent } from "@/contracts/lesson-content";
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
