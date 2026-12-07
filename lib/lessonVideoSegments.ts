import type { LessonContent, VideoSegmentIdentity } from "@/contracts/lesson-content";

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
  return contents.filter(content => content.videoSegment && content.startSeconds === undefined)
    .sort((a, b) => a.videoSegment!.index - b.videoSegment!.index);
}

export function previewVideoAllowed(content: LessonContent, limitSeconds: number, startSeconds = content.startSeconds ?? 0): boolean {
  return !content.videoSegment || content.videoSegment.offsetSeconds + startSeconds < limitSeconds;
}
