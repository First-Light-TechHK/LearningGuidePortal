type PlaybackHold = "exhibit" | "trial" | "page";

/** A lesson may postpone playback or a segment transition while its UI is open. */
export class LessonPlaybackPolicy {
  private ended = false;
  private deferredEnd: (() => void) | null = null;
  private readonly holds = new Set<PlaybackHold>();

  constructor(private readonly pause: () => void) {}

  reset() {
    this.cancelEnd();
    this.holds.clear();
  }

  finish(onEnd: () => void) {
    if (this.holds.has("trial") || this.holds.has("page") || this.ended) return false;
    this.ended = true;
    this.deferredEnd = onEnd;
    this.pause();
    return true;
  }

  hasDeferredEnd() {
    return this.deferredEnd !== null;
  }

  completeEnd() {
    if (this.holds.size) return;
    const onEnd = this.deferredEnd;
    this.deferredEnd = null;
    onEnd?.();
  }

  cancelEnd() {
    this.ended = false;
    this.deferredEnd = null;
  }

  canPlay() {
    return this.holds.size === 0;
  }

  suspend(reason: PlaybackHold) {
    const changed = !this.holds.has(reason);
    this.holds.add(reason);
    if (reason === "trial") this.cancelEnd();
    this.pause();
    return changed;
  }

  release(reason: PlaybackHold) {
    this.holds.delete(reason);
  }
}
