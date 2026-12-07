"use client";

import { useRef, useState } from "react";
import type { LessonContent } from "@/contracts/lesson-content";
import type { VideoPlaybackProgress } from "@/contracts/video-progress";
import { lessonVideoProgress, videoSegmentRoots } from "@/lib/lessonVideoSegments";
import { videoCompletionPercent } from "@/lib/videoLessonCompletion";
import { sameVideoSource } from "@/lib/videoLessonPoint";

/** The player emits clip-local events. Only the lesson owns advancement and completion. */
export function useLessonVideoTimeline(
  contents: LessonContent[],
  selected: LessonContent | undefined,
  advance: (next: LessonContent) => boolean,
) {
  const [progress, report] = useState<VideoPlaybackProgress | null>(null);
  const sequence = useRef(0);
  const [ended, setEnded] = useState<{ contentId: string; request: number } | null>(null);
  const roots = videoSegmentRoots(contents);
  const index = roots.findIndex(item => item.videoSegment?.id === selected?.videoSegment?.id);
  const next = index >= 0 ? roots[index + 1] : undefined;
  const position = lessonVideoProgress(roots, selected, progress);

  function finish(event: VideoPlaybackProgress) {
    // The final highlight and ended can arrive in one render, on different points of the same clip.
    const point = contents.find(item => item.id === event.contentId);
    if (!selected || !point || !sameVideoSource(selected, point)) return false;
    if (next) return advance(next);
    report(event);
    setEnded({ contentId: event.contentId, request: ++sequence.current });
    return false;
  }

  return {
    report, finish,
    reset() { report(null); setEnded(null); },
    finalClip: !next,
    endedRequest: ended && ended.contentId === selected?.id ? ended.request : 0,
    percentage: videoCompletionPercent(position) ?? 0,
    // Automatic completion can be saved at 98%, before the last fractional second.
    seconds: Math.round(position?.currentTime ?? 0),
  };
}
