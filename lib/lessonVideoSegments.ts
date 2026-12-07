import type { LessonPreviewConfiguration } from "@/contracts/lesson-resources";
import type { VideoPlaybackProgress } from "@/contracts/video-progress";
import type { LessonContent, VideoSegmentIdentity } from "@/contracts/lesson-content";

/** Same default for the catalogue, public player, media permissions and study events. */
export function lessonPreviewLimit(preview?: Pick<LessonPreviewConfiguration, "videoLimitSeconds">) {
  return preview?.videoLimitSeconds ?? 600;
}

export function parseVideoSegmentIdentity(value: unknown): VideoSegmentIdentity | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, index, offsetSeconds, durationSeconds } = value as Partial<VideoSegmentIdentity>;
  if (typeof id !== "string" || !/^[a-zA-Z0-9:_-]{1,128}$/.test(id) ||
    typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 ||
    typeof offsetSeconds !== "number" || !Number.isSafeInteger(offsetSeconds) || offsetSeconds < 0 ||
    (durationSeconds !== null && (typeof durationSeconds !== "number" || !Number.isSafeInteger(durationSeconds) || durationSeconds < 1))) return undefined;
  return { id, index, offsetSeconds, durationSeconds };
}

export function videoSegmentRoots(contents: LessonContent[]): LessonContent[] {
  return contents.filter(content => content.active !== false && content.type === "video" && content.videoSegment && content.startSeconds === undefined)
    .sort((a, b) => a.videoSegment!.index - b.videoSegment!.index);
}

/** Media times and exhibit triggers are clip-local. Only the lesson timeline adds offsets. */
export function segmentTrialLimit(content: LessonContent, lessonLimit: number) {
  return Math.max(0, lessonLimit - (content.videoSegment?.offsetSeconds ?? 0));
}

export function previewVideoAllowed(content: LessonContent, limitSeconds: number, startSeconds = content.startSeconds ?? 0): boolean {
  if (content.type !== "video") return true;
  return Number.isFinite(startSeconds) && startSeconds >= 0 && startSeconds < segmentTrialLimit(content, limitSeconds);
}

/** Ignore callbacks from a previous point. Unknown metadata must never signal completion. */
export function lessonVideoProgress(roots: LessonContent[], selected: LessonContent | undefined, progress: VideoPlaybackProgress | null): VideoPlaybackProgress | null {
  if (!selected || !progress || progress.contentId !== selected.id || selected.type !== "video") return null;
  const segment = selected.videoSegment;
  if (!segment) return progress;
  const last = roots.at(-1)?.videoSegment;
  if (!last || !Number.isFinite(progress.currentTime) || progress.currentTime < 0) return null;
  // Use the actual final video duration when available, including fractional seconds.
  const finalDuration = last.id === segment.id ? progress.duration : last.durationSeconds;
  const duration = finalDuration && Number.isFinite(finalDuration) && finalDuration > 0 ? last.offsetSeconds + finalDuration : 0;
  return { contentId: selected.id, currentTime: segment.offsetSeconds + progress.currentTime, duration };
}
