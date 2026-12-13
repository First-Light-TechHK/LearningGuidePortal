import { playbackDecision } from "./playback-policy";
import { errorDelay, initialClock, stablePlayback, stallDelay, updateClock } from "./recovery-clock";

const BUFFERING_DELAY_MS = 250;

function bufferedThrough(media: HTMLVideoElement) {
  const { buffered, currentTime } = media;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && buffered.end(i) > currentTime) return buffered.end(i);
  }
  return currentTime;
}

export function isUnplayableMediaError(error: MediaError | null) {
  if (!error) return false;
  if (error.code === error.MEDIA_ERR_DECODE) return true;
  // Chromium reports an actual demuxer failure separately from generic
  // source errors, which can include transient HTTP failures (such as 503).
  return error.code === error.MEDIA_ERR_SRC_NOT_SUPPORTED
    && /^PipelineStatus::DEMUXER_ERROR_COULD_NOT_OPEN:/.test(error.message);
}

// Independent of the React component and its session implementation.
export type PlaybackIntent = {
  watchIntent(listener: (requested: boolean) => void): () => void;
  wantsPlayback(media: HTMLVideoElement): boolean;
  recoveryTarget(media: HTMLVideoElement): number | undefined;
};

export type RecoveryControls = {
  onBuffering: (buffering: boolean) => void;
  onRetryReady: (ready: boolean) => void;
  reload: (media: HTMLVideoElement, allowMutedFallback?: boolean) => Promise<boolean>;
  fail: (media: HTMLVideoElement) => void;
};

/** Keep the native request through ordinary buffering and recover a stopped transport at the current playhead. */
export function watchVideo(
  media: HTMLVideoElement,
  controls: RecoveryControls,
  session: PlaybackIntent,
) {
  const page = media.ownerDocument;
  const window = page.defaultView;
  let disposed = false;
  let clock = initialClock(media.currentTime);
  let buffering = false;
  let retryReady = false;
  let accessDenied = false;
  let probedSource: string | undefined;
  let probe: AbortController | undefined;
  let bufferingTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let bufferStall: { timer: ReturnType<typeof setTimeout>; through: number } | undefined;

  function decision() {
    const error = media.error;
    return playbackDecision({
      intended: !disposed && session.wantsPlayback(media),
      connected: media.isConnected, ended: media.ended, rate: media.playbackRate,
      visible: !page.hidden, inPicture: page.pictureInPictureElement === media,
      online: isOnline(), paused: media.paused, seeking: media.seeking,
      restoring: media.seeking && session.recoveryTarget(media) !== undefined,
      played: clock.played, hasFutureData: media.readyState >= media.HAVE_FUTURE_DATA,
      seekOutsideBuffer: media.seeking && media.buffered.length > 0 && bufferedThrough(media) <= media.currentTime,
      error: !error ? "none" : isUnplayableMediaError(error) ? "fatal"
        : error.code === error.MEDIA_ERR_ABORTED ? "interrupted" : "transient",
      denied: accessDenied, canRetry: errorDelay(clock) !== undefined,
    });
  }

  function shouldWatch() {
    return decision().kind !== "idle";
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
    clock = updateClock(clock, { kind: "rebase", position: media.currentTime });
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
    const next = decision();
    return next.kind === "buffering" && next.watchStall;
  }

  function watchBufferStall() {
    const through = bufferedThrough(media);
    if (bufferStall && through <= bufferStall.through) return;
    clearBufferStall();
    const delay = stallDelay(clock);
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
      clock = updateClock(clock, { kind: "retry-stall" });
      void reload();
      sync();
    }, delay);
    bufferStall = { timer, through };
  }

  function recoverError() {
    const error = media.error;
    if (!error || retryTimer !== undefined) return;
    const delay = errorDelay(clock);
    if (delay === undefined) return;
    if (error.code === error.MEDIA_ERR_SRC_NOT_SUPPORTED || error.code === error.MEDIA_ERR_NETWORK) probeAccess();
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      const next = decision();
      if (next.kind !== "buffering" || !next.retryError || media.error !== error) return;
      clock = updateClock(clock, { kind: "retry-error" });
      void reload();
    }, delay);
  }

  function sync() {
    const next = decision();
    if (next.kind === "idle") {
      stopWatching();
      return;
    }
    if (next.kind === "buffering" && next.watchStall) watchBufferStall();
    else clearBufferStall();
    if (next.kind === "failed") {
      stopWatching();
      controls.fail(media);
      return;
    }
    if (next.kind === "manual") {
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
    if (next.kind !== "buffering") clearBufferingTimer();
    else if (!buffering && bufferingTimer === undefined) {
      bufferingTimer = setTimeout(() => {
        bufferingTimer = undefined;
        if (decision().kind === "buffering" && !observeTime()) setBuffering(true);
      }, BUFFERING_DELAY_MS);
    }
    if (next.kind === "buffering" && next.retryError) recoverError();
    else clearRetryTimer();
  }

  function observeTime() {
    const previous = clock;
    const advancing = shouldWatch() && !media.paused && !media.seeking && !media.error;
    clock = updateClock(previous, { kind: "sample", position: media.currentTime, advancing });
    if (!advancing || !(clock.position > previous.position)) return false;
    if (stablePlayback(clock) && (previous.failures || probedSource)) {
      accessDenied = false;
      resetProbe();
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
    clock = updateClock(clock, { kind: "reset" });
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
