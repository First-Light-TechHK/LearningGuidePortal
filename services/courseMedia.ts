import { randomUUID } from "node:crypto";
import path from "node:path";
import { addAbortSignal, Readable } from "node:stream";
import { boundedMediaTask } from "./mediaDeadline";
import { adminCatalogueEnabled } from "./adminCatalogue";
import type { ProductEntitlement } from "@/contracts/product";
import { readLocalMediaRows } from "@/repositories/mediaAccessRows";
import { COURSE_MEDIA_MAX_BYTES, type CourseMediaAsset } from "@/contracts/lesson-content";
import { systemRoot } from "@/services/fileStore";
import { openVfsMedia, vfsWriteBuffer, type VfsMediaSource } from "@/services/persistence/vfs";
import type { query } from "@/services/persistence/db";
import { persistenceEnabled } from "@/services/persistence/config";
import { isManagedEnvironment } from "@/services/runtimeConfig";
import { canManageCourse } from "@/services/backofficeAccess";
import { requestOriginMatches } from "@/services/adminHost";
import { checkEntitlement, getProductCourse, learningGrantCoversCourse, publicFirstLesson, type ProductCourse, type ProductUser } from "@/services/productStore";
import { buildTextLessonPreview } from "./textLessonPreview";
import { courseMediaAssetId, isContentId, lessonContentAssetReferences } from "@/services/lessonContent";
import { isS3ObjectMissing, s3PresignRaw } from "@/services/persistence/s3";
import { findRawCourseMediaKey } from "./courseMediaRaw";

export { COURSE_MEDIA_MAX_BYTES } from "@/contracts/lesson-content";

export class CourseMediaError extends Error {
  constructor(public code: "invalid" | "restricted" | "notFound" | "tooLarge" | "unsupported" | "failed", public status: number, message: string) { super(message); }
}

type Format = { fileType: CourseMediaAsset["fileType"]; mimeType: string; accepted: string[] };
const format = (fileType: Format["fileType"], mimeType: string, ...accepted: string[]): Format => ({ fileType, mimeType, accepted: [mimeType, ...accepted] });
const FORMATS: Record<string, Format> = {
  jpg: format("image", "image/jpeg"), jpeg: format("image", "image/jpeg"),
  png: format("image", "image/png"), gif: format("image", "image/gif"), webp: format("image", "image/webp"),
  pdf: format("pdf", "application/pdf"),
  mp4: format("video", "video/mp4"), mov: format("video", "video/quicktime"), webm: format("video", "video/webm"),
  mp3: format("audio", "audio/mpeg", "audio/mp3"), wav: format("audio", "audio/wav", "audio/wave", "audio/x-wav"),
  ogg: format("audio", "audio/ogg", "application/ogg"), oga: format("audio", "audio/ogg", "application/ogg"),
  m4a: format("audio", "audio/mp4", "audio/x-m4a"), flac: format("audio", "audio/flac", "audio/x-flac"),
  obj: format("model3d", "model/obj", "text/plain", "application/octet-stream"),
  glb: format("model3d", "model/gltf-binary", "application/octet-stream"),
};

function validObj(bytes: Buffer): boolean {
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return false; }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(source)) return false;
  const counts = [0, 0, 0];
  let faces = 0;
  for (const line of source.split(/\r?\n/)) {
    const parts = line.split("#", 1)[0].trim().split(/\s+/);
    const kind = parts.shift();
    if (!kind) continue;
    if (["v", "vt", "vn"].includes(kind)) {
      const index = kind === "v" ? 0 : kind === "vt" ? 1 : 2;
      if (parts.length < (kind === "vt" ? 1 : 3) || parts.length > (kind === "v" ? 4 : 3) || parts.some(value => !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value)) || Math.abs(Number(value)) > 1e9)) return false;
      counts[index]++;
    } else if (kind === "f") {
      if (parts.length < 3 || parts.length > 1000) return false;
      for (const face of parts) {
        if (!/^-?\d+(?:\/(?:-?\d+)?(?:\/-?\d+)?)?$/.test(face)) return false;
        const indices = face.split("/");
        if (indices.some((value, index) => value !== "" && (!Number.isSafeInteger(Number(value)) || Number(value) === 0 || Math.abs(Number(value)) > counts[index]))) return false;
      }
      faces++;
    } else if (!["o", "g", "s"].includes(kind) || parts.join(" ").length > 255 || /[<>\\/:]/.test(parts.join(" "))) {
      // Material files and external textures are deliberately unsupported.
      return false;
    }
  }
  return counts[0] >= 3 && faces > 0;
}

function validGlb(bytes: Buffer): boolean {
  if (bytes.length < 24 || bytes.toString("ascii", 0, 4) !== "glTF" || bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length) return false;
  let offset = 12;
  let document: Record<string, unknown> | undefined;
  let binaryLength = 0;
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32LE(offset), type = bytes.readUInt32LE(offset + 4);
    if (size % 4 || size === 0 || offset + 8 + size > bytes.length) return false;
    if (offset === 12 && type === 0x4e4f534a) {
      if (size > 2 * 1024 * 1024) return false;
      try { document = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(offset + 8, offset + 8 + size))); } catch { return false; }
    } else if (type === 0x004e4942 && !binaryLength) binaryLength = size;
    else return false;
    offset += 8 + size;
  }
  if (offset !== bytes.length || !document || typeof document !== "object" || Array.isArray(document)) return false;
  const asset = document.asset as { version?: unknown } | undefined;
  if (asset?.version !== "2.0" || !Array.isArray(document.meshes) || !document.meshes.length || !Array.isArray(document.buffers) || document.buffers.length !== 1) return false;
  const buffer = document.buffers[0] as { byteLength?: unknown } | null;
  if (!buffer || typeof buffer.byteLength !== "number" || !Number.isSafeInteger(buffer.byteLength) || buffer.byteLength <= 0 || buffer.byteLength > binaryLength || binaryLength - buffer.byteLength > 3) return false;
  const stack: unknown[] = [document];
  let objects = 0;
  while (stack.length) {
    const item = stack.pop();
    if (item && typeof item === "object") {
      if (++objects > 100_000) return false;
      for (const [key, value] of Object.entries(item)) {
        if (key.toLowerCase() === "uri" || key === "url") return false;
        if (value && typeof value === "object") stack.push(value);
      }
    }
  }
  return true;
}

function validIsoMedia(bytes: Buffer, extension: string): boolean {
  let offset = 0, ftyp = false, media = false, movie = false;
  while (offset + 8 <= bytes.length) {
    let size = bytes.readUInt32BE(offset);
    const box = bytes.toString("ascii", offset + 4, offset + 8);
    let headerSize = 8;
    if (size === 1) {
      if (offset + 16 > bytes.length) return false;
      const large = bytes.readBigUInt64BE(offset + 8);
      if (large > BigInt(bytes.length)) return false;
      size = Number(large); headerSize = 16;
    } else if (size === 0) size = bytes.length - offset;
    if (size < headerSize || offset + size > bytes.length) return false;
    if (offset === 0) {
      if (box !== "ftyp" || size < 16) return false;
      const brands = bytes.toString("ascii", offset + 8, offset + size);
      if (extension === "mov" ? !brands.includes("qt  ") : !/(isom|iso[2-9]|mp4[12]|avc1|M4A |M4V |dash|MSNV)/.test(brands)) return false;
      ftyp = true;
    }
    if (box === "mdat" && size > headerSize) media = true;
    if (box === "moov" && size > headerSize) movie = true;
    offset += size;
  }
  return offset === bytes.length && ftyp && media && movie;
}

function matchesSignature(bytes: Buffer, extension: string): boolean {
  const starts = (hex: string) => bytes.subarray(0, hex.length / 2).equals(Buffer.from(hex, "hex"));
  if (extension === "jpg" || extension === "jpeg") return bytes.length >= 4 && starts("ffd8ff") && bytes.subarray(-2).equals(Buffer.from("ffd9", "hex"));
  if (extension === "png") return bytes.length >= 45 && starts("89504e470d0a1a0a") && bytes.toString("ascii", 12, 16) === "IHDR" && bytes.toString("ascii", bytes.length - 8, bytes.length - 4) === "IEND";
  if (extension === "gif") return bytes.length >= 14 && /GIF8[79]a/.test(bytes.toString("ascii", 0, 6)) && bytes[bytes.length - 1] === 0x3b;
  if (extension === "webp") return bytes.length >= 20 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.readUInt32LE(4) + 8 === bytes.length && bytes.toString("ascii", 8, 12) === "WEBP" && ["VP8 ", "VP8L", "VP8X"].includes(bytes.toString("ascii", 12, 16));
  if (extension === "pdf") return /^%PDF-(1\.[0-7]|2\.0)/.test(bytes.toString("ascii", 0, 8)) && /%%EOF\s*$/.test(bytes.subarray(-1024).toString("ascii"));
  if (["mp4", "mov", "m4a"].includes(extension)) return validIsoMedia(bytes, extension);
  if (extension === "webm") return starts("1a45dfa3") && bytes.subarray(0, 4096).includes(Buffer.from("webm")) && bytes.includes(Buffer.from("18538067", "hex"));
  if (extension === "wav") return bytes.length >= 44 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.readUInt32LE(4) + 8 === bytes.length && bytes.toString("ascii", 8, 12) === "WAVE" && bytes.includes(Buffer.from("fmt ")) && bytes.includes(Buffer.from("data"));
  if (extension === "ogg" || extension === "oga") return bytes.length >= 35 && bytes.toString("ascii", 0, 4) === "OggS" && bytes[4] === 0 && (bytes.subarray(0, 512).includes(Buffer.from("OpusHead")) || bytes.subarray(0, 512).includes(Buffer.from("\x01vorbis")));
  if (extension === "flac") return bytes.length >= 42 && bytes.toString("ascii", 0, 4) === "fLaC" && (bytes[4] & 0x7f) === 0 && bytes.readUIntBE(5, 3) === 34;
  if (extension === "mp3") {
    let start = 0;
    if (bytes.toString("ascii", 0, 3) === "ID3") {
      if (bytes.length < 10 || bytes.subarray(6, 10).some(value => value > 127)) return false;
      start = 10 + bytes[6] * 2 ** 21 + bytes[7] * 2 ** 14 + bytes[8] * 128 + bytes[9];
      if (bytes[5] & 0x10) start += 10;
    }
    return bytes.length >= start + 4 && bytes[start] === 0xff && (bytes[start + 1] & 0xe0) === 0xe0 && (bytes[start + 1] & 0x18) !== 0x08 && (bytes[start + 1] & 0x06) !== 0 && (bytes[start + 2] & 0xf0) !== 0xf0 && (bytes[start + 2] & 0xf0) !== 0 && (bytes[start + 2] & 0x0c) !== 0x0c;
  }
  if (extension === "obj") return validObj(bytes);
  if (extension === "glb") return validGlb(bytes);
  return false;
}

export function validateCourseMediaFile(input: { name: string; type: string; bytes: Buffer }): Pick<CourseMediaAsset, "originalName" | "fileType" | "mimeType" | "extension" | "size"> {
  if (!input.bytes.length || input.bytes.length > COURSE_MEDIA_MAX_BYTES) throw new CourseMediaError("tooLarge", 413, "Files must be non-empty and no larger than 25 MiB.");
  if (typeof input.name !== "string" || input.name.length > 255 || /[\u0000-\u001f\u007f/\\]/.test(input.name)) throw new CourseMediaError("invalid", 400, "Invalid filename.");
  const extension = path.extname(input.name).slice(1).toLowerCase();
  const format = FORMATS[extension];
  const mime = input.type.toLowerCase().trim();
  if (!format || (mime && !format.accepted.includes(mime))) throw new CourseMediaError("unsupported", 415, "Unsupported file extension or media type.");
  if (!matchesSignature(input.bytes, extension)) throw new CourseMediaError("unsupported", 415, "File signature or self-contained media structure is invalid.");
  return { originalName: input.name, fileType: format.fileType, mimeType: format.mimeType, extension, size: input.bytes.length };
}

function assetPath(courseId: string, assetId: string, root = systemRoot()): string {
  if (!courseMediaAssetId(`/api/course-media/${courseId}/${assetId}`, courseId)) throw new CourseMediaError("notFound", 404, "Media not found.");
  return path.join(root, "course_media", courseId, `${assetId}.bin`);
}

function checkStorage(): void {
  // Production must never silently fall back to an ephemeral App Runner disk.
  if (isManagedEnvironment() && !persistenceEnabled()) throw new CourseMediaError("failed", 503, "Private media storage is not configured.");
}

export async function requireCourseMediaManager(user: ProductUser | null, courseId: string): Promise<ProductCourse> {
  if (!user || user.status !== "active") throw new CourseMediaError("restricted", 403, "Course management access is required.");
  if (!isContentId(courseId)) throw new CourseMediaError("notFound", 404, "Course not found.");
  const course = await getProductCourse(courseId);
  if (!course || course.id !== courseId) throw new CourseMediaError("notFound", 404, "Course not found.");
  if (!canManageCourse(user, course)) throw new CourseMediaError("restricted", 403, "Course management access is required.");
  return course;
}

export async function uploadCourseMedia(user: ProductUser | null, courseId: string, file: { name: string; type: string; bytes: Buffer }, usage?: string): Promise<CourseMediaAsset> {
  await requireCourseMediaManager(user, courseId);
  const metadata = validateCourseMediaFile(file);
  if (usage && (usage === "course-cover" ? metadata.fileType !== "image" : usage !== `content-${metadata.fileType}`)) throw new CourseMediaError("invalid", 400, "File type does not match its intended use.");
  checkStorage();
  const id = randomUUID();
  const asset: CourseMediaAsset = { ...metadata, id, courseId, url: `/api/course-media/${courseId}/${id}`, createdAt: new Date().toISOString() };
  // One private object keeps metadata and bytes together in local and S3 storage.
  const header = Buffer.from(JSON.stringify({ ...asset, uploadedBy: user!.id }));
  const length = Buffer.alloc(4); length.writeUInt32BE(header.length);
  await vfsWriteBuffer(systemRoot(), assetPath(courseId, id), Buffer.concat([length, header, file.bytes]));
  return asset;
}

type StoredAssetMeta = { asset: CourseMediaAsset; mediaOffset: number };
const STORED_META_TTL_MS = 5 * 60 * 1000;
const storedAssetMeta = new Map<string, { identity: string; meta: StoredAssetMeta; expiresAt: number }>();
const MAX_STORED_MEDIA_META = 512;
function pruneStoredMediaMeta(now: number) {
  for (const [key, entry] of storedAssetMeta) if (entry.expiresAt <= now) storedAssetMeta.delete(key);
  while (storedAssetMeta.size >= MAX_STORED_MEDIA_META) storedAssetMeta.delete(storedAssetMeta.keys().next().value!);
}

/** Test seam: clear cached container headers. */
export function resetStoredAssetMetaCache() {
  storedAssetMeta.clear();
}

function invalidStoredMedia(): never {
  throw new CourseMediaError("failed", 500, "Invalid stored media.");
}

async function notFoundWhenMissing<T>(promise: Promise<T>): Promise<T> {
  try { return await promise; }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT" || isS3ObjectMissing(error)) throw new CourseMediaError("notFound", 404, "Media not found.");
    throw error;
  }
}

async function openStoredAsset(courseId: string, assetId: string, root: string, signal?: AbortSignal, read?: typeof query) {
  checkStorage();
  return notFoundWhenMissing(openVfsMedia(root, assetPath(courseId, assetId, root), signal, read));
}

/** Read the small header from the same file handle or S3 representation as the response. */
async function storedMeta(source: VfsMediaSource, courseId: string, assetId: string, root: string): Promise<StoredAssetMeta> {
  const cacheKey = assetPath(courseId, assetId, root);
  const cached = storedAssetMeta.get(cacheKey);
  if (source.identity && cached?.identity === source.identity && cached.expiresAt > Date.now()) {
    storedAssetMeta.delete(cacheKey); storedAssetMeta.set(cacheKey, cached);
    return cached.meta;
  }

  const totalSize = source.size;
  if (totalSize < 5 || totalSize > COURSE_MEDIA_MAX_BYTES + 8196) invalidStoredMedia();
  const prefix = await notFoundWhenMissing(source.read(0, 3));
  if (prefix.length !== 4) invalidStoredMedia();
  const length = prefix.readUInt32BE(0);
  if (length <= 0 || length > 8192 || length + 4 >= totalSize) invalidStoredMedia();
  const header = await notFoundWhenMissing(source.read(4, 4 + length - 1));
  if (header.length !== length) invalidStoredMedia();
  let asset: CourseMediaAsset;
  try { asset = JSON.parse(header.toString("utf8")); } catch { invalidStoredMedia(); }
  const mediaOffset = 4 + length;
  if (!asset || asset.id !== assetId || asset.courseId !== courseId || asset.url !== `/api/course-media/${courseId}/${assetId}` || !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > COURSE_MEDIA_MAX_BYTES || mediaOffset + asset.size !== totalSize) invalidStoredMedia();
  const meta = { asset, mediaOffset };
  if (source.identity) {
    pruneStoredMediaMeta(Date.now());
    storedAssetMeta.delete(cacheKey);
    storedAssetMeta.set(cacheKey, { identity: source.identity, meta, expiresAt: Date.now() + STORED_META_TTL_MS });
  }
  return meta;
}

async function readStoredAssetMeta(courseId: string, assetId: string, options: { signal?: AbortSignal; read?: typeof query }) {
  const root = systemRoot();
  const source = await openStoredAsset(courseId, assetId, root, options.signal, options.read);
  try {
    return await storedMeta(source, courseId, assetId, root);
  } finally {
    await source.close?.();
  }
}

/** Read a bounded slice for callers that need a Buffer. */
export async function readStoredAssetRange(courseId: string, assetId: string, start: number, end: number, root = systemRoot()): Promise<{ asset: CourseMediaAsset; bytes: Buffer; size: number }> {
  const source = await openStoredAsset(courseId, assetId, root);
  try {
    const { asset, mediaOffset } = await storedMeta(source, courseId, assetId, root);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= asset.size) throw new CourseMediaError("invalid", 416, "Invalid media range.");
    const bytes = await notFoundWhenMissing(source.read(mediaOffset + start, mediaOffset + end));
    if (bytes.length !== end - start + 1) invalidStoredMedia();
    return { asset, bytes, size: asset.size };
  } finally {
    await source.close?.();
  }
}

function contentsOf(lesson: { id: string }): unknown {
  return (lesson as { contents?: unknown }).contents || [];
}

type MediaAccess = { allowed: boolean; fileType?: CourseMediaAsset["fileType"] };

function mediaReference(value: unknown, courseId: string, assetId: string, assumeSanitised = false) {
  const matches = lessonContentAssetReferences(value, courseId, false, assumeSanitised).filter(reference => reference.assetId === assetId);
  return matches.find(reference => reference.fileType !== undefined) ?? matches[0];
}

function courseMediaReference(course: ProductCourse, assetId: string) {
  let untyped: ReturnType<typeof mediaReference> | undefined;
  for (const section of course.sections) {
    for (const lesson of section.lessons) {
      const reference = mediaReference(contentsOf(lesson), course.id, assetId);
      if (reference?.fileType) return reference;
      if (reference) untyped = reference;
    }
  }
  return untyped;
}

async function courseMediaAccess(
  user: ProductUser | null, course: ProductCourse, assetId: string, allowAuthor = false, signal?: AbortSignal,
  grants?: ProductEntitlement[],
): Promise<MediaAccess> {
  if (!courseMediaAssetId(`/api/course-media/${course.id}/${assetId}`, course.id) || (user && user.status !== "active")) return { allowed: false };
  if (allowAuthor && user && canManageCourse(user, course)) {
    const fileType = courseMediaAssetId(course.cover || course.thumbnailPath, course.id) === assetId
      ? "image" : courseMediaReference(course, assetId)?.fileType;
    return { allowed: true, fileType };
  }
  if (course.status !== "published") return { allowed: false };
  if (courseMediaAssetId(course.cover || course.thumbnailPath, course.id) === assetId) {
    const allowed = (await readStoredAssetMeta(course.id, assetId, { signal })).asset.fileType === "image";
    return { allowed, fileType: allowed ? "image" : undefined };
  }
  const preview = publicFirstLesson(course);
  if (preview) {
    const projection = buildTextLessonPreview(preview, course.id, false, course);
    const readable = projection.contents.filter(content => projection.textPreview?.points[content.id] !== "locked");
    // buildTextLessonPreview already applied the strict sanitiser and the
    // preview boundary. Re-sanitising would reject its deliberately url-less
    // withheld videos and deny the media that remains previewable.
    const reference = mediaReference(readable, course.id, assetId, true);
    if (reference) return { allowed: true, fileType: reference.fileType };
  }
  if (!user) return { allowed: false };
  const reference = courseMediaReference(course, assetId);
  if (!reference) return { allowed: false };
  const at = new Date();
  const allowed = grants
    ? grants.some(grant => learningGrantCoversCourse(grant, course) && new Date(grant.validTo) > at)
    : (await checkEntitlement(user.id, course.id)).allowed;
  return { allowed, fileType: allowed ? reference.fileType : undefined };
}

export async function canReadCourseMedia(user: ProductUser | null, course: ProductCourse, assetId: string, allowAuthor = false, signal?: AbortSignal): Promise<boolean> {
  return (await courseMediaAccess(user, course, assetId, allowAuthor, signal)).allowed;
}

/** Optional save-time integrity check, after strict validation and course ownership. */
export async function assertLessonMediaReferences(courseId: string, value: unknown, read?: typeof query): Promise<void> {
  const references = lessonContentAssetReferences(value, courseId, true);
  const assets = new Map<string, CourseMediaAsset>();
  for (const reference of references) {
    if (!assets.has(reference.assetId)) assets.set(reference.assetId, (await readStoredAssetMeta(courseId, reference.assetId, { read })).asset);
    if (reference.fileType && assets.get(reference.assetId)!.fileType !== reference.fileType) throw new CourseMediaError("invalid", 400, "Media type does not match lesson content.");
  }
}

/** Call on the updated aggregate after ownership checks and before committing a draft. */
export async function assertCourseMediaReferences(course: Pick<ProductCourse, "id" | "sections" | "cover" | "thumbnailPath">, read?: typeof query): Promise<void> {
  const cover = course.cover || course.thumbnailPath;
  if (cover) {
    const assetId = courseMediaAssetId(cover, course.id);
    if (!assetId && /\/api\/course-media/i.test(cover)) throw new CourseMediaError("invalid", 400, "A course cover must belong to this course.");
    if (assetId && (await readStoredAssetMeta(course.id, assetId, { read })).asset.fileType !== "image") throw new CourseMediaError("invalid", 400, "A course cover must be an image.");
  }
  for (const section of course.sections) {
    for (const lesson of section.lessons) await assertLessonMediaReferences(course.id, contentsOf(lesson), read);
  }
}

export function parseMediaRange(header: string | null, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || (!match[1] && !match[2]) || size <= 0) return "invalid";
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (suffix <= 0) return "invalid";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : size - 1;
  if (start >= size || end < start) return "invalid";
  return { start, end: Math.min(end, size - 1) };
}

// Browsers commonly ask for `bytes=0-`; cap one stored-media read so an
// open-ended request cannot pull a whole video into memory. The media element
// asks for the next chunk as it plays. A suffix request (`bytes=-N`) is capped
// from the end so a tail read still receives the file's real tail.
export const STORED_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;

export function boundStoredRange(range: { start: number; end: number } | null, preferTail = false): { start: number; end: number } | null {
  if (!range || range.end - range.start + 1 <= STORED_RANGE_CHUNK_BYTES) return range;
  if (preferTail) return { start: range.end - STORED_RANGE_CHUNK_BYTES + 1, end: range.end };
  return { start: range.start, end: range.start + STORED_RANGE_CHUNK_BYTES - 1 };
}

function mediaHeaders(asset: CourseMediaAsset): Headers {
  return new Headers({
    "Content-Type": asset.mimeType,
    "Content-Disposition": `inline; filename="${asset.id}.${asset.extension}"`,
    "Cache-Control": "private, no-store",
    "Vary": "Cookie",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "sandbox; default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    "Accept-Ranges": "bytes",
  });
}

// Only a pending read is timed. Consumer backpressure and total playback
// duration do not count as an idle upstream.
function guardMediaBody(source: Readable, signal?: AbortSignal, idleMs = 30000): Readable {
  const body = Readable.from((async function* () {
    const iterator = source[Symbol.asyncIterator]();
    try {
      for (;;) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const item = await Promise.race([
            iterator.next(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new DOMException("Media stream stalled", "TimeoutError")), idleMs);
            }),
          ]);
          if (item.done) return;
          yield item.value;
        } finally { clearTimeout(timer); }
      }
    } finally { source.destroy(); }
  })(), { objectMode: false });
  // Closing before the generator starts must release the upstream too.
  const onError = (error: Error) => body.destroy(error);
  source.on("error", onError);
  body.once("close", () => { source.destroy(); source.removeListener("error", onError); });
  if (signal) { addAbortSignal(signal, source); addAbortSignal(signal, body); }
  return body;
}

/** Bound headers and stalled reads separately from a healthy body lifetime. */
export async function openBoundedMediaStream(
  openStream: (signal: AbortSignal) => Promise<Readable>, signal?: AbortSignal, milliseconds = 3000, idleMs = 30000,
): Promise<Readable> {
  const stream = await boundedMediaTask(async opening => {
    const body = await openStream(opening);
    if (opening.aborted) { body.destroy(); opening.throwIfAborted(); }
    return body;
  }, milliseconds, signal);
  return guardMediaBody(stream, signal, idleMs);
}

export async function serveCourseMedia(request: Request, user: ProductUser | null, courseId: string, assetId: string, allowAuthor = false): Promise<Response> {
  assetPath(courseId, assetId);
  const { signal } = request;
  signal.throwIfAborted();
  // Admin mode also resolves shadowing and live mirror visibility.
  const local = adminCatalogueEnabled() ? undefined : await readLocalMediaRows(courseId, user?.id);
  const course = local ? local.course : await getProductCourse(courseId);
  signal.throwIfAborted();
  if (!course || course.id !== courseId) throw new CourseMediaError("notFound", 404, "Media not found.");
  const access = await courseMediaAccess(user, course, assetId, allowAuthor, signal, local?.grants);
  signal.throwIfAborted();
  if (!access.allowed) throw new CourseMediaError("notFound", 404, "Media not found.");
  const rawKey = persistenceEnabled() ? await findRawCourseMediaKey(courseId, assetId, { signal, fileType: access.fileType }) : null;
  if (rawKey) {
    signal.throwIfAborted();
    const location = await boundedMediaTask(() => s3PresignRaw(rawKey, undefined, request.method), 3000, signal);
    signal.throwIfAborted();
    return new Response(null, { status: 307, headers: { Location: location, "Cache-Control": "private, no-store", "Vary": "Cookie" } });
  }

  const root = systemRoot();
  const { source, meta } = await boundedMediaTask(async opening => {
    const source = await openStoredAsset(courseId, assetId, root, opening);
    try {
      opening.throwIfAborted();
      const meta = await storedMeta(source, courseId, assetId, root);
      opening.throwIfAborted();
      return { source, meta };
    } catch (error) {
      await source.close?.();
      throw error;
    }
  }, 3000, signal);
  let stream: Readable | undefined;
  try {
    const { asset, mediaOffset } = meta;
    // Uploads validate the complete format before writing this private object.
    // Validate the persisted MIME against the allowed formats before emitting it.
    const format = Object.hasOwn(FORMATS, asset.extension) ? FORMATS[asset.extension] : undefined;
    if (!format || asset.fileType !== format.fileType || asset.mimeType !== format.mimeType) invalidStoredMedia();
    const { size } = asset;
    const headers = mediaHeaders(asset);
    const rangeHeader = request.headers.get("range");
    const head = request.method === "HEAD";
    const requested = head || request.headers.has("if-range") ? null : parseMediaRange(rangeHeader, size);
    if (requested === "invalid") {
      headers.set("Content-Range", `bytes */${size}`);
      headers.set("Content-Length", "0");
      return new Response(null, { status: 416, headers });
    }
    const range = boundStoredRange(requested, /^bytes=-\d+$/i.test(rangeHeader || ""));
    const { start, end } = range ?? { start: 0, end: size - 1 };
    headers.set("Content-Length", String(end - start + 1));
    if (head) return new Response(null, { status: 200, headers });
    if (range) headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
    // Bound the wait for response headers only. The request signal continues
    // to govern the stream after the opening deadline has been cleared.
    stream = await notFoundWhenMissing(openBoundedMediaStream(
      opening => source.stream(mediaOffset + start, mediaOffset + end, opening), signal,
    ));
    const body = Readable.toWeb(stream, {
      strategy: {
        highWaterMark: stream.readableHighWaterMark,
        size: (chunk: Uint8Array) => chunk.byteLength,
      },
    });
    return new Response(body as ReadableStream<Uint8Array>, { status: range ? 206 : 200, headers });
  } catch (error) {
    stream?.destroy();
    throw error;
  } finally {
    // The local stream owns its file handle once created, including on cancellation.
    if (!stream) await source.close?.();
  }
}

export function assertMediaUploadOrigin(request: Request): void {
  if (requestOriginMatches(request)) return;
  throw new CourseMediaError("restricted", 403, "A same-origin request is required.");
}

/** Count streamed bytes before invoking multipart parsing, including chunked requests. */
export async function readCourseMediaUpload(request: Request): Promise<{ file: { name: string; type: string; bytes: Buffer }; usage?: string }> {
  const type = request.headers.get("content-type") || "";
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new CourseMediaError("invalid", 400, "A multipart file upload is required.");
  const limit = COURSE_MEDIA_MAX_BYTES + 64 * 1024;
  const declared = request.headers.get("content-length");
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) throw new CourseMediaError("tooLarge", 413, "Upload exceeds 25 MiB.");
  if (!request.body) throw new CourseMediaError("invalid", 400, "A file is required.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new CourseMediaError("tooLarge", 413, "Upload exceeds 25 MiB.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  let form: FormData;
  try { form = await new Response(new Uint8Array(Buffer.concat(chunks)), { headers: { "Content-Type": type } }).formData(); }
  catch { throw new CourseMediaError("invalid", 400, "Invalid multipart upload."); }
  if ([...form.keys()].some(key => !["file", "usage"].includes(key)) || form.getAll("file").length !== 1 || form.getAll("usage").length > 1) throw new CourseMediaError("invalid", 400, "Exactly one file is required.");
  const file = form.get("file"), usage = form.get("usage");
  if (!file || typeof file === "string" || (usage !== null && typeof usage !== "string")) throw new CourseMediaError("invalid", 400, "Invalid upload fields.");
  if (!file.size || file.size > COURSE_MEDIA_MAX_BYTES) throw new CourseMediaError("tooLarge", 413, "Files must be non-empty and no larger than 25 MiB.");
  return { file: { name: file.name, type: file.type, bytes: Buffer.from(await file.arrayBuffer()) }, ...(usage ? { usage } : {}) };
}

export function courseMediaErrorResponse(error: unknown, requestId: string): Response {
  const known = error instanceof CourseMediaError;
  return Response.json({ ok: false, code: known ? error.code : "failed", message: known ? error.message : "Media request failed.", requestId }, { status: known ? error.status : 500, headers: { "Cache-Control": "private, no-store", "Vary": "Cookie" } });
}
