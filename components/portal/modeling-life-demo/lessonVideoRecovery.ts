import type { LessonVideoSession } from "./lessonVideoSession";

// Network and decoder events are hints. A playing video must advance its clock.
const IDLE_MS = 5_000;
const RECOVERY_PROGRESS_SECONDS = 2;

/** A seek changes the origin of the measurement. Only uninterrupted playback
 * earns another automatic recovery, regardless of where the user moved. */
class PlaybackProgress {
  private advanced = false;
  private recovering = false;
  private played = 0;

  constructor(private position: number) {}

  rebase(position: number) {
    const moved = this.position !== position;
    this.position = position;
    this.played = 0;
    return moved;
  }

  retry(position: number) {
    this.recovering = true;
    this.rebase(position);
  }

  observe(position: number, playing: boolean) {
    const delta = position - this.position;
    this.position = position;
    if (!playing || delta < 0) this.played = 0;
    if (!playing || delta <= 0) return false;
    this.advanced = true;
    this.played += delta;
    if (this.played >= RECOVERY_PROGRESS_SECONDS) this.recovering = false;
    return true;
  }

  canRecover() {
    return this.advanced && !this.recovering && this.position > 0;
  }
}

export function watchLessonVideo(
  media: HTMLVideoElement,
  offerRetry: (action: (() => void) | null) => void,
  recover: (media: HTMLVideoElement) => void,
  session?: Pick<LessonVideoSession, "watchIntent">,
) {
  const page = media.ownerDocument;
  let disposed = false;
  let requested = false;
  const progress = new PlaybackProgress(media.currentTime);
  let retry: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function shouldPlay() {
    return !disposed && media.isConnected && (requested || !media.paused) && !media.ended && !media.error
      && media.playbackRate !== 0 && (!page.hidden || page.pictureInPictureElement === media);
  }

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    if (retry) {
      retry = null;
      offerRetry(null);
    }
  }

  function reload() {
    cancel();
    progress.retry(media.currentTime);
    recover(media);
    arm();
  }

  function showRetry() {
    if (retry || disposed) return;
    cancel();
    const action = () => {
      if (retry === action && !disposed && media.isConnected && (media.error || shouldPlay())) reload();
    };
    retry = action;
    offerRetry(action);
  }

  function arm() {
    if (timer !== undefined || retry || !shouldPlay()) return;
    const position = media.currentTime;
    timer = setTimeout(() => {
      timer = undefined;
      if (!shouldPlay()) return;
      // Timer delivery and native timeupdate can occur in either order.
      if (media.currentTime !== position) {
        observeTime();
        arm();
        return;
      }
      if (media.paused || media.seeking || !progress.canRecover()) showRetry();
      else reload();
    }, IDLE_MS);
  }

  function observeTime() {
    if (progress.observe(media.currentTime, shouldPlay() && !media.paused && !media.seeking)) {
      cancel();
      arm();
    }
  }

  function seek() {
    if (progress.rebase(media.currentTime) && !media.error) cancel();
    arm();
  }

  function pause() {
    // A browser-generated pause after an error must not hide the retry action.
    if (!requested && media.paused && !media.error) cancel();
  }

  function failed() {
    if (media.error && media.error.code !== MediaError.MEDIA_ERR_ABORTED) showRetry();
  }

  function visibility() {
    if (media.error) return;
    if (!shouldPlay()) cancel();
    else arm();
  }

  // Repeated playing/progress/stalled signals must never postpone an existing deadline.
  const listeners = {
    timeupdate: observeTime, play: arm, playing: arm, waiting: arm, stalled: arm,
    seeking: seek, seeked: seek, pause, ended: cancel, emptied: visibility,
    error: failed, ratechange: visibility, enterpictureinpicture: visibility, leavepictureinpicture: visibility,
  };
  for (const [name, listener] of Object.entries(listeners)) media.addEventListener(name, listener);
  page.addEventListener("visibilitychange", visibility);
  // A seek can interrupt play() while native playback is still paused. A missing
  // seeked/canplay must not leave the user waiting without a retry action.
  const unsubscribe = session?.watchIntent(playing => {
    requested = playing;
    visibility();
  });
  if (media.error) failed();
  else arm();
  return () => {
    disposed = true;
    unsubscribe?.();
    cancel();
    page.removeEventListener("visibilitychange", visibility);
    for (const [name, listener] of Object.entries(listeners)) media.removeEventListener(name, listener);
  };
}
