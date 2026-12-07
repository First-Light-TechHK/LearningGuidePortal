// Only auto-reload an interrupted playback. A slow first frame or terminal
// media failure needs a user decision, never an automatic retry loop.
const IDLE_MS = 5_000;

export function watchLessonVideo(media: HTMLVideoElement, offerRetry: (action: (() => void) | null) => void) {
  // A chapter or bookmark sets currentTime before the first frame is available.
  let hasPlayed = !media.paused && media.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA;
  let retryVisible = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryAt: number | undefined;
  function cancel() {
    if (retryVisible) {
      retryVisible = false;
      offerRetry(null);
    }
    clearTimeout(timer);
    timer = undefined;
  }
  function blocked() {
    return media.isConnected && !media.paused && !media.ended && !media.error
      && media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA;
  }
  // An unfinished seek may never fire seeked. Start the clock at the latest
  // destination, and let incoming bytes extend the wait even before it decodes.
  function restart() {
    cancel();
    waiting();
  }
  function progress() {
    if (timer !== undefined) restart();
  }
  function showRetry() {
    cancel();
    retryVisible = true;
    offerRetry(() => { if (retryVisible && media.isConnected) reload(); });
  }
  function failed() {
    if (media.error && media.error.code !== MediaError.MEDIA_ERR_ABORTED) showRetry();
  }
  function playing() {
    hasPlayed = true;
    cancel();
  }
  function paused() {
    // A terminal error is followed by a browser-generated pause. Keep its retry action.
    if (!media.error) cancel();
  }
  function reload() {
    cancel();
    // Set the default start position synchronously so bookmarks, trial checks
    // and chapter selection never observe a restart at 0.
    retryAt = media.currentTime;
    const rate = media.playbackRate;
    media.load();
    media.currentTime = retryAt;
    media.playbackRate = rate;
    void media.play().catch(() => { /* A pause or navigation can supersede this attempt. */ });
  }
  function waiting() {
    if (timer !== undefined || retryVisible || !blocked()) return;
    const position = media.currentTime;
    timer = setTimeout(() => {
      timer = undefined;
      if (!blocked()) return;
      if (media.currentTime !== position) return waiting();
      // Do not keep reloading the same stalled interval. The learner can
      // retry explicitly, or leave the current connection open to catch up.
      if (!hasPlayed || position === 0 || (retryAt !== undefined && Math.abs(position - retryAt) < 2)) {
        showRetry();
      } else {
        reload();
      }
    }, IDLE_MS);
  }
  media.addEventListener("playing", playing);
  media.addEventListener("pause", paused);
  media.addEventListener("play", waiting);
  media.addEventListener("error", failed);
  if (media.error) failed();
  else waiting();
  media.addEventListener("seeking", restart);
  media.addEventListener("progress", progress);
  media.addEventListener("waiting", waiting);
  media.addEventListener("stalled", waiting);
  const stops = ["ended", "emptied"];
  for (const event of stops) media.addEventListener(event, cancel);
  return () => {
    cancel();
    media.removeEventListener("playing", playing);
    media.removeEventListener("pause", paused);
    media.removeEventListener("play", waiting);
    media.removeEventListener("error", failed);
    media.removeEventListener("seeking", restart);
    media.removeEventListener("progress", progress);
    media.removeEventListener("waiting", waiting);
    media.removeEventListener("stalled", waiting);
    for (const event of stops) media.removeEventListener(event, cancel);
  };
}
