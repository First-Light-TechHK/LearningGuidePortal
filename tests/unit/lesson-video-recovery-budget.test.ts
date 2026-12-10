import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { watchLessonVideo } from "../../lib/lessonVideoRecovery";
import { LessonVideoSession } from "../../lib/lessonVideoSession";

function mediaClock(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const page = Object.assign(new EventTarget(), { hidden: false, pictureInPictureElement: null as EventTarget | null });
  let reloads = 0;
  let actionsAllowed = true;
  const media = Object.assign(new EventTarget(), {
    ownerDocument: page, currentTime: 0, paused: true, ended: false, playbackRate: 1, isConnected: true, seeking: false,
    readyState: 4, HAVE_CURRENT_DATA: 2, HAVE_FUTURE_DATA: 3,
    error: null as { code: number; MEDIA_ERR_ABORTED: number } | null,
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
  const session = new LessonVideoSession(value => intent.push(value));
  const detach = session.attach(video);
  const watcher = watchLessonVideo(video, {
    onBuffering: value => buffering.push(value),
    reload: (current, mutedFallback) => session.recover(current, "/lesson.webm", mutedFallback),
    pause: current => session.pause(current),
  }, session);
  t.after(() => { watcher.dispose(); detach(); });
  return {
    intent, buffering, reloads: () => reloads,
    elapsed: (ms: number) => t.mock.timers.tick(ms),
    play: () => watcher.beginPlayback(video, false) ?? session.play(video),
    pause: () => session.pause(video),
    suspend: (reason: "trial" | "exhibit" | "page") => session.suspend(video, reason),
    release: (reason: "trial" | "exhibit" | "page") => session.release(video, reason),
    detach: () => { watcher.dispose(); detach(); },
    denyAutoplay: () => { actionsAllowed = false; },
    readyState: (state: number, event: string) => {
      media.readyState = state;
      media.dispatchEvent(new Event(event));
    },
    error: (code: number) => {
      media.error = { code, MEDIA_ERR_ABORTED: 1 };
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
    jump(target: number) {
      media.seeking = true;
      media.currentTime = target;
      media.dispatchEvent(new Event("seeking"));
      media.seeking = false;
      media.dispatchEvent(new Event("seeked"));
    },
  };
}

test("first-frame waiting has a delayed spinner and a bounded recovery, then returns to Play", async t => {
  const clock = mediaClock(t);
  clock.readyState(0, "stalled");
  await clock.play();
  clock.elapsed(150);
  assert.deepEqual(clock.buffering, []);
  clock.elapsed(150);
  assert.deepEqual(clock.buffering, [true]);
  clock.elapsed(4800);
  assert.equal(clock.reloads(), 1);
  clock.elapsed(5100);
  clock.elapsed(15000);
  assert.equal(clock.reloads(), 1);
  assert.deepEqual(clock.intent, [true, false]);
  assert.deepEqual(clock.buffering, [true, false]);
  await clock.play();
  assert.equal(clock.reloads(), 2);
  assert.deepEqual(clock.intent, [true, false, true]);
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

test("seeking forward does not buy another automatic retry after a stall", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(4);
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 1);
  clock.jump(24);
  clock.advance(0.1);
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 1);
  assert.deepEqual(clock.intent, [true, false]);
});

test("two seconds of new playback after a backward jump allow recovery again", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.advance(24);
  clock.elapsed(5100);
  clock.jump(2);
  clock.advance(2.1);
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 2);
  assert.deepEqual(clock.intent, [true]);
});

test("a seek into unavailable media shows buffering without indefinitely extending recovery", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.readyState(1, "seeking");
  for (let i = 0; i < 7; i++) {
    clock.jump(10);
    clock.elapsed(1000);
  }
  assert.equal(clock.reloads(), 1);
  assert.deepEqual(clock.buffering, [true]);
});

for (const reason of ["pause", "exhibit", "trial", "page", "detach", "ended"] as const) {
  test(`${reason} drops buffering and ignores late media errors and progress`, async t => {
    const clock = mediaClock(t);
    clock.readyState(0, "stalled");
    await clock.play();
    clock.elapsed(300);
    if (reason === "pause") clock.pause();
    else if (reason === "detach") clock.detach();
    else if (reason === "ended") clock.ended();
    else clock.suspend(reason);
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
  assert.equal(clock.reloads(), 1);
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
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 1);
  clock.pause();
  await clock.play();
  clock.elapsed(5100);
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

test("a new Play command within the same attachment gets a fresh recovery deadline", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.elapsed(4900);
  await clock.play();
  clock.elapsed(200);
  assert.equal(clock.reloads(), 0);
  clock.elapsed(4900);
  assert.equal(clock.reloads(), 1);
});

test("a stale ended event cannot cancel a pending recovery on the current media", async t => {
  const clock = mediaClock(t);
  await clock.play();
  clock.ended(false);
  clock.elapsed(5100);
  assert.equal(clock.reloads(), 1);
});
