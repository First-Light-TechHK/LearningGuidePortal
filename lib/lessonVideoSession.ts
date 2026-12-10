type PlaybackHold = "exhibit" | "trial" | "page";
type PlayRequest = {
  result: Promise<boolean>;
  settle: (playing: boolean) => void;
  retryInterruptedSeek: boolean;
};

/** Only the current attachment and current command may change the lesson's playback intent. */
export class LessonVideoSession {
  private media: HTMLVideoElement | null = null;
  private detach?: () => void;
  private intent = false;
  private intentListener?: (requested: boolean) => void;
  private explicitlyPaused = false;
  private ended = false;
  private deferredEnd: (() => void) | null = null;
  private readonly holds = new Set<PlaybackHold>();
  private pending: PlayRequest | null = null;
  private retryAfterSeek: (() => void) | null = null;
  private recoveryPosition: number | undefined;

  constructor(private readonly onIntentChange: (playing: boolean) => void) {}

  watchIntent(listener: (requested: boolean) => void) {
    this.intentListener = listener;
    listener(this.intent);
    return () => { if (this.intentListener === listener) this.intentListener = undefined; };
  }

  attach(media: HTMLVideoElement) {
    this.detach?.();
    this.media = media;
    this.explicitlyPaused = false;
    const detach = () => {
      if (this.detach !== detach) return;
      this.detach = undefined;
      this.cancelEnd(media);
      this.holds.clear();
      this.recoveryPosition = undefined;
      this.media = null;
      this.invalidate();
      this.setIntent(false);
      media.pause();
    };
    this.detach = detach;
    return detach;
  }

  owns(media: HTMLVideoElement) {
    return this.media === media;
  }

  canPlay(media: HTMLVideoElement) {
    return this.owns(media) && this.holds.size === 0;
  }

  wantsPlayback(media: HTMLVideoElement) {
    return this.intent && this.canPlay(media);
  }

  private setIntent(playing: boolean) {
    if (this.intent === playing) return;
    this.intent = playing;
    this.intentListener?.(playing);
    this.onIntentChange(playing);
  }

  private invalidate() {
    // Native play() may never settle on a hung connection. Release our caller now.
    this.pending?.settle(false);
    this.pending = null;
    this.retryAfterSeek = null;
  }

  play(media: HTMLVideoElement, allowMutedFallback = false, retryInterruptedSeek = false): Promise<boolean> {
    if (!this.canPlay(media)) return Promise.resolve(false);
    if (this.pending) return this.pending.result;
    this.explicitlyPaused = false;
    this.cancelEnd(media);
    let settle!: PlayRequest["settle"];
    const result = new Promise<boolean>(resolve => { settle = resolve; });
    const request = { result, settle, retryInterruptedSeek };
    this.pending = request;
    this.setIntent(true);
    void this.start(media, request, allowMutedFallback);
    return result;
  }

  private async start(media: HTMLVideoElement, request: PlayRequest, allowMutedFallback: boolean) {
    const current = () => this.pending === request && this.canPlay(media);
    if (!current()) return;
    try {
      try { await media.play(); }
      catch (error) {
        if (!current() || !allowMutedFallback || !(error instanceof DOMException) || error.name !== "NotAllowedError") throw error;
        media.muted = true;
        await media.play();
      }
      if (current()) request.settle(!media.paused && !media.ended);
    } catch (error) {
      if (!current()) return;
      if (request.retryInterruptedSeek && error instanceof DOMException && error.name === "AbortError") {
        this.retryAfterSeek = () => { void this.play(media, allowMutedFallback); };
      } else if (media.paused && !media.error) {
        this.setIntent(false);
      }
      request.settle(false);
    } finally {
      if (this.pending === request) {
        this.pending = null;
        this.resumeWhenReady(media);
      }
    }
  }

  resumeWhenReady(media: HTMLVideoElement) {
    if (this.pending || !this.owns(media) || media.seeking || media.readyState < media.HAVE_CURRENT_DATA) return;
    const retry = this.retryAfterSeek;
    this.retryAfterSeek = null;
    retry?.();
  }

  seek(media: HTMLVideoElement, position: number) {
    if (!this.owns(media)) return;
    this.invalidate();
    this.cancelEnd(media);
    this.recoveryPosition = undefined;
    if (media.currentTime !== position) media.currentTime = position;
  }

  pause(media: HTMLVideoElement) {
    if (!this.owns(media)) return;
    this.invalidate();
    this.explicitlyPaused = true;
    this.setIntent(false);
    media.pause();
  }

  observePlay(media: HTMLVideoElement) {
    if (!this.owns(media) || (media.paused && this.explicitlyPaused)) return false;
    if (this.holds.size) {
      this.pause(media);
      return false;
    }
    this.explicitlyPaused = false;
    this.cancelEnd(media);
    this.setIntent(true);
    return true;
  }

  observePause(media: HTMLVideoElement) {
    // An old native pause can arrive after a new chapter command. Explicit UI
    // pauses always call pause() directly and therefore cancel pending retries.
    if (!this.owns(media) || !media.paused || media.error || this.retryAfterSeek || this.pending?.retryInterruptedSeek) return;
    this.pause(media);
  }

  finish(media: HTMLVideoElement, onEnd: () => void) {
    if (!this.owns(media) || this.holds.has("trial") || this.holds.has("page") || this.ended) return false;
    this.ended = true;
    this.deferredEnd = onEnd;
    this.pause(media);
    return true;
  }

  hasDeferredEnd(media: HTMLVideoElement) {
    return this.owns(media) && this.deferredEnd !== null;
  }

  completeEnd(media: HTMLVideoElement) {
    if (!this.owns(media) || this.holds.size) return;
    const onEnd = this.deferredEnd;
    this.deferredEnd = null;
    onEnd?.();
  }

  cancelEnd(media: HTMLVideoElement) {
    if (!this.owns(media)) return;
    this.ended = false;
    this.deferredEnd = null;
  }

  suspend(media: HTMLVideoElement, reason: PlaybackHold) {
    if (!this.owns(media)) return false;
    const changed = !this.holds.has(reason);
    this.holds.add(reason);
    if (reason === "trial") this.cancelEnd(media);
    this.pause(media);
    return changed;
  }

  release(media: HTMLVideoElement, reason: PlaybackHold) {
    if (this.owns(media)) this.holds.delete(reason);
  }

  recover(media: HTMLVideoElement, source: string, allowMutedFallback = false) {
    if (!this.canPlay(media)) return Promise.resolve(false);
    this.invalidate();
    const position = media.currentTime;
    const rate = media.playbackRate;
    this.recoveryPosition = position;
    if (media.getAttribute("src") !== source) media.src = source;
    // Restore the resource's default position before any media callbacks run.
    media.defaultPlaybackRate = rate;
    media.load();
    media.currentTime = position;
    media.playbackRate = rate;
    return this.play(media, allowMutedFallback, true);
  }

  finishRecoverySeek(media: HTMLVideoElement) {
    const position = this.recoveryPosition;
    this.recoveryPosition = undefined;
    return position !== undefined && Math.abs(media.currentTime - position) < 0.05;
  }
}
