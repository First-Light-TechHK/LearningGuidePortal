import type { VideoSession } from "./video-session";

const BUFFERING_DELAY_MS = 250;
const STALLED_BUFFER_RECOVERY_MS = 20_000;
const RECOVERY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const RECOVERY_PROGRESS_SECONDS = 2;

type Timeline = { position: number; played: number };

function sampleTimeline(previous: Timeline, position: number, advancing: boolean): Timeline {
  const delta = position - previous.position;
  return { position, played: advancing && delta >= 0 ? previous.played + delta : 0 };
}

function bufferedThrough(media: HTMLVideoElement) {
  const { buffered, currentTime } = media;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && buffered.end(i) > currentTime) return buffered.end(i);
  }
  return currentTime;
}

function needsData(media: HTMLVideoElement) {
  return Boolean(media.error) || media.readyState < media.HAVE_FUTURE_DATA
    || (media.seeking && media.buffered.length > 0 && bufferedThrough(media) <= media.currentTime);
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
  onRetryReady: (ready: boolean) => void;
  reload: (media: HTMLVideoElement, allowMutedFallback?: boolean) => Promise<boolean>;
  fail: (media: HTMLVideoElement) => void;
};

/** Keep the native request through ordinary buffering and recover a stopped transport at the current playhead. */
export function watchVideo(
  media: HTMLVideoElement,
  controls: RecoveryControls,
  session: Pick<VideoSession, "watchIntent" | "wantsPlayback" | "recoveryTarget">,
) {
  const page = media.ownerDocument;
  const window = page.defaultView;
  let disposed = false;
  let timeline: Timeline = { position: media.currentTime, played: 0 };
  let buffering = false;
  let sourceHasPlayed = false;
  let retryReady = false;
  let retries = 0;
  let bufferBackoff = 0;
  let accessDenied = false;
  let probedSource: string | undefined;
  let probe: AbortController | undefined;
  let bufferingTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let bufferStall: { timer: ReturnType<typeof setTimeout>; through: number } | undefined;

  function shouldWatch() {
    return !disposed && session.wantsPlayback(media) && media.isConnected && !media.ended && media.playbackRate !== 0
      && (!page.hidden || page.pictureInPictureElement === media);
  }

  function setBuffering(next: boolean) {
    if (buffering === next) return;
    buffering = next;
    controls.onBuffering(next);
  }

  function setRetryReady(next: boolean) {
    if (retryReady === next) return;
    retryReady = next;
    controls.onRetryReady(next);
  }

  function resetProbe() {
    probe?.abort();
    probe = undefined;
    probedSource = undefined;
  }

  function probeAccess() {
    const source = media.currentSrc || media.src;
    if (!window?.fetch || !source || probedSource === source) return;
    const url = new URL(source, page.baseURI);
    if (url.origin !== window.location.origin || !["http:", "https:"].includes(url.protocol)) return;

    probedSource = source;
    const controller = new AbortController();
    probe = controller;
    // Native errors may combine HTTP failures and unsupported media under one
    // code. Read only enough to see the same-origin status, without following
    // a redirect to a signed object or holding a response body open.
    void window.fetch(url, {
      headers: { Range: "bytes=0-0" }, cache: "no-store",
      redirect: "manual", credentials: "same-origin", signal: controller.signal,
    }).then(response => {
      void response.body?.cancel().catch(() => {});
      if (controller.signal.aborted || !shouldWatch() || !media.error || (media.currentSrc || media.src) !== source) return;
      if ([401, 403, 404, 410].includes(response.status)) {
        accessDenied = true;
        sync();
      }
    }).catch(() => {
      // Cross-origin status, route changes and transport problems remain ambiguous.
    }).finally(() => {
      if (probe === controller) probe = undefined;
    });
  }

  function clearBufferingTimer() {
    clearTimeout(bufferingTimer);
    bufferingTimer = undefined;
  }

  function clearRetryTimer() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
  }

  function clearBufferStall() {
    clearTimeout(bufferStall?.timer);
    bufferStall = undefined;
  }

  function rebase() {
    timeline = { position: media.currentTime, played: 0 };
  }

  function stopWatching() {
    rebase();
    clearBufferStall();
    clearRetryTimer();
    clearBufferingTimer();
    setBuffering(false);
    setRetryReady(false);
    resetProbe();
  }

  function reload(allowMutedFallback?: boolean) {
    rebase();
    return controls.reload(media, allowMutedFallback);
  }

  function isOnline() {
    return window?.navigator.onLine !== false;
  }

  function canRecoverBufferStall() {
    return shouldWatch() && isOnline() && !media.paused && !media.error && sourceHasPlayed
      && (!media.seeking || session.recoveryTarget(media) !== undefined) && media.readyState < media.HAVE_FUTURE_DATA;
  }

  function watchBufferStall() {
    if (!canRecoverBufferStall()) {
      clearBufferStall();
      return;
    }
    const through = bufferedThrough(media);
    if (bufferStall && through <= bufferStall.through) return;
    clearBufferStall();
    const delay = RECOVERY_DELAYS_MS[bufferBackoff];
    const timer = setTimeout(() => {
      bufferStall = undefined;
      if (!canRecoverBufferStall() || observeTime()) return;
      if (bufferedThrough(media) > through) {
        watchBufferStall();
        return;
      }
      // Some native requests stop after a socket closes without a MediaError.
      // Keep a fresh observation window and reuse the existing backoff, even
      // if a replacement also stalls. Real playback restores the short delay.
      bufferBackoff = Math.min(bufferBackoff + 1, RECOVERY_DELAYS_MS.length - 1);
      void reload();
      sync();
    }, STALLED_BUFFER_RECOVERY_MS + delay);
    bufferStall = { timer, through };
  }

  function recoverError() {
    const error = media.error;
    if (!error || error.code === error.MEDIA_ERR_ABORTED || retryTimer !== undefined || !shouldWatch()) return;
    const delay = RECOVERY_DELAYS_MS[retries];
    if (delay === undefined) return;
    if (error.code === error.MEDIA_ERR_SRC_NOT_SUPPORTED || error.code === error.MEDIA_ERR_NETWORK) probeAccess();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      if (!shouldWatch() || !isOnline() || media.error !== error) return;
      retries++;
      void reload();
    }, delay);
  }

  function sync() {
    if (!shouldWatch()) {
      stopWatching();
      return;
    }
    watchBufferStall();
    if (isUnplayableMediaError(media.error)) {
      stopWatching();
      controls.fail(media);
      return;
    }
    if (media.error && (accessDenied || retries >= RECOVERY_DELAYS_MS.length)) {
      clearRetryTimer();
      clearBufferingTimer();
      setBuffering(false);
      setRetryReady(true);
      probe?.abort();
      return;
    }
    setRetryReady(false);
    // A live window opening is evidence the browser can retry; clock movement is
    // still required to clear an indicator that was already displayed.
    if (!needsData(media)) clearBufferingTimer();
    else if (!buffering && bufferingTimer === undefined) {
      bufferingTimer = setTimeout(() => {
        bufferingTimer = undefined;
        if (shouldWatch() && needsData(media) && !observeTime()) setBuffering(true);
      }, BUFFERING_DELAY_MS);
    }
    if (media.error && isOnline()) recoverError();
    else clearRetryTimer();
  }

  function observeTime() {
    const previous = timeline;
    const advancing = shouldWatch() && !media.paused && !media.seeking && !media.error;
    timeline = sampleTimeline(previous, media.currentTime, advancing);
    if (!advancing || timeline.position <= previous.position) return false;
    if (timeline.played >= RECOVERY_PROGRESS_SECONDS) {
      sourceHasPlayed = true;
      bufferBackoff = 0;
      if (retries > 0 || probedSource) {
        retries = 0;
        accessDenied = false;
        resetProbe();
      }
    }
    clearBufferingTimer();
    clearBufferStall();
    setBuffering(false);
    sync();
    return true;
  }

  function seek() {
    rebase();
    clearBufferStall();
    sync();
  }

  function resetRecovery() {
    retries = 0;
    bufferBackoff = 0;
    accessDenied = false;
    clearRetryTimer();
    clearBufferingTimer();
    clearBufferStall();
    setRetryReady(false);
    resetProbe();
  }

  function connectionAvailable() {
    if (!shouldWatch()) return;
    if (media.error) resetRecovery();
    sync();
  }

  const listeners = {
    timeupdate: observeTime, play: sync, playing: sync, waiting: sync, stalled: sync, canplay: sync, progress: sync,
    seeking: seek, seeked: seek, ended: sync, emptied: sync, error: sync,
    ratechange: sync, enterpictureinpicture: sync, leavepictureinpicture: sync,
  };
  for (const [name, listener] of Object.entries(listeners)) media.addEventListener(name, listener);
  page.addEventListener("visibilitychange", sync);
  window?.addEventListener("online", connectionAvailable);
  window?.addEventListener("offline", sync);
  const unsubscribe = session.watchIntent(sync);

  return {
    beginPlayback(current: HTMLVideoElement, allowMutedFallback: boolean) {
      if (disposed || current !== media || !media.isConnected) return;
      resetRecovery();
      rebase();
      if (media.error) return reload(allowMutedFallback);
      sync();
    },
    sourceUpdated() {
      if (!shouldWatch() || !media.error) return;
      resetRecovery();
      void reload();
    },
    dispose() {
      disposed = true;
      unsubscribe();
      stopWatching();
      page.removeEventListener("visibilitychange", sync);
      window?.removeEventListener("online", connectionAvailable);
      window?.removeEventListener("offline", sync);
      for (const [name, listener] of Object.entries(listeners)) media.removeEventListener(name, listener);
    },
  };
}
