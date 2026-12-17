import type { VideoPlaybackProgress } from "@/contracts/video-progress";

export { playbackDuration } from "@/components/video-player/media-time";

export function videoCompletionPercent(progress: VideoPlaybackProgress | null): number | null {
  if (!progress || !Number.isFinite(progress.duration) || progress.duration <= 0 || !Number.isFinite(progress.currentTime) || progress.currentTime < 0) return null;
  return Math.min(100, progress.currentTime / progress.duration * 100);
}
