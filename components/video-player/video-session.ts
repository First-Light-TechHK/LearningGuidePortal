type PlayRequest = {
  result: Promise<boolean>;
  settle: (playing: boolean) => void;
  retryInterruptedSeek: boolean;
};

/** Only the current attachment and current command may change playback intent. */
export class VideoSession {
  private media: HTMLVideoElement | null = null;
  private detach?: () => void;
  private intent = false;
  private intentListener?: (requested: boolean) => void;
  private explicitlyPaused = false;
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

  wantsPlayback(media: HTMLVideoElement) {
    return this.owns(media) && this.intent;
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
    if (!this.owns(media)) return Promise.resolve(false);
    if (this.pending) return this.pending.result;
    this.explicitlyPaused = false;
    let settle!: PlayRequest["settle"];
    const result = new Promise<boolean>(resolve => { settle = resolve; });
    const request = { result, settle, retryInterruptedSeek };
    this.pending = request;
    this.setIntent(true);
    void this.start(media, request, allowMutedFallback);
    return result;
  }

  private async start(media: HTMLVideoElement, request: PlayRequest, allowMutedFallback: boolean) {
    const current = () => this.pending === request && this.owns(media);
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
    const resume = this.intent && (this.pending || this.retryAfterSeek);
    this.invalidate();
    const supersedesRecovery = this.recoveryPosition !== undefined;
    this.recoveryPosition = undefined;
    if (supersedesRecovery || media.currentTime !== position) media.currentTime = position;
    if (resume) void this.play(media, false, true);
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
    this.explicitlyPaused = false;
    this.setIntent(true);
    return true;
  }

  observePause(media: HTMLVideoElement) {
    // An old native pause can arrive after a new chapter command. Explicit UI
    // pauses always call pause() directly and therefore cancel pending retries.
    if (!this.owns(media) || !media.paused || media.error || this.retryAfterSeek || this.pending?.retryInterruptedSeek) return;
    this.pause(media);
  }

  recover(media: HTMLVideoElement, source: string | undefined, allowMutedFallback = false) {
    if (!this.owns(media)) return Promise.resolve(false);
    this.invalidate();
    const position = media.seeking ? this.recoveryPosition ?? media.currentTime : media.currentTime;
    const rate = media.playbackRate;
    this.recoveryPosition = position;
    if (source !== undefined && media.getAttribute("src") !== source) media.src = source;
    // Restore the resource's default position before any media callbacks run.
    media.defaultPlaybackRate = rate;
    media.load();
    media.currentTime = position;
    media.playbackRate = rate;
    return this.play(media, allowMutedFallback, true);
  }

  recoveryTarget(media: HTMLVideoElement) {
    return this.owns(media) ? this.recoveryPosition : undefined;
  }

  observeTime(media: HTMLVideoElement) {
    const position = this.recoveryTarget(media);
    if (position === undefined || media.seeking || media.paused || media.error || media.readyState < media.HAVE_CURRENT_DATA) return;
    if (media.currentTime > position + 0.05) this.recoveryPosition = undefined;
  }

  finishRecoverySeek(media: HTMLVideoElement) {
    const position = this.recoveryTarget(media);
    if (position === undefined) return false;
    if (media.seeking) return true;
    this.recoveryPosition = undefined;
    return Math.abs(media.currentTime - position) < 0.05;
  }
}
