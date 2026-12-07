import type { LessonContent } from "@/contracts/lesson-content";

/** Re-signing the same S3 object must not create a new video. Keep functional query parameters. */
export function sourceKey(url: string) {
  if (!/[?&]x-amz-/i.test(url)) return url;
  const separator = url.indexOf("?");
  if (separator < 0) return url;
  const path = url.slice(0, separator);
  const params = new URLSearchParams(url.slice(separator + 1));
  for (const key of [...params.keys()]) if (/^x-amz-/i.test(key)) params.delete(key);
  return params.size ? path + "?" + params.toString() : path;
}

export function sameVideoSource(left: LessonContent, right: LessonContent) {
  return left.type === "video" && right.type === "video" && Boolean(left.url && right.url)
    && left.videoSegment?.id === right.videoSegment?.id
    && (left.url === right.url || sourceKey(left.url!) === sourceKey(right.url!));
}

/** The segment root owns the intro only until the first authored point. */
export function videoLessonPoint(contents: LessonContent[], selected: LessonContent, time: number): LessonContent {
  if (selected.type !== "video" || !selected.url || !Number.isFinite(time) || time < 0) return selected;
  let current = selected;
  let start = (selected.startSeconds ?? 0) <= time ? selected.startSeconds ?? 0 : -1;
  for (const point of contents) {
    const position = point.startSeconds ?? 0;
    if (point.active === false || !Number.isFinite(position) || position < 0 || position > time || !sameVideoSource(point, selected)) continue;
    const authoredAtRoot = selected.videoSegment && position === start && current.startSeconds === undefined && point.startSeconds !== undefined;
    if (position > start || authoredAtRoot) {
      current = point;
      start = position;
    }
  }
  return current;
}
