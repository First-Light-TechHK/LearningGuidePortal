import type { VideoPlayerLabels } from "@/components/video-player/VideoPlayer";
import { lessonMessages, type LessonLocale } from "@/messages/lesson-authoring";

export function videoPlayerLabels(locale: LessonLocale): VideoPlayerLabels {
  return lessonMessages(locale);
}
