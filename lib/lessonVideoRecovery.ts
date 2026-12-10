import type { LessonVideoSession } from "./lessonVideoSession";

const BUFFERING_DELAY_MS = 250;
const IDLE_MS = 5_000;
const RECOVERY_PROGRESS_SECONDS = 2;

type Recovery = {
  attempt: "available" | "attempted" | "requires-play";
  position: number;
  played: number;
};
type RecoveryEvent =
  | { type: "play" | "rebase" | "stall"; position: number }
  | { type: "sample"; position: number; playing: boolean };

function transition(state: Recovery, event: RecoveryEvent): [Recovery, ("advanced" | "reload" | "pause")?] {
  const { position } = event;
  switch (event.type) {
    case "play":
      return [{ attempt: "available", position, played: 0 }];
    case "rebase":
      return [{ ...state, position, played: 0 }];
    case "stall":
      if (state.attempt === "available") return [{ attempt: "attempted", position, played: 0 }, "reload"];
      if (state.attempt === "attempted") return [{ attempt: "requires-play", position, played: 0 }, "pause"];
      return [state];
    case "sample": {
      const delta = position - state.position;
      if (!event.playing || delta < 0) return [{ ...state, position, played: 0 }];
      if (delta === 0) return [state];
      const played = state.played + delta;
      const attempt = played >= RECOVERY_PROGRESS_SECONDS ? "available" : state.attempt;
      return [{ attempt, position, played }, "advanced"];
    }
  }
}

type RecoveryControls = {
  onBuffering: (buffering: boolean) => void;
  reload: (media: HTMLVideoElement, allowMutedFallback?: boolean) => Promise<boolean>;
  pause: (media: HTMLVideoElement) => void;
};

/** One watcher per attachment. Only the session decides if its media may play. */
export function watchLessonVideo(
  media: HTMLVideoElement,
  controls: RecoveryControls,
  session: Pick<LessonVideoSession, "watchIntent" | "wantsPlayback">,
) {
  const page = media.ownerDocument;
  let disposed = false;
  let state: Recovery = { attempt: "available", position: media.currentTime, played: 0 };
  let buffering = false;
  let bufferingTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  function update(event: RecoveryEvent) {
    const [next, effect] = transition(state, event);
    state = next;
    return effect;
  }

  function shouldWatch() {
    return !disposed && session.wantsPlayback(media) && media.isConnected && !media.ended && media.playbackRate !== 0
      && (!page.hidden || page.pictureInPictureElement === media);
  }

  function setBuffering(next: boolean) {
    if (buffering === next) return;
    buffering = next;
    controls.onBuffering(next);
  }

  function resetDeadline() {
    clearTimeout(idleTimer);
    idleTimer = undefined;
  }

  function cancelBufferingTimer() {
    clearTimeout(bufferingTimer);
    bufferingTimer = undefined;
  }

  function stop() {
    update({ type: "rebase", position: media.currentTime });
    resetDeadline();
    cancelBufferingTimer();
    setBuffering(false);
  }

  function reload(allowMutedFallback?: boolean) {
    resetDeadline();
    const result = controls.reload(media, allowMutedFallback);
    sync();
    return result;
  }

  function stalled() {
    if (!shouldWatch()) return;
    const effect = update({ type: "stall", position: media.currentTime });
    if (effect === "reload") void reload();
    if (effect === "pause") {
      stop();
      controls.pause(media);
    }
  }

  function needsData() {
    return media.readyState < media.HAVE_FUTURE_DATA && !media.error;
  }

  function sync() {
    if (!shouldWatch() || state.attempt === "requires-play") {
      stop();
      return;
    }
    // Readiness can prevent a flash. Once presented, buffering ends on actual clock
    // progress or loss of playback intent, even if canplay and playing arrived earlier.
    if (!needsData()) cancelBufferingTimer();
    else if (!buffering && bufferingTimer === undefined) {
      bufferingTimer = setTimeout(() => {
        bufferingTimer = undefined;
        if (shouldWatch() && needsData() && !observeTime()) setBuffering(true);
      }, BUFFERING_DELAY_MS);
    }
    // Signals such as playing or stalled cannot postpone an existing deadline.
    if (idleTimer !== undefined) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      // The watchdog and native timeupdate can reach us in either order.
      if (shouldWatch() && !observeTime()) stalled();
    }, IDLE_MS);
  }

  function observeTime() {
    const playing = shouldWatch() && !media.paused && !media.seeking && !media.error;
    if (update({ type: "sample", position: media.currentTime, playing }) !== "advanced") return false;
    resetDeadline();
    cancelBufferingTimer();
    setBuffering(false);
    sync();
    return true;
  }

  function seek() {
    if (state.position !== media.currentTime && !media.error) resetDeadline();
    update({ type: "rebase", position: media.currentTime });
    sync();
  }

  function failed() {
    if (media.error && media.error.code !== media.error.MEDIA_ERR_ABORTED) stalled();
  }

  const listeners = {
    timeupdate: observeTime, play: sync, playing: sync, waiting: sync, stalled: sync, canplay: sync,
    seeking: seek, seeked: seek, ended: sync, emptied: sync, error: failed,
    ratechange: sync, enterpictureinpicture: sync, leavepictureinpicture: sync,
  };
  for (const [name, listener] of Object.entries(listeners)) media.addEventListener(name, listener);
  page.addEventListener("visibilitychange", sync);
  const unsubscribe = session.watchIntent(sync);

  return {
    beginPlayback(current: HTMLVideoElement, allowMutedFallback: boolean) {
      if (disposed || current !== media || !media.isConnected) return;
      const needsReload = state.attempt === "requires-play" || media.error;
      update({ type: "play", position: media.currentTime });
      resetDeadline();
      cancelBufferingTimer();
      if (needsReload) return reload(allowMutedFallback);
      sync();
    },
    dispose() {
      disposed = true;
      unsubscribe();
      stop();
      page.removeEventListener("visibilitychange", sync);
      for (const [name, listener] of Object.entries(listeners)) media.removeEventListener(name, listener);
    },
  };
}
