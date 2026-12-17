import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { watchVideo } from "../../components/video-player/video-recovery";
import { VideoSession } from "../../components/video-player/video-session";

function mediaClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const window = Object.assign(new EventTarget(), { navigator: { onLine: true } });
  const page = Object.assign(new EventTarget(), { defaultView: window, hidden: false, pictureInPictureElement: null as EventTarget | null });
  let reloads = 0;
  let actionsAllowed = true;
  const media = Object.assign(new EventTarget(), {
    ownerDocument: page, currentTime: 0, paused: true, ended: false, playbackRate: 1, isConnected: true, seeking: false,
    readyState: 4, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3, buffered: { length: 0, start: (): number => 0, end: (): number => 0 },
    error: null as { message: string; code: number; MEDIA_ERR_ABORTED: number; MEDIA_ERR_DECODE: number; MEDIA_ERR_SRC_NOT_SUPPORTED: number } | null,
    getAttribute: () => "/lesson.webm",
    load: () => { reloads++; media.error = null; },
    play: async () => {
      if (!actionsAllowed) throw new DOMException("Autoplay blocked", "NotAllowedError");
      media.paused = false;
    },
    pause: () => { media.paused = true; },
  });
  const video = media as unknown as HTMLVideoElement;
  const intent: boolean[] = [];
  const buffering: boolean[] = [];
  const retryReady: boolean[] = [];
  const session = new VideoSession(value => intent.push(value));
  const detach = session.attach(video);
  const watcher = watchVideo(video, {
    onBuffering: value => buffering.push(value),
    onRetryReady: (value: boolean) => retryReady.push(value),
    reload: (current, mutedFallback) => session.recover(current, "/lesson.webm", mutedFallback),
    fail: current => session.pause(current),
  }, session);
  t.after(() => { watcher.dispose(); detach(); });
  return {
    intent, buffering, retryReady, reloads: () => reloads, position: () => media.currentTime,
    elapsed: (ms: number) => t.mock.timers.tick(ms),
    play: () => watcher.beginPlayback(video, false) ?? session.play(video),
    pause: () => session.pause(video),
    detach: () => { watcher.dispose(); detach(); },
    sourceUpdated: watcher.sourceUpdated,
    denyAutoplay: () => { actionsAllowed = false; },
    online: (online: boolean) => {
      window.navigator.onLine = online;
      window.dispatchEvent(new Event(online ? "online" : "offline"));
    },
    bufferThrough: (end: number) => {
      media.buffered = { length: 1, start: () => 0, end: () => end };
      media.dispatchEvent(new Event("progress"));
    },
    readyState: (state: number, event: string) => {
      media.readyState = state;
      media.dispatchEvent(new Event(event));
    },
    error: (code: number) => {
      media.error = { code, message: "", MEDIA_ERR_ABORTED: 1, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 };
      media.paused = true;
      session.observePause(video);
      media.dispatchEvent(new Event("error"));
    },
    ended: (current = true) => {
      media.ended = current;
      media.dispatchEvent(new Event("ended"));
    },
    visibility: (hidden: boolean, pip = false) => {
      page.hidden = hidden;
      page.pictureInPictureElement = pip ? media : null;
      page.dispatchEvent(new Event("visibilitychange"));
    },
    advance(seconds: number) {
      media.currentTime += seconds;
      media.dispatchEvent(new Event("timeupdate"));
    },
    pendingRecoverySeek() {
      media.seeking = true;
      media.currentTime = 0.1;
      media.dispatchEvent(new Event("seeking"));
    },
    jump(target: number, pending = false) {
      media.seeking = true;
      session.seek(video, target);
      media.dispatchEvent(new Event("seeking"));
      if (!pending) {
        media.seeking = false;
        media.dispatchEvent(new Event("seeked"));
      }
    },
  };
}

test("first-frame waiting has a delayed spinner and keeps the active native request", async t => {
  const clock = mediaClock(t);
  clock.readyState(0, "stalled");
  await clock.play();
  clock.elapsed(150);
  assert.deepEqual(clock.buffering, []);
  clock.elapsed(150);
  assert.deepEqual(clock.buffering, [true]);
  clock.elapsed(31000);
  assert.equal(clock.reloads(), 0);
  assert.deepEqual(clock.intent, [true]);
  clock.readyState(4, "canplay");
  clock.advance(0.4);
  assert.deepEqual(clock.buffering, [true, false]);
});

test("a short wait clears before the spinner appears and does not reload", async t => {
  const clock = mediaClock(t);
  clock.readyState(2, "waiting");
  await clock.play();
  clock.elapsed(100);
  clock.readyState(3, "playing");
  clock.advance(0.15);
  clock.elapsed(400);
  assert.deepEqual(clock.buffering, []);
  assert.equal(clock.reloads(), 0);
});

test("native network failures retry with backoff and a seek does not refill the retry budget", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.error(2);
  clock.elapsed(499);
  assert.equal(clock.reloads(), 0);
  clock.elapsed(1);
  assert.equal(clock.reloads(), 1);
  clock.jump(24);
  clock.advance(0.1);
  clock.error(2);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 1);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 2);
  assert.deepEqual(clock.intent, [true]);
});

test("two seconds of real advancement restore the early recovery interval", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.error(2);
  clock.elapsed(500);
  clock.jump(2);
  clock.advance(2.1);
  clock.error(2);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 2);
  assert.deepEqual(clock.intent, [true]);
});

test("a seek into unavailable media buffers without replacing the existing request", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.readyState(1, "seeking");
  for (let i = 0; i < 7; i++) {
    clock.jump(10);
    clock.elapsed(1000);
  }
  assert.equal(clock.reloads(), 0);
  assert.deepEqual(clock.buffering, [true]);
});

test("a genuine decode failure returns control to Play without reloading", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.error(3);
  clock.elapsed(31000);
  assert.equal(clock.reloads(), 0);
  assert.deepEqual(clock.intent, [true, false]);
});

test("an ambiguous source failure without a browser message ends buffering and preserves manual and automatic retry", async t => {
  const clock = mediaClock(t);
  await clock.play();
  for (const interval of [500, 1000, 2000, 4000, 8000, 16000, 30000]) {
    clock.error(4);
    clock.elapsed(interval);
  }
  clock.error(4);
  clock.elapsed(100000);
  assert.equal(clock.reloads(), 7);
  assert.deepEqual(clock.intent, [true]);
  assert.equal(clock.buffering.at(-1), false);
  assert.deepEqual(clock.retryReady, [true]);
  clock.sourceUpdated();
  assert.deepEqual(clock.retryReady, [true, false]);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 8);
});

for (const reason of ["pause", "detach", "ended"] as const) {
  test(`${reason} drops buffering and ignores late media errors and progress`, async t => {
    const clock = mediaClock(t);
    clock.readyState(0, "stalled");
    await clock.play();
    clock.elapsed(300);
    if (reason === "pause") clock.pause();
    else if (reason === "detach") clock.detach();
    else clock.ended();
    clock.error(2);
    clock.readyState(4, "playing");
    clock.advance(3);
    clock.elapsed(15000);
    assert.deepEqual(clock.buffering, [true, false]);
    assert.equal(clock.reloads(), 0);
  });
}

test("a hidden page stops recovery unless the active video enters Picture-in-Picture", async t => {
  const clock = mediaClock(t);
  clock.readyState(1, "waiting");
  await clock.play();
  clock.elapsed(300);
  clock.visibility(true);
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 0);
  assert.deepEqual(clock.buffering, [true, false]);
  clock.visibility(true, true);
  clock.elapsed(300);
  clock.elapsed(5100);
  assert.deepEqual(clock.buffering, [true, false, true]);
  assert.equal(clock.reloads(), 0);
});

test("autoplay denial clears intent before buffering or recovery", async t => {
  const clock = mediaClock(t);
  clock.denyAutoplay();
  clock.readyState(0, "waiting");
  assert.equal(await clock.play(), false);
  clock.elapsed(15000);
  assert.deepEqual(clock.intent, [true, false]);
  assert.deepEqual(clock.buffering, []);
  assert.equal(clock.reloads(), 0);
});

test("a user Play after explicit pause starts a fresh automatic recovery budget", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.error(2);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 1);
  clock.pause();
  await clock.play();
  clock.error(2);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 2);
  assert.deepEqual(clock.intent, [true, false, true]);
});

test("returning readiness cannot clear a visible spinner without clock movement", async t => {
  const clock = mediaClock(t);
  clock.readyState(1, "waiting");
  await clock.play();
  clock.elapsed(300);
  clock.readyState(4, "canplay");
  clock.readyState(4, "playing");
  clock.elapsed(300);
  assert.deepEqual(clock.buffering, [true]);
  clock.advance(0.2);
  assert.deepEqual(clock.buffering, [true, false]);
});

test("a new Play consumes any failed source without leaving an older retry queued", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.error(2);
  clock.elapsed(450);
  await clock.play();
  clock.elapsed(200);
  assert.equal(clock.reloads(), 1, "only the new Play requests another resource");
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 1);
});

test("a stale ended event cannot cancel native-failure recovery on the current media", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.error(2);
  clock.ended(false);
  clock.elapsed(500);
  assert.equal(clock.reloads(), 1);
});

test("a data-starved playhead with no browser error is recovered after time and buffered bytes stop advancing", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(40);
  clock.bufferThrough(40.1);
  clock.readyState(2, "waiting");
  clock.elapsed(18_000);
  assert.equal(clock.reloads(), 0, "keep a long native buffer wait alive");
  clock.bufferThrough(40.2);
  clock.elapsed(19_000);
  assert.equal(clock.reloads(), 0, "a growing playback buffer renews the native wait");
  clock.elapsed(1_500);
  assert.equal(clock.reloads(), 1);
  assert.deepEqual(clock.intent, [true]);
  assert.deepEqual(clock.retryReady, []);
  clock.readyState(2, "waiting");
  clock.elapsed(20_999);
  assert.equal(clock.reloads(), 1, "a second silent outage waits through the next backoff");
  clock.elapsed(1);
  assert.equal(clock.reloads(), 2, "a replacement request that is also stuck may recover");

  clock.readyState(4, "canplay");
  clock.advance(2.1);
  clock.readyState(2, "waiting");
  clock.elapsed(20_500);
  assert.equal(clock.reloads(), 3, "a later independent stall can recover after real playback");
});

for (const exit of ["pause", "source detach", "hidden", "offline", "seek"] as const) {
  test(`${exit} cancels a pending silent-stall recovery`, async t => {
    const clock = mediaClock(t);
    await clock.play();
    clock.advance(40);
    clock.readyState(2, "waiting");
    clock.elapsed(19_000);
    if (exit === "pause") clock.pause();
    else if (exit === "source detach") clock.detach();
    else if (exit === "hidden") clock.visibility(true);
    else if (exit === "offline") clock.online(false);
    else clock.jump(47);
    clock.elapsed(10_000);
    assert.equal(clock.reloads(), 0);
    if (exit === "offline") {
      clock.online(true);
      clock.elapsed(20_500);
      assert.equal(clock.reloads(), 1);
    }
  });
}


test("explicit Play starts a fresh native wait and recovers if a previously playing source remains starved", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(40);
  clock.readyState(2, "waiting");
  clock.pause();
  clock.elapsed(60_000);
  assert.equal(clock.reloads(), 0);
  assert.deepEqual(clock.intent, [true, false]);
  await clock.play();
  clock.readyState(2, "waiting");
  clock.elapsed(20_499);
  assert.equal(clock.reloads(), 0);
  clock.elapsed(1);
  assert.equal(clock.reloads(), 1);
  assert.deepEqual(clock.intent, [true, false, true]);
});

test("silent recovery preserves the native-error recovery budget", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(40);
  clock.readyState(2, "waiting");
  clock.elapsed(20_500);
  assert.equal(clock.reloads(), 1);
  clock.error(2);
  clock.elapsed(499);
  assert.equal(clock.reloads(), 1);
  clock.elapsed(1);
  assert.equal(clock.reloads(), 2);
});

test("prolonged silent outages cap the delay without losing the chance to reopen the source", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(40);
  clock.readyState(2, "waiting");
  for (const delay of [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]) {
    const attempts = clock.reloads();
    clock.elapsed(20_000 + delay - 1);
    assert.equal(clock.reloads(), attempts);
    clock.elapsed(1);
    assert.equal(clock.reloads(), attempts + 1);
  }
  assert.deepEqual(clock.intent, [true]);
  assert.deepEqual(clock.retryReady, []);
  clock.readyState(4, "canplay");
  clock.advance(2.1);
  clock.readyState(2, "waiting");
  clock.elapsed(20_500);
  assert.equal(clock.reloads(), 10);
});

test("a silent transport failure during the recovery seek retries at the original playhead", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(40);
  clock.readyState(2, "waiting");
  clock.elapsed(20_500);
  assert.equal(clock.reloads(), 1);
  clock.readyState(1, "waiting");
  clock.pendingRecoverySeek();
  clock.elapsed(21_000);
  assert.equal(clock.reloads(), 2);
  assert.equal(clock.position(), 40);
  assert.deepEqual(clock.intent, [true]);
});

test("an explicit seek supersedes an interrupted recovery seek", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(40);
  clock.readyState(2, "waiting");
  clock.elapsed(20_500);
  clock.readyState(1, "waiting");
  clock.pendingRecoverySeek();
  clock.elapsed(20_000);
  clock.jump(87, true);
  clock.elapsed(40_000);
  assert.equal(clock.reloads(), 1);
  assert.equal(clock.position(), 87);
  assert.deepEqual(clock.intent, [true]);
});
