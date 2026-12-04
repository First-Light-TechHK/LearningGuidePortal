import type { LessonContent } from "@/contracts/lesson-content";
import type { TextLessonPreview } from "@/contracts/text-lesson-preview";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import { sanitiseLessonContents } from "./lessonContent";
import type { LessonPreviewConfiguration } from "@/contracts/lesson-resources";

export function buildTextLessonPreview(lesson: { contents?: LessonContent[]; body: string; preview?: LessonPreviewConfiguration }, courseId: string, entitled: boolean, mirror?: { origin?: string; adminCourseId?: string }): { contents: LessonContent[]; body: string; textPreview?: TextLessonPreview } {
  const contents = sanitiseLessonContents(lesson.contents || [], courseId, mirror);
  if (entitled) return { contents, body: lesson.body };
  const textPreview = textLessonPreviewPolicy(contents, lesson.preview);
  return {
    textPreview,
    // Legacy bodies are not an alternative route to an authored Lesson's text.
    body: contents.length || lesson.preview ? "" : Array.from(lesson.body).slice(0, Math.ceil(Array.from(lesson.body).length / 2)).join(""),
    contents: contents.map(content => textPreview.points[content.id] === "locked"
      ? { id: content.id, title: content.title, type: content.type, mode: content.mode, nodes: [] }
      : content),
  };
}
