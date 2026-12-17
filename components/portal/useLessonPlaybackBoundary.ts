"use client";
import { useRef, type RefObject } from "react";

/** A page action must also cancel requests that have not started native playback yet. */
export function useLessonPlaybackBoundary(root: RefObject<HTMLElement | null>, blocked: boolean) {
  const interrupt = useRef<(() => void) | null>(null);
  function pauseAll() {
    interrupt.current?.();
    root.current?.querySelectorAll<HTMLMediaElement>("video,audio").forEach(media => {
      if (!media.paused) media.pause();
    });
  }
  return { interrupt, blocked, pauseAll };
}

export type LessonPlaybackBoundary = ReturnType<typeof useLessonPlaybackBoundary>;
