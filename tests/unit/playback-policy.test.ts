import assert from "node:assert/strict";
import { errorDelay, initialClock, stablePlayback, stallDelay, updateClock } from "../../components/video-player/recovery-clock";
import { test } from "node:test";
import { playbackDecision, type PlaybackFacts } from "../../components/video-player/playback-policy";

const playing: PlaybackFacts = {
  intended: true, connected: true, ended: false, rate: 1, visible: true, inPicture: false,
  online: true, paused: false, seeking: false, restoring: false, played: true,
  hasFutureData: true, seekOutsideBuffer: false, error: "none", denied: false, canRetry: true,
};

test("all observed combinations preserve intent, media ownership and exclusive recovery", () => {
  const keys = ["intended", "connected", "ended", "visible", "inPicture", "online", "paused",
    "seeking", "restoring", "played", "hasFutureData", "denied", "canRetry"] as const;
  for (const error of ["none", "fatal", "transient", "interrupted"] as const) {
    for (let mask = 0; mask < 2 ** keys.length; mask++) {
      const facts = { ...playing, error };
      keys.forEach((key, i) => { facts[key] = Boolean(mask & (1 << i)); });
      const next = playbackDecision(facts);
      const active = facts.intended && facts.connected && !facts.ended && (facts.visible || facts.inPicture);
      assert.equal(next.kind !== "idle", active, JSON.stringify(facts));
      if (!active) continue;
      if (error === "fatal") assert.equal(next.kind, "failed");
      if (error === "none") assert.equal(next.kind, facts.hasFutureData ? "ready" : "buffering");
      if (next.kind !== "buffering") continue;
      assert.ok(!(next.watchStall && next.retryError));
      if (!facts.online) assert.ok(!next.watchStall && !next.retryError);
      if (facts.paused || !facts.played || (facts.seeking && !facts.restoring)) assert.ok(!next.watchStall);
      if (next.retryError) assert.ok(error === "transient" && facts.canRetry && !facts.denied);
    }
  }
});

test("a seek into a gap buffers without restarting and zero playback rate suspends monitoring", () => {
  assert.deepEqual(playbackDecision({ ...playing, seeking: true, seekOutsideBuffer: true }),
    { kind: "buffering", watchStall: false, retryError: false });
  assert.equal(playbackDecision({ ...playing, rate: 0, error: "transient" }).kind, "idle");
});

test("recovery history depends on real progress, not seeking or an unrelated player's clock", () => {
  const peer = initialClock(0);
  const failures = updateClock(updateClock(peer, { kind: "retry-error" }), { kind: "retry-stall" });
  const sought = updateClock(failures, { kind: "rebase", position: 400 });
  assert.equal(errorDelay(sought), 1000);
  assert.equal(stallDelay(sought), 21000);
  const sample = (position: number, advancing = true) => ({ kind: "sample" as const, position, advancing });
  const interrupted = updateClock(updateClock(sought, sample(401.5)), sample(402, false));
  assert.equal(stablePlayback(interrupted), false);
  const stable = updateClock(updateClock(interrupted, sample(403)), sample(404));
  assert.ok(stablePlayback(stable));
  assert.equal(stable.played, true);
  assert.equal(errorDelay(stable), errorDelay(peer));
  assert.equal(stallDelay(stable), stallDelay(peer));
  assert.deepEqual(peer, initialClock(0));
  assert.equal(updateClock(stable, sample(401)).advanced, 0);
});

test("a long outage never overflows the delay schedule and an explicit reset clears the delays", () => {
  let state = initialClock(30);
  for (let i = 0; i < 100; i++) {
    state = updateClock(updateClock(state, { kind: "retry-error" }), { kind: "retry-stall" });
  }
  assert.equal(errorDelay(state), undefined);
  assert.equal(stallDelay(state), 50000);
  assert.deepEqual(updateClock(state, { kind: "reset" }), initialClock(30));
});
