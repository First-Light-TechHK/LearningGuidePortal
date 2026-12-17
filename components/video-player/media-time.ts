export function playbackDuration(media: Pick<HTMLMediaElement, "duration" | "seekable">): number {
  if (Number.isFinite(media.duration) && media.duration > 0) return media.duration;
  const end = media.seekable.length ? media.seekable.end(media.seekable.length - 1) : 0;
  return Number.isFinite(end) && end > 0 ? end : 0;
}
