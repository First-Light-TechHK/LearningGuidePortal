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

/** Test seam: clear cached positive and negative lookups. */
export function resetRawCourseMediaCache() {
  rawMediaKeys.clear();
}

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
  const cached = rawMediaKeys.get(cacheKey);
  if (cached && cached.expiresAt > now) return awaitRawLookup(cached, cacheKey, deps.signal);
  const head = deps.head || s3HeadRaw;
  const keyFor = (extension: string) => `course-media/${courseId}/${assetId}.${extension}`;
  const controller = new AbortController();
  const promise = (async () => {
    if (deps.fileType) {
      const extensions = TYPED_EXTENSIONS[deps.fileType];
      if (!extensions.length) return null;
      const probe = async (extension: string) => {
        const key = keyFor(extension);
        return await head(key, controller.signal) ? key : null;
      };
      const first = await Promise.allSettled([probe(extensions[0])]);
      controller.signal.throwIfAborted();
      if (first[0].status === "fulfilled" && first[0].value) return first[0].value;
      const results = [...first, ...await Promise.allSettled(extensions.slice(1).map(probe))];
      controller.signal.throwIfAborted();
      const hit = results.find(result => result.status === "fulfilled" && result.value);
      if (hit?.status === "fulfilled") return hit.value;
      const failure = results.find(result => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      return null;
    }
    const first = keyFor(RAW_MEDIA_EXTENSIONS[0]);
    if (await head(first, controller.signal)) return first;
    const rest = await Promise.all(RAW_MEDIA_EXTENSIONS.slice(1).map(async extension => {
      const key = keyFor(extension);
      return (await head(key, controller.signal)) ? key : null;
    }));
    return rest.find((key): key is string => Boolean(key)) ?? null;
  })();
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
