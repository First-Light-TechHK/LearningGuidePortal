import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { watchLessonVideo } from "../../lib/lessonVideoRecovery";

function mediaClock(t: TestContext) {
  t.mock.timers.enable({apis:["setTimeout"]});
  const media = Object.assign(new EventTarget(), {
    ownerDocument: Object.assign(new EventTarget(), { hidden: false }),
    currentTime: 0, paused: false, ended: false, playbackRate: 1, isConnected: true, seeking: false,
  });
  let recoveries = 0;
  const actions: Array<() => void> = [];
  const stop = watchLessonVideo(media as unknown as HTMLVideoElement,
    action => { if (action) actions.push(action); }, () => { recoveries++; });
  t.after(stop);
  return {
    actions, reloads: () => recoveries, idle: () => t.mock.timers.tick(5100),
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

test("seeking forward does not buy another automatic retry after a stall", t => {
  const clock = mediaClock(t);
  clock.advance(4);
  clock.idle();
  assert.equal(clock.reloads(), 1);
  clock.jump(24);
  clock.advance(0.1);
  clock.idle();
  assert.equal(clock.reloads(), 1);
  assert.equal(clock.actions.length, 1);
});

test("two seconds of new playback after a backward jump allow recovery again", t => {
  const clock = mediaClock(t);
  clock.advance(24);
  clock.idle();
  clock.jump(2);
  clock.advance(2.1);
  clock.idle();
  assert.equal(clock.reloads(), 2);
  assert.equal(clock.actions.length, 0);
});

test("an old retry action cannot reload a later stall on the same video", t => {
  const clock = mediaClock(t);
  clock.idle();
  clock.actions[0]();
  clock.idle();
  assert.equal(clock.actions.length, 2);
  clock.actions[0]();
  assert.equal(clock.reloads(), 1);
  clock.actions[1]();
  assert.equal(clock.reloads(), 2);
});

test("repeated seek signals at one position cannot indefinitely defer a retry", t => {
  const clock = mediaClock(t);
  for (let i = 0; i < 7; i++) {
    clock.jump(10);
    t.mock.timers.tick(1000);
  }
  assert.equal(clock.actions.length, 1);
});
