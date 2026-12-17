import assert from "node:assert/strict";
import { test } from "node:test";
import { rawMediaKey } from "../../services/persistence/s3";
import { RAW_MEDIA_EXTENSIONS, RAW_MEDIA_HIT_TTL_MS, RAW_MEDIA_MISS_TTL_MS, findRawCourseMediaKey, resetRawCourseMediaCache } from "../../services/courseMediaRaw";

const COURSE = "modeling-life";
const ASSET = "613a07b1-24e8-4123-ab10-5bd36875293e";

test("raw course media keys stay environment-neutral and pick up DATA_S3_PREFIX", () => {
  const original = process.env.DATA_S3_PREFIX;
  process.env.DATA_S3_PREFIX = "learning-guide/sit";
  try {
    assert.equal(
      rawMediaKey("course-media/modeling-life/613a07b1-24e8-4123-ab10-5bd36875293e.mp4"),
      "learning-guide/sit/course-media/modeling-life/613a07b1-24e8-4123-ab10-5bd36875293e.mp4",
    );
  } finally {
    if (original === undefined) delete process.env.DATA_S3_PREFIX;
    else process.env.DATA_S3_PREFIX = original;
  }
});

test("a raw media hit is cached and re-checked after its hit TTL", async () => {
  resetRawCourseMediaCache();
  let now = 1_000_000;
  let heads = 0;
  const head = async (key: string) => { heads += 1; return key.endsWith(".mp4"); };
  const deps = { head, now: () => now };
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), `course-media/${COURSE}/${ASSET}.mp4`);
  assert.equal(heads, 1);
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), `course-media/${COURSE}/${ASSET}.mp4`);
  assert.equal(heads, 1);
  now += RAW_MEDIA_HIT_TTL_MS + 1;
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), `course-media/${COURSE}/${ASSET}.mp4`);
  assert.equal(heads, 2, "a deleted/replaced raw object is re-discovered after the hit TTL");
});

test("a raw media miss is re-checked after a short TTL instead of pinning the whole-object fallback", async () => {
  resetRawCourseMediaCache();
  let now = 1_000_000;
  let heads = 0;
  const head = async () => { heads += 1; return false; };
  const deps = { head, now: () => now };
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), null);
  assert.equal(heads, RAW_MEDIA_EXTENSIONS.length);
  await Promise.resolve();
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), null);
  assert.equal(heads, RAW_MEDIA_EXTENSIONS.length, "a miss is cached for the TTL window");
  now += RAW_MEDIA_MISS_TTL_MS + 1;
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), null);
  assert.equal(heads, RAW_MEDIA_EXTENSIONS.length * 2, "the lookup retries after the TTL");
});

test("concurrent raw lookups share one in-flight promise", async () => {
  resetRawCourseMediaCache();
  let heads = 0;
  const head = async (key: string) => { heads += 1; await Promise.resolve(); return key.endsWith(".mp4"); };
  const deps = { head, now: () => 1_000_000 };
  const [first, second] = await Promise.all([
    findRawCourseMediaKey(COURSE, ASSET, deps),
    findRawCourseMediaKey(COURSE, ASSET, deps),
  ]);
  assert.equal(first, `course-media/${COURSE}/${ASSET}.mp4`);
  assert.equal(second, first);
  assert.equal(heads, 1, "the second caller reuses the in-flight promise");
});

test("a rejected HEAD lookup is not cached", async () => {
  resetRawCourseMediaCache();
  let attempts = 0;
  const head = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient");
    return true;
  };
  const deps = { head, now: () => 1_000_000 };
  await assert.rejects(() => findRawCourseMediaKey(COURSE, ASSET, deps), /transient/);
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, deps), `course-media/${COURSE}/${ASSET}.mp4`);
});


test("one raw lookup can be shared without allowing either caller to cancel the other", async () => {
  resetRawCourseMediaCache();
  const first = new AbortController();
  const second = new AbortController();
  let finish: (exists: boolean) => void = () => {};
  let reads = 0;
  let upstreamSignal: AbortSignal | undefined;
  const head = async (_key: string, signal?: AbortSignal): Promise<boolean> => {
    reads++;
    upstreamSignal = signal;
    return new Promise(resolve => { finish = resolve; });
  };
  const pending = findRawCourseMediaKey(COURSE, ASSET, { head, signal: first.signal });
  const independent = findRawCourseMediaKey(COURSE, ASSET, { head, signal: second.signal });
  first.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(upstreamSignal?.aborted, false);
  finish(true);
  assert.equal(await independent, `course-media/${COURSE}/${ASSET}.mp4`);
  assert.equal(reads, 1);
});

test("a last raw caller abort closes its lookup and allows a fresh read", async () => {
  resetRawCourseMediaCache();
  const route = new AbortController();
  let upstreamSignal: AbortSignal | undefined;
  const pending = findRawCourseMediaKey(COURSE, ASSET, {
    signal: route.signal,
    head: async (_key, signal) => {
      upstreamSignal = signal;
      return new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }));
    },
  });
  route.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(upstreamSignal?.aborted, true);
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head: async () => true }), `course-media/${COURSE}/${ASSET}.mp4`);
});

test("an image probes PNG first without consulting unrelated media", async () => {
  resetRawCourseMediaCache();
  const probes: string[] = [];
  const head = async (key: string) => {
    probes.push(key.split(".").at(-1)!);
    if (key.endsWith(".png")) return true;
    throw new Error("unrelated storage failure");
  };
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head, fileType: "image" }), `course-media/${COURSE}/${ASSET}.png`);
  assert.deepEqual(probes, ["png"]);
});

test("a matching image wins in deterministic extension order despite other image failures", async () => {
  resetRawCourseMediaCache();
  const head = async (key: string) => {
    if (key.endsWith(".png")) throw new Error("temporary failure");
    return key.endsWith(".jpg") || key.endsWith(".jpeg");
  };
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head, fileType: "image" }), `course-media/${COURSE}/${ASSET}.jpg`);
  resetRawCourseMediaCache();
  const nextHead = async (key: string) => {
    if (key.endsWith(".png") || key.endsWith(".jpg")) throw new Error("temporary failure");
    return key.endsWith(".jpeg");
  };
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head: nextHead, fileType: "image" }), `course-media/${COURSE}/${ASSET}.jpeg`);
});

test("an image lookup never selects a video and does not turn failures into a miss", async () => {
  resetRawCourseMediaCache();
  const probes: string[] = [];
  const head = async (key: string) => {
    probes.push(key.split(".").at(-1)!);
    if (key.endsWith(".png")) throw new Error("target unavailable");
    return key.endsWith(".mp4");
  };
  await assert.rejects(() => findRawCourseMediaKey(COURSE, ASSET, { head, fileType: "image" }), /target unavailable/);
  assert.ok(!probes.includes("mp4"));
});

test("lookup caches are isolated by media type and confirmed misses allow the container fallback", async () => {
  resetRawCourseMediaCache();
  const head = async (key: string) => key.endsWith(".mp4");
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head, fileType: "image" }), null);
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head, fileType: "video" }), `course-media/${COURSE}/${ASSET}.mp4`);
  assert.equal(await findRawCourseMediaKey(COURSE, ASSET, { head }), `course-media/${COURSE}/${ASSET}.mp4`);
});

test("a slow alternative cannot block a known image, or poison its shared cache later", async () => {
  for (const slow of ["png","jpeg"]) {
    resetRawCourseMediaCache();
    let finish: ((value: boolean) => void) | undefined;
    let signal: AbortSignal | undefined;
    const deps = { fileType: "image" as const, head: async (key: string, abort?: AbortSignal) => {
      if (key.endsWith("." + slow)) {
        signal = abort;
        return new Promise<boolean>(resolve => { finish = resolve; });
      }
      return key.endsWith(".jpg");
    } };
    const read = () => findRawCourseMediaKey(COURSE, ASSET, deps);
    const expected = "course-media/" + COURSE + "/" + ASSET + ".jpg";
    let release!: NodeJS.Timeout;
    try {
      const expired = new Promise(resolve => { release = setTimeout(() => resolve("blocked"), 1500); });
      assert.deepEqual(await Promise.race([Promise.all([read(), read()]), expired]), [expected, expected]);
      if (slow === "png") assert.equal(signal?.aborted, true);
      else assert.equal(signal, undefined, "lower priority JPEG is unnecessary after a JPG hit");
    } finally { clearTimeout(release); finish?.(true); }
    assert.equal(await read(), expected);
  }
});
