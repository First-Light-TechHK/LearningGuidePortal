import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import type { LessonContent } from "@/contracts/lesson-content";
import { openBoundedMediaStream } from "@/services/courseMedia";
import { findRawCourseMediaKey, rawCourseMediaCacheSize, resetRawCourseMediaCache } from "@/services/courseMediaRaw";
import { boundedMediaTask, createMediaScope, mediaWorkCounts } from "@/services/mediaDeadline";
import { prepareCourseMediaReferences, signCourseMediaReferences } from "@/services/courseMediaSigning";

const id = (n: number) => "00000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
const tick = () => new Promise(resolve => setImmediate(resolve));

test("raw lookup expires misses, reuses hits and bounds the LRU", async () => {
  resetRawCourseMediaCache();
  let now = 0, calls = 0;
  const deps = { now: () => now, fileType: "pdf" as const, head: async (key: string) => { calls++; return key.includes(id(1)); } };
  await findRawCourseMediaKey("course", id(1), deps);
  await findRawCourseMediaKey("course", id(1), deps);
  assert.equal(calls, 1);
  for (let n = 2; n <= 600; n++) await findRawCourseMediaKey("course", id(n), deps);
  assert.ok(rawCourseMediaCacheSize() <= 512);
  now = 3600000;
  await findRawCourseMediaKey("course", id(700), deps);
  assert.equal(rawCourseMediaCacheSize(), 1);
  resetRawCourseMediaCache();
});

test("a cancelled waiter does not cancel another raw lookup", async () => {
  resetRawCourseMediaCache();
  let release!: (value: boolean) => void;
  const head = () => new Promise<boolean>(resolve => { release = resolve; });
  const controller = new AbortController();
  const a = findRawCourseMediaKey("course", id(1), { head, fileType: "pdf", signal: controller.signal });
  const b = findRawCourseMediaKey("course", id(1), { head, fileType: "pdf" });
  await tick();
  controller.abort();
  await assert.rejects(a);
  release(true);
  assert.ok(await b);
  resetRawCourseMediaCache();
});

test("hung work retains slots after timeout and optional saturation leaves primary capacity", async () => {
  const releases: Array<() => void> = [];
  const hung = () => new Promise<number>(resolve => releases.push(() => resolve(1)));
  const scope = createMediaScope(20);
  const optional = Array.from({ length: 6 }, () => boundedMediaTask(hung, 30, undefined, scope, true).catch(() => -1));
  await tick();
  assert.equal(mediaWorkCounts().optionalActive, 6);
  await Promise.all(optional);
  assert.equal(mediaWorkCounts().optionalActive, 6);
  assert.equal(await boundedMediaTask(async () => 42, 500), 42);
  releases.forEach(release => release());
  await tick();
  assert.equal(mediaWorkCounts().optionalActive, 0);
});

test("queued work cancels and a late result cannot replace a timeout", async () => {
  let release!: () => void;
  const scope = createMediaScope(1);
  const first = boundedMediaTask(() => new Promise<number>(resolve => { release = () => resolve(1); }), 30, undefined, scope).catch(() => -1);
  const controller = new AbortController();
  const second = boundedMediaTask(async () => 2, 500, controller.signal, scope);
  controller.abort();
  await assert.rejects(second);
  assert.equal(await first, -1);
  release();
  await tick();
  assert.equal(mediaWorkCounts().queued, 0);
});

test("large exhibit sets do not outrank primary media or expose failed signatures", async t => {
  t.mock.method(console, "warn", () => {});
  let active = 0, peak = 0;
  const order: string[] = [];
  const sign = async (src: string) => {
    order.push(src); active++; peak = Math.max(peak, active);
    try {
      // Overlap the signers without depending on Windows timer granularity for 40 batches.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (src === "private-thumb-1") throw Error("unavailable");
      return "signed:" + src;
    } finally { active--; }
  };
  const contents = [{ id: "lesson", type: "video", url: "primary",
    nodes: Array.from({ length: 80 }, (_, n) => ({ id: String(n), url: "image-" + n, thumbnail: "private-thumb-" + n })) }];
  const result = await signCourseMediaReferences(contents as never, undefined, sign);
  assert.equal(order[0], "primary");
  assert.equal(peak, 4);
  assert.equal(order.length, 161);
  assert.equal(result[0].nodes.length, 80);
  assert.equal(result[0].url, "signed:primary");
  assert.equal(result[0].nodes[1].thumbnail, undefined);
  assert.equal(result[0].nodes[79].thumbnail, "signed:private-thumb-79");
  assert.equal(result[0].nodes[79].url, "signed:image-79");
  assert.ok(!JSON.stringify(result).includes('"private-thumb-1"'));
  assert.equal(mediaWorkCounts().queued, 0);
});

test("a stalled optional signer cannot hold the primary media or leak its unsigned URL", async () => {
  let release!: (url: string) => void;
  const stalled = new Promise<string>(resolve => { release = resolve; });
  const keepAlive = setTimeout(() => release("signed:late"), 2000);
  try {
    const media = await prepareCourseMediaReferences(
      [{ id: "lesson", type: "video", url: "primary", nodes: [{ id: "n", url: "hidden" }] }] as never,
      undefined, async src => src === "primary" ? "signed:primary" : stalled,
    );
    assert.equal(media.initial[0].url, "signed:primary");
    assert.deepEqual(media.initial[0].nodes, []);
    const enriched = await media.enriched;
    assert.equal(enriched[0].url, "signed:primary");
    assert.deepEqual(enriched[0].nodes, []);
  } finally {
    release("signed:late");
    clearTimeout(keepAlive);
  }
});

test("failed primary media is never returned unsigned", async t => {
  t.mock.method(console, "warn", () => {});
  const result = await signCourseMediaReferences([{ id: "v", type: "video", url: "private", nodes: [] }] as never,
    undefined, async () => { throw Error("unavailable"); });
  assert.equal(result[0].url, undefined);
  assert.equal(result[0].mediaUnavailable, true);
});

test("opening timeout destroys a late body but does not end a healthy long body", async () => {
  let release!: (stream: Readable) => void;
  let opening!: AbortSignal;
  const late = openBoundedMediaStream(signal => {
    opening = signal;
    return new Promise(resolve => { release = resolve; });
  }, undefined, 20);
  await assert.rejects(late, { name: "TimeoutError" });
  assert.equal(opening.aborted, true);
  const lateBody = Readable.from(["late"]);
  release(lateBody);
  await tick();
  assert.equal(lateBody.destroyed, true);

  let healthySignal!: AbortSignal;
  const stream = await openBoundedMediaStream(async signal => {
    healthySignal = signal;
    return Readable.from((async function* () {
      yield "first";
      await new Promise(resolve => setTimeout(resolve, 60));
      yield "last";
    })());
  }, undefined, 20);
  let data = "";
  for await (const chunk of stream) data += chunk;
  assert.equal(data, "firstlast");
  assert.equal(healthySignal.aborted, false);
});

test("request cancellation still closes an opened media body", async () => {
  const request = new AbortController();
  const stream = await openBoundedMediaStream(async () => new Readable({ read() {} }), request.signal);
  const end = finished(stream);
  request.abort();
  await assert.rejects(end);
  assert.equal(stream.destroyed, true);
});

test("a broken body after headers reports the stream failure", async () => {
  const stream = await openBoundedMediaStream(async () => Readable.from((async function* () {
    yield "first";
    await tick();
    throw new Error("connection interrupted");
  })()));
  await assert.rejects(async () => {
    for await (const _chunk of stream) { /* consume */ }
  }, /connection interrupted/);
});

test("a stalled upstream is released without limiting a healthy long body", async () => {
  const upstream = new Readable({ read() {} });
  const stalled = await openBoundedMediaStream(async () => upstream, undefined, 100, 20);
  await assert.rejects(async () => {
    for await (const _chunk of stalled) { /* consume */ }
  }, { name: "TimeoutError" });
  assert.equal(upstream.destroyed, true);

  const healthy = await openBoundedMediaStream(async () => Readable.from((async function* () {
    for (let n = 0; n < 5; n++) {
      await new Promise(resolve => setTimeout(resolve, 15));
      yield "x";
    }
  })()), undefined, 100, 50);
  let data = "";
  for await (const chunk of healthy) data += chunk;
  assert.equal(data, "xxxxx");
});

test("lesson body and primary media are ready before optional signatures", async () => {
  let release!: (value: string) => void;
  const optional = new Promise<string>(resolve => { release = resolve; });
  const prepared = await prepareCourseMediaReferences([{ id: "v", type: "video", title: "Lesson", mode: "interactive",
    url: "primary", nodes: [{ id: "n", title: "Exhibit", type: "image", triggerTime: 3, url: "private" }] }],
    undefined, async src => src === "primary" ? "signed-primary" : optional);
  assert.equal(prepared.initial[0].url, "signed-primary");
  assert.deepEqual(prepared.initial[0].nodes, []);
  assert.ok(!JSON.stringify(prepared.initial).includes('"private"'));
  release("signed-exhibit");
  assert.equal((await prepared.enriched)[0].nodes[0].url, "signed-exhibit");
});

test("cancelling one projection does not cancel another learner", async () => {
  const controller = new AbortController();
  let release!: (value: string) => void;
  const slow = new Promise<string>(resolve => { release = resolve; });
  const input: LessonContent[] = [{ id: "v", type: "video", title: "Lesson", mode: "interactive", url: "primary", nodes: [] }];
  const cancelled = prepareCourseMediaReferences(input, controller.signal, async () => slow);
  await tick();
  controller.abort();
  const healthy = await prepareCourseMediaReferences(input, undefined, async () => "signed-healthy");
  assert.equal(healthy.initial[0].url, "signed-healthy");
  assert.equal((await cancelled).initial[0].mediaUnavailable, true);
  release("late");
  await tick();
});
