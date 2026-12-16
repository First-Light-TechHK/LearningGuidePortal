import { boundedMediaTask, createMediaScope, mediaDeadline } from "./mediaDeadline";
import { awsRegion, dataS3Prefix } from "./persistence/config";
import { s3HeadRaw } from "./persistence/s3";
import type { CourseMediaAsset } from "@/contracts/lesson-content";

const TYPED_EXTENSIONS = {
  video: ["mp4", "webm", "mov"],
  image: ["png", "jpg", "jpeg"],
  pdf: ["pdf"],
  audio: ["mp3", "m4a"],
  model3d: [],
} as const satisfies Record<CourseMediaAsset["fileType"], readonly string[]>;
export const RAW_MEDIA_EXTENSIONS = [...TYPED_EXTENSIONS.video, ...TYPED_EXTENSIONS.image, ...TYPED_EXTENSIONS.pdf, ...TYPED_EXTENSIONS.audio] as const;
export const RAW_MEDIA_MISS_TTL_MS = 30_000;
export const RAW_MEDIA_HIT_TTL_MS = 10 * 60 * 1000;

const CONTENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type RawMediaCacheEntry = {
  promise: Promise<string | null>;
  expiresAt: number;
  pending: boolean;
  waiters: number;
  controller: AbortController;
};
type RawMediaDeps = { head?: (key: string, signal?: AbortSignal) => Promise<boolean>; now?: () => number; signal?: AbortSignal; fileType?: CourseMediaAsset["fileType"] };

const rawMediaKeys = new Map<string, RawMediaCacheEntry>();
const MAX_RAW_KEYS = 512;
function pruneRawKeys(now: number) {
  for (const [key, entry] of rawMediaKeys) if (!entry.pending && entry.expiresAt <= now) rawMediaKeys.delete(key);
  for (const [key, entry] of rawMediaKeys) {
    if (rawMediaKeys.size < MAX_RAW_KEYS) break;
    if (!entry.pending) rawMediaKeys.delete(key);
  }
}

/** Test seam: clear cached positive and negative lookups. */
export function resetRawCourseMediaCache() {
  rawMediaKeys.clear();
}
export function rawCourseMediaCacheSize() { return rawMediaKeys.size; }

async function awaitRawLookup(entry: RawMediaCacheEntry, cacheKey: string, signal?: AbortSignal) {
  if (!entry.pending) return entry.promise;
  entry.waiters++;
  let abort: (() => void) | undefined;
  try {
    signal?.throwIfAborted();
    if (!signal) return await entry.promise;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([entry.promise, cancelled]);
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    entry.waiters--;
    if (entry.pending && entry.waiters === 0) {
      if (rawMediaKeys.get(cacheKey) === entry) rawMediaKeys.delete(cacheKey);
      entry.controller.abort();
    }
  }
}

// Give a preferred format a head start. After that window a confirmed hit
// on a later format can win, but a slow HEAD still has the full lookup budget
// if every other format is absent. Only definite misses allow a .bin fallback.
const FORMAT_HEAD_START_MS = 350;
async function firstAvailable(keys: string[], head: NonNullable<RawMediaDeps["head"]>, parent: AbortSignal) {
  if (!keys.length) return null;
  const done = new AbortController();
  const signal = AbortSignal.any([parent, done.signal]);
  let firstFailure: { reason: unknown } | undefined;
  const pending: Promise<string | null>[] = [];
  try {
    for (const key of keys) {
      signal.throwIfAborted();
      const probe = (async () => {
        try { return await head(key, signal) ? key : null; }
        catch (reason) { firstFailure ??= { reason }; return null; }
      })();
      pending.push(probe);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const winner = await Promise.race([probe, new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), FORMAT_HEAD_START_MS);
        })]);
        if (winner) return winner;
      } finally { clearTimeout(timer); }
    }
    // All probes have started. Don't wait for an unrelated slow failure.
    const hit = await Promise.any(pending.map(async probe => {
      const value = await probe;
      if (value) return value;
      throw new Error("No match");
    })).catch(() => null);
    if (hit) return hit;
    if (firstFailure) throw firstFailure.reason;
    return null;
  } finally { done.abort(); }
}

/**
 * Both hits and misses expire. The first extension is checked alone (the
 * common hit), then the rest in parallel. Each caller can stop waiting without
 * cancelling an active lookup the other callers still need.
 */
export async function findRawCourseMediaKey(courseId: string, assetId: string, deps: RawMediaDeps = {}): Promise<string | null> {
  if (!CONTENT_ID.test(courseId) || !ASSET_ID.test(assetId)) return null;
  deps.signal?.throwIfAborted();
  const cacheKey = JSON.stringify([awsRegion(), process.env.DATA_S3_BUCKET, dataS3Prefix(), courseId, assetId, deps.fileType]);
  const clock = deps.now || Date.now;
  const now = clock();
  for (const [key, entry] of rawMediaKeys) if (!entry.pending && entry.expiresAt <= now) rawMediaKeys.delete(key);
  const cached = rawMediaKeys.get(cacheKey);
  if (cached && (cached.pending || cached.expiresAt > now)) {
    rawMediaKeys.delete(cacheKey); rawMediaKeys.set(cacheKey, cached);
    return awaitRawLookup(cached, cacheKey, deps.signal);
  }
  pruneRawKeys(now);
  if (rawMediaKeys.size >= MAX_RAW_KEYS) throw new Error("Media lookup capacity exceeded");
  const scope = createMediaScope(4);
  const rawHead = deps.head || s3HeadRaw;
  const head: NonNullable<RawMediaDeps["head"]> = (key, signal) =>
    boundedMediaTask(s => rawHead(key, s), 5000, signal, scope);
  const keyFor = (extension: string) => `course-media/${courseId}/${assetId}.${extension}`;
  const controller = new AbortController();
  const promise = mediaDeadline(async signal => {
    if (deps.fileType) {
      const extensions = TYPED_EXTENSIONS[deps.fileType];
      return firstAvailable(extensions.map(keyFor), head, signal);
    }
    // Older untyped records have no safe way to disambiguate different media.
    const first = keyFor(RAW_MEDIA_EXTENSIONS[0]);
    if (await head(first, signal)) return first;
    const rest = await Promise.all(RAW_MEDIA_EXTENSIONS.slice(1).map(async extension => {
      const key = keyFor(extension);
      return (await head(key, signal)) ? key : null;
    }));
    return rest.find((key): key is string => Boolean(key)) ?? null;
  }, 5000, controller.signal);
  const entry = { promise, expiresAt: now + RAW_MEDIA_HIT_TTL_MS, pending: true, waiters: 0, controller };
  rawMediaKeys.set(cacheKey, entry);
  promise.then(
    key => {
      entry.pending = false;
      if (!key) entry.expiresAt = clock() + RAW_MEDIA_MISS_TTL_MS;
    },
    () => {
      entry.pending = false;
      if (rawMediaKeys.get(cacheKey) === entry) rawMediaKeys.delete(cacheKey);
      controller.abort();
    },
  );
  return awaitRawLookup(entry, cacheKey, deps.signal);
}
