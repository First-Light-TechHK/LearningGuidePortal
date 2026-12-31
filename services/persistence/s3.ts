import { Readable } from "node:stream";
import { DeleteObjectCommand, DeleteObjectsCommand, GetObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { awsRegion, dataS3Bucket, dataS3Prefix } from "./config";
import { courseMediaVersion } from './courseMediaRelease';

let client: S3Client | null = null;

function getClient() {
  if (!client) {
    client = new S3Client({ region: awsRegion() });
  }
  return client;
}

export function toS3Key(relativePath: string) {
  const cleaned = relativePath.replace(/^\/+/, "");
  return `${dataS3Prefix()}/${cleaned}`;
}

export async function s3Put(relativePath: string, body: Buffer, contentType: string) {
  const Key = toS3Key(relativePath);
  await getClient().send(
    new PutObjectCommand({
      Bucket: dataS3Bucket(),
      Key,
      Body: body,
      ContentType: contentType
    })
  );
  return Key;
}

export async function s3Get(s3Key: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const response = await getClient().send(
    new GetObjectCommand({
      Bucket: dataS3Bucket(),
      Key: s3Key
    }), { abortSignal: signal }
  );
  const body = response.Body;
  const stop = () => { if (body instanceof Readable) body.destroy(); };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    if (signal?.aborted) stop();
    signal?.throwIfAborted();
    const bytes = await body?.transformToByteArray();
    if (!bytes) throw new Error(`S3 object empty: ${s3Key}`);
    return Buffer.from(bytes);
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

/** Fetch one inclusive byte range without downloading the rest of the object. */
export async function s3GetRange(s3Key: string, start: number, end: number) {
  const response = await getClient().send(
    new GetObjectCommand({
      Bucket: dataS3Bucket(),
      Key: s3Key,
      Range: `bytes=${start}-${end}`
    })
  );
  const bytes = await response.Body?.transformToByteArray();
  if (!bytes) throw new Error(`S3 object empty: ${s3Key}`);
  return Buffer.from(bytes);
}

export function isS3ObjectMissing(error: unknown) {
  return typeof error === "object" && error !== null && "name" in error && error.name === "NoSuchKey";
}

export async function s3MediaMetadata(key: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const bucket = dataS3Bucket();
  try {
    const metadata = await getClient().send(new HeadObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
    if (typeof metadata.ContentLength !== "number" || !Number.isSafeInteger(metadata.ContentLength) || metadata.ContentLength < 0) {
      throw new Error("Invalid stored media length.");
    }
    return { bucket, key, size: metadata.ContentLength, etag: metadata.ETag };
  } catch (error) {
    if (isS3ObjectMissing(error)) return null;
    // HeadObject uses a generic 404 for both missing keys and missing buckets.
    if (typeof error === "object" && error !== null && "name" in error && error.name === "NotFound") {
      await getClient().send(new HeadBucketCommand({ Bucket: bucket }), { abortSignal: signal });
      return null;
    }
    throw error;
  }
}

export async function s3OpenMediaRange(
  source: NonNullable<Awaited<ReturnType<typeof s3MediaMetadata>>>,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<Readable> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= source.size) {
    throw new RangeError("Invalid S3 media range.");
  }
  const response = await getClient().send(new GetObjectCommand({
    Bucket: source.bucket,
    Key: source.key,
    Range: `bytes=${start}-${end}`,
    IfMatch: source.etag,
  }), { abortSignal: signal });
  const body = response.Body;
  if (!(body instanceof Readable)) throw new Error("Missing S3 media stream.");
  // A partial body is safe to expose only if it belongs to the object we inspected.
  if (signal?.aborted || response.$metadata.httpStatusCode !== 206 ||
      (source.etag !== undefined && response.ETag !== source.etag) ||
      response.ContentLength !== end - start + 1 ||
      response.ContentRange !== `bytes ${start}-${end}/${source.size}`) {
    body.destroy();
    signal?.throwIfAborted();
    throw new Error("S3 media response does not match the requested bytes.");
  }
  return body;
}

const COURSE_MEDIA_HOST = "aitutor-data-851987565851.s3.ap-southeast-1.amazonaws.com";
const COURSE_MEDIA_PREFIX = "/learning-guide/dev/documents/mvp/";
const MODELING_LIFE_VIDEO_PATHS = new Set([
  "/learning-guide/dev/staging/modeling-life/lesson1.mp4",
  "/learning-guide/dev/staging/modeling-life/lesson2.mp4",
]);

/** Sign approved course media after caller access checks; never expose AWS credentials. */
export async function signCourseMediaUrl(value: string, expiresIn?: number) {
  // Prerender runs without runtime secrets or AWS credentials. Media URLs are
  // resolved per request; emit the stored value untouched during the build.
  if (process.env.NEXT_PHASE === "phase-production-build") return value;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return value; }
  if (parsed.protocol !== "https:" || parsed.host !== COURSE_MEDIA_HOST || parsed.username || parsed.password
    || !(parsed.pathname.startsWith(COURSE_MEDIA_PREFIX) || MODELING_LIFE_VIDEO_PATHS.has(parsed.pathname))) return value;
  // URL.pathname retains percent escapes. Decode them once so the S3 SDK signs
  // the actual UTF-8 object key instead of double-encoding "%" as "%25".
  let key: string;
  try { key = decodeURIComponent(parsed.pathname.slice(1)); } catch {
    // Already matched a managed media path. Never return it unsigned.
    throw new Error("Invalid course media key");
  }
  const bucket = COURSE_MEDIA_HOST.split(".")[0];
  const lifetime = expiresIn ?? (/\.(mp4|webm|mov)$/i.test(key) ? 30 * 60 : 300);
  return getSignedUrl(getClient(), new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: courseMediaVersion(bucket, key) }), { expiresIn: lifetime });
}

export async function s3Delete(s3Key: string) {
  await getClient().send(
    new DeleteObjectCommand({
      Bucket: dataS3Bucket(),
      Key: s3Key
    })
  );
}

export class S3DeleteRejected extends Error {}

export async function s3DeleteMany(s3Keys: string[]) {
  if (!s3Keys.length) return;
  for (let i = 0; i < s3Keys.length; i += 1000) {
    const chunk = s3Keys.slice(i, i + 1000);
    const result = await getClient().send(
      new DeleteObjectsCommand({
        Bucket: dataS3Bucket(),
        Delete: {
          Objects: chunk.map((Key) => ({ Key })),
          Quiet: true
        }
      })
    );
    // Quiet DeleteObjects can return HTTP 200 with per-key failures. Keep
    // the file index for a retry and do not expose object names in the error.
    if (result.Errors?.length) throw new S3DeleteRejected(`S3 delete failed for ${result.Errors.length} object(s).`);
  }
}

/**
 * Raw (header-free) media objects: stored as plain files under the environment
 * data prefix and served straight from S3. Callers pass the environment-neutral
 * key (`course-media/<courseId>/<assetId>.<ext>`); the prefix is applied here.
 */
export function rawMediaKey(key: string) {
  return toS3Key(key);
}

export async function s3HeadRaw(key: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    await getClient().send(new HeadObjectCommand({ Bucket: dataS3Bucket(), Key: rawMediaKey(key) }), { abortSignal: signal });
    return true;
  } catch (error) {
    if (isS3ObjectMissing(error) || (typeof error === "object" && error !== null && "name" in error && error.name === "NotFound")) return false;
    throw error;
  }
}

export async function s3PresignRaw(key: string, expiresIn = 6 * 60 * 60, method = "GET") {
  const target = { Bucket: dataS3Bucket(), Key: rawMediaKey(key) };
  const command = method === "HEAD" ? new HeadObjectCommand(target) : new GetObjectCommand(target);
  return getSignedUrl(getClient(), command, { expiresIn });
}
