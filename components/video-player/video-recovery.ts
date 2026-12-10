import type { VideoSession } from "./video-session";

const BUFFERING_DELAY_MS = 250;
const RECOVERY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const RECOVERY_PROGRESS_SECONDS = 2;

type Timeline = { position: number; played: number };

function sampleTimeline(previous: Timeline, position: number, advancing: boolean): Timeline {
  const delta = position - previous.position;
  return { position, played: advancing && delta >= 0 ? previous.played + delta : 0 };
}

function needsData(media: HTMLVideoElement) {
  if (media.error || media.readyState < media.HAVE_FUTURE_DATA) return true;
  if (!media.seeking || !media.buffered.length) return false;
  for (let i = 0; i < media.buffered.length; i++) {
    if (media.buffered.start(i) <= media.currentTime && media.buffered.end(i) > media.currentTime) return false;
  }
  return true;
}

export function isUnplayableMediaError(error: MediaError | null) {
  if (!error) return false;
  if (error.code === error.MEDIA_ERR_DECODE) return true;
  // Chromium reports an actual demuxer failure separately from generic
  // source errors, which can include transient HTTP failures (such as 503).
  return error.code === error.MEDIA_ERR_SRC_NOT_SUPPORTED
    && /^PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN:/.test(error.message);
}

type RecoveryControls = {
  onBuffering: (buffering: boolean) => void;
  reload: (media: HTMLVideoElement, allowMutedFallback?: boolean) => Promise<boolean>;
  fail: (media: HTMLVideoElement) => void;
};

/** Buffering belongs to the browser's current request. Reload only after it reports a failure. */
export function watchVideo(
  media: HTMLVideoElement,
  controls: RecoveryControls,
  session: Pick<VideoSession, "watchIntent" | "wantsPlayback">,
) {
  const page = media.ownerDocument;
  const window = page.defaultView;
  let disposed = false;
  let timeline: Timeline = { position: media.currentTime, played: 0 };
  let buffering = false;
  let retries = 0;
  let bufferingTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function shouldWatch() {
    return !disposed && session.wantsPlayback(media) && media.isConnected && !media.ended && media.playbackRate !== 0
      && (!page.hidden || page.pictureInPictureElement === media);
  }

  function setBuffering(next: boolean) {
    if (buffering === next) return;
    buffering = next;
    controls.onBuffering(next);
  }

  function clearBufferingTimer() {
    clearTimeout(bufferingTimer);
    bufferingTimer = undefined;
  }

  function clearRetryTimer() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  function rebase() {
    timeline = { position: media.currentTime, played: 0 };
  }

  function stopWatching() {
    rebase();
    clearRetryTimer();
    clearBufferingTimer();
    setBuffering(false);
  }

  function reload(allowMutedFallback?: boolean) {
    rebase();
    return controls.reload(media, allowMutedFallback);
  }

  function recoverError() {
    const error = media.error;
    if (!error || error.code === error.MEDIA_ERR_ABORTED || retryTimer !== undefined || !shouldWatch()) return;
    const delay = RECOVERY_DELAYS_MS[retries];
    if (isUnplayableMediaError(error)) {
      stopWatching();
      controls.fail(media);
      return;
    }
    // A timeout or an ambiguous source error cannot prove permanent failure. An online
    // event or changed URL can restart this bounded batch without asking for another Play.
    if (delay === undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!shouldWatch() || media.error !== error) return;
      retries++;
      void reload();
    }, delay);
  }

  function sync() {
    if (!shouldWatch()) {
      stopWatching();
      return;
    }
    // A live window opening is evidence the browser can retry; clock movement is
    // still required to clear an indicator that was already displayed.
    if (!needsData(media)) clearBufferingTimer();
    else if (!buffering && bufferingTimer === undefined) {
      bufferingTimer = setTimeout(() => {
        bufferingTimer = undefined;
        if (shouldWatch() && needsData(media) && !observeTime()) setBuffering(true);
      }, BUFFERING_DELAY_MS);
    }
    if (media.error) recoverError();
    else clearRetryTimer();
  }

  function observeTime() {
    const previous = timeline;
    const advancing = shouldWatch() && !media.paused && !media.seeking && !media.error;
    timeline = sampleTimeline(previous, media.currentTime, advancing);
    if (!advancing || timeline.position <= previous.position) return false;
    if (timeline.played >= RECOVERY_PROGRESS_SECONDS) retries = 0;
    clearBufferingTimer();
    setBuffering(false);
    sync();
    return true;
  }

  function seek() {
    rebase();
    sync();
  }

  function connectionAvailable() {
    if (!shouldWatch() || !media.error) return;
    clearRetryTimer();
    retries = 0;
    recoverError();
  }

  const listeners = {
    timeupdate: observeTime, play: sync, playing: sync, waiting: sync, stalled: sync, canplay: sync, progress: sync,
    seeking: seek, seeked: seek, ended: sync, emptied: sync, error: sync,
    ratechange: sync, enterpictureinpicture: sync, leavepictureinpicture: sync,
  };
  for (const [name, listener] of Object.entries(listeners)) media.addEventListener(name, listener);
  page.addEventListener("visibilitychange", sync);
  window?.addEventListener("online", connectionAvailable);
  const unsubscribe = session.watchIntent(sync);

  return {
    beginPlayback(current: HTMLVideoElement, allowMutedFallback: boolean) {
      if (disposed || current !== media || !media.isConnected) return;
      retries = 0;
      clearRetryTimer();
      clearBufferingTimer();
      rebase();
      if (media.error) return reload(allowMutedFallback);
      sync();
    },
    sourceUpdated: connectionAvailable,
    dispose() {
      disposed = true;
      unsubscribe();
      stopWatching();
      page.removeEventListener("visibilitychange", sync);
      window?.removeEventListener("online", connectionAvailable);
      for (const [name, listener] of Object.entries(listeners)) media.removeEventListener(name, listener);
    },
  };
}
