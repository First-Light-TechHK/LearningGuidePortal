// This module has no DOM, timers, course identity or network effects. Sample the
// current media before every transition, including delayed callbacks.
export type PlaybackFacts = Readonly<{
  intended: boolean;
  connected: boolean;
  ended: boolean;
  rate: number;
  visible: boolean;
  inPicture: boolean;
  online: boolean;
  paused: boolean;
  seeking: boolean;
  restoring: boolean;
  played: boolean;
  hasFutureData: boolean;
  seekOutsideBuffer: boolean;
  error: "none" | "fatal" | "interrupted" | "transient";
  denied: boolean;
  canRetry: boolean;
}>;

export type PlaybackDecision =
  | { kind: "idle" | "failed" | "manual" | "ready" }
  | { kind: "buffering"; watchStall: boolean; retryError: boolean };

export function playbackDecision(f: PlaybackFacts): PlaybackDecision {
  if (!f.intended || !f.connected || f.ended || f.rate === 0 || (!f.visible && !f.inPicture))
    return { kind: "idle" };
  if (f.error === "fatal") return { kind: "failed" };
  if (f.error !== "none") {
    if (f.denied || !f.canRetry) return { kind: "manual" };
    return { kind: "buffering", watchStall: false, retryError: f.online && f.error === "transient" };
  }
  if (f.hasFutureData && !f.seekOutsideBuffer) return { kind: "ready" };
  return {
    kind: "buffering", retryError: false,
    watchStall: f.online && !f.paused && f.played && (!f.seeking || f.restoring) && !f.hasFutureData,
  };
}
