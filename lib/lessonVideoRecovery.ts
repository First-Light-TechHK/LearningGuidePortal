// Only auto-reload an interrupted playback. A slow first frame or terminal
// media failure needs a user decision, never an automatic retry loop.
const IDLE_MS = 5_000;

export function watchLessonVideo(media: HTMLVideoElement, offerRetry: (action: (() => void) | null) => void) {
  // A chapter or bookmark sets currentTime before the first frame is available.
  let hasAdvanced = false;
  let lastTime = media.currentTime;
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
  function needsWatch() {
    return media.isConnected && !media.paused && !media.ended && !media.error
      && (media.readyState < HTMLMediaElement.HAVE_FUTURE_DATA
        || media.networkState === HTMLMediaElement.NETWORK_LOADING);
  }
  // An unfinished seek may never fire seeked. Start the clock at the latest
  // destination, and let incoming bytes extend the wait even before it decodes.
  function restart() {
    lastTime = media.currentTime;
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
  // Chromium can emit playing with HAVE_ENOUGH_DATA while a tail request
  // prevents the first frame. Only moving media time confirms playback.
  function timeUpdate() {
    if (!media.seeking && !media.paused && media.currentTime > lastTime) {
      hasAdvanced = true;
      if (retryVisible || timer !== undefined) restart();
    }
    lastTime = media.currentTime;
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
    if (timer !== undefined || retryVisible || !needsWatch()) return;
    const position = media.currentTime;
    timer = setTimeout(() => {
      timer = undefined;
      if (!needsWatch()) return;
      if (media.currentTime !== position) return waiting();
      // Do not keep reloading the same stalled interval. The learner can
      // retry explicitly, or leave the current connection open to catch up.
      if (!hasAdvanced || position === 0 || (retryAt !== undefined && Math.abs(position - retryAt) < 2)) {
        showRetry();
      } else {
        reload();
      }
    }, IDLE_MS);
  }
  media.addEventListener("timeupdate", timeUpdate);
  media.addEventListener("playing", restart);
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
    media.removeEventListener("timeupdate", timeUpdate);
    media.removeEventListener("playing", restart);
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
