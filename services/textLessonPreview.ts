import { lessonPreviewLimit, previewVideoAllowed } from "@/lib/lessonVideoSegments";
import type { LessonContent } from "@/contracts/lesson-content";
import type { TextLessonPreview } from "@/contracts/text-lesson-preview";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import { excerptNodes } from "./textExcerptNodes";
import { sanitiseLessonContents } from "./lessonContent";
import type { LessonPreviewConfiguration } from "@/contracts/lesson-resources";

export function buildTextLessonPreview(lesson: { contents?: LessonContent[]; body: string; preview?: LessonPreviewConfiguration }, courseId: string, entitled: boolean, mirror?: { origin?: string; adminCourseId?: string }): { contents: LessonContent[]; body: string; textPreview?: TextLessonPreview } {
  const authored = lesson.contents;
  const malformed = authored != null && (!Array.isArray(authored) || authored.some(item => !item || typeof item !== "object"));
  const emptyPreviewIds = new Set<string>();
  // Reject the malformed projection without falling back to an ungated body.
  const source = (malformed ? [] : authored || []).map(({ previewHtml, ...content }) => {
    if (entitled || content.type !== "text") return content;
    if (previewHtml !== undefined) {
      const emptyPreview = previewHtml === null || (typeof previewHtml === "string" && previewHtml.trim() === "");
      if (typeof content.id === "string" && emptyPreview && typeof content.html === "string" && content.html.trim() !== "") {
        emptyPreviewIds.add(content.id);
      }
      return { ...content, html: previewHtml, nodes: excerptNodes({...content, previewHtml}, courseId) };
    }
    // Older Admin projections have neither an excerpt nor separate content
    // items for their headings. Only keep legacy paragraphs that fit one point.
    if (mirror?.adminCourseId && (content.html?.match(/<h1\b/gi)?.length ?? 0) > 1) {
      return { ...content, html: "", nodes: [] };
    }
    return content;
  });
  const contents = sanitiseLessonContents(source, courseId, mirror);
  if (entitled) return { contents, body: lesson.body };
  const cutoff = lessonPreviewLimit(lesson.preview);
  const textPreview = textLessonPreviewPolicy(contents, lesson.preview);
  for (const id of emptyPreviewIds) {
    if (textPreview.points[id] === "full") textPreview.points[id] = "locked";
  }
  return {
    textPreview,
    // Legacy bodies are not an alternative route to an authored Lesson's text.
    body: malformed || authored?.length || lesson.preview ? "" : Array.from(lesson.body).slice(0, Math.ceil(Array.from(lesson.body).length / 2)).join(""),
    contents: contents.map(content => {
      if (content.type === "video") {
        if (!previewVideoAllowed(content, cutoff)) {
          const { id, title, type, mode, videoSegment, startSeconds } = content;
          return { id, title, type, mode, videoSegment, startSeconds, nodes: [] };
        }
        return { ...content, nodes: content.nodes.filter(node => previewVideoAllowed(content, cutoff, node.triggerTime)) };
      }
      return textPreview.points[content.id] === "locked"
        ? { id: content.id, title: content.title, type: content.type, mode: content.mode, nodes: [] }
        : content;
    }),
  };
}
