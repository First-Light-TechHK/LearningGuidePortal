import { lessonPreviewLimit, previewVideoAllowed } from "@/lib/lessonVideoSegments";
import { AdminCatalogueError, adminCatalogueConfig, getCourse } from "./adminCatalogue";
import { hasMirroredMediaGrant, publicFirstLesson, readProductData, type ProductCourse, type ProductLesson, type ProductUser } from "./productStore";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import { excerptNodes } from "./textExcerptNodes";
import { adminAccessCategory, lessonForLanguage, toProductCourseDetail } from "@/lib/adminCourseAdapter";

/**
 * Server-side proxy for Admin-projected course media.
 *
 * Browsers cannot send the `X-API-Key` Admin requires, so a mirrored course's cover and
 * lesson assets point at `/api/admin-course-media/{adminCourseId}/...` on Portal's own
 * origin. This module resolves that to Admin's `/api/portal/v1/media/**`, applies the
 * same access policy as local media (`services/courseMedia.ts`), and streams the bytes.
 */

export type AdminMediaKind = "cover" | "asset";

export class AdminMediaError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = "AdminMediaError";
  }
}

function mediaAssetId(url: unknown): string | null {
  if (typeof url !== "string") return null;
  const marker = "/assets/";
  const index = url.indexOf(marker);
  if (index < 0) return null;
  const assetId = url.slice(index + marker.length).split(/[?#]/)[0];
  return assetId || null;
}

function contentsReferenceAsset(contents: NonNullable<ProductLesson["contents"]>, assetId: string) {
  return contents.some(content =>
    mediaAssetId(content.url) === assetId
    || (content.nodes || []).some(node => mediaAssetId(node.url) === assetId || mediaAssetId(node.thumbnail) === assetId));
}

function courseReferencesAsset(course: ProductCourse, assetId: string) {
  return course.sections.some(section => section.lessons.some(lesson =>
    contentsReferenceAsset(lesson.contents || [], assetId)
    || Object.values(lesson.mediaByLanguage || {}).some(variant =>
      contentsReferenceAsset(variant.contents, assetId) ||
      variant.exploration?.exhibits.some(item => mediaAssetId(item.node.url) === assetId || mediaAssetId(item.thumbnail) === assetId))));
}

function allowsPreview(
  request: Request,
  user: ProductUser | null,
  course: ProductCourse,
  assetId: string,
) {
  const preview = publicFirstLesson(course);
  if (!preview) return false;
  const language = new URL(request.url).searchParams.get("language") || course.defaultContentLanguage || "";
  const localizedPreview = lessonForLanguage(preview, language, course.defaultContentLanguage);
  const contents = localizedPreview.contents || [];
  const policy = textLessonPreviewPolicy(contents, localizedPreview.preview);
  const cutoff = lessonPreviewLimit(localizedPreview.preview);
  return contents.some(content => {
    if (content.active === false || policy.points[content.id] === "locked") return false;
    if ((content.videoSegment && !user) || !previewVideoAllowed(content, cutoff)) return false;
    return mediaAssetId(content.url) === assetId ||
      excerptNodes(content, course.id).some(node =>
        (mediaAssetId(node.url) === assetId || mediaAssetId(node.thumbnail) === assetId) &&
        previewVideoAllowed(content, cutoff, node.triggerTime));
  });
}

function upstreamPath(kind: AdminMediaKind, adminCourseId: string, assetId?: string) {
  const course = encodeURIComponent(adminCourseId);
  return kind === "cover"
    ? `/api/portal/v1/media/${course}/cover`
    : `/api/portal/v1/media/${course}/assets/${encodeURIComponent(assetId || "")}`;
}

export async function proxyAdminCourseMedia(
  request: Request,
  user: ProductUser | null,
  kind: AdminMediaKind,
  adminCourseId: string,
  assetId?: string,
): Promise<Response> {
  const config = adminCatalogueConfig();
  if (config.mode !== "admin") throw new AdminMediaError("Media not found.", 404);

  const data = await readProductData();
  const course = data.courses.find(item => item.origin === "admin"
    && item.adminCourseId === adminCourseId && item.status === "published");
  if (!course) throw new AdminMediaError("Media not found.", 404);
  const enrolledAudience = Boolean(course.adminHidden && user && hasMirroredMediaGrant(data, user.id, course));
  if (course.adminHidden && !enrolledAudience) throw new AdminMediaError("Media not found.", 404);

  if (kind === "asset") {
    if (!assetId) throw new AdminMediaError("Media not found.", 404);
    // Direct previews can reference new assets before the ordinary detail cache
    // catches up. Only known assets with a category-independent grant may skip
    // the detail read. Admin still checks publication and membership on each Range.
    if (enrolledAudience || !user || !hasMirroredMediaGrant(data, user.id, { ...course, category: null }) || !courseReferencesAsset(course, assetId)) {
      const detail = await getCourse(adminCourseId, enrolledAudience).catch((error: unknown) => {
        if (error instanceof AdminCatalogueError && error.status === 404) throw new AdminMediaError("Media not found.", 404);
        throw new AdminMediaError("Could not verify current course access.", 502);
      });
      const current = toProductCourseDetail(detail, new Date().toISOString(), course);
      if (!courseReferencesAsset(current, assetId)) throw new AdminMediaError("Media not found.", 404);
      const entitled = user && hasMirroredMediaGrant(data, user.id, { ...current, category: adminAccessCategory(detail.category) });
      if (!entitled && (enrolledAudience || !allowsPreview(request, user, current, assetId))) {
        throw new AdminMediaError("This media requires course access.", 403);
      }
    }
  }

  const baseUrl = process.env.ADMIN_PORTAL_BASE_URL?.trim().replace(/\/+$/, "") || "";
  const token = process.env.ADMIN_PORTAL_API_TOKEN?.trim() || "";
  const headers: Record<string, string> = { "X-API-Key": token };
  const range = request.headers.get("range");
  if (range) headers.Range = range;
  const ifRange = request.headers.get("if-range");
  if (ifRange) headers["If-Range"] = ifRange;

  // Bound the wait for headers. A healthy video range may stream for much longer.
  const headerDeadline = new AbortController();
  const timer = setTimeout(() => headerDeadline.abort(), config.timeoutMs);
  let upstream: Response;
  try {
    upstream = await fetch(`${baseUrl}${upstreamPath(kind, adminCourseId, assetId)}${enrolledAudience ? "?audience=enrolled" : ""}`, {
      method: request.method === "HEAD" ? "HEAD" : "GET",
      headers,
      cache: "no-store",
      signal: AbortSignal.any([request.signal, headerDeadline.signal]),
    });
  } catch {
    throw new AdminMediaError("Course media is temporarily unavailable.", 502);
  } finally {
    clearTimeout(timer);
  }

  if (!upstream.ok && upstream.status !== 416) {
    await upstream.body?.cancel().catch(() => {});
    if (upstream.status === 404) throw new AdminMediaError("Media not found.", 404);
    if (upstream.status === 401 || upstream.status === 403) throw new AdminMediaError("Course media is not authorised.", 502);
    throw new AdminMediaError("Course media is temporarily unavailable.", 502);
  }

  const responseHeaders = new Headers();
  for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  responseHeaders.set("Cache-Control", "private, no-store");
  responseHeaders.set("Vary", "Cookie");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}

export function adminMediaErrorResponse(error: unknown): Response {
  const status = error instanceof AdminMediaError ? error.status : 500;
  return new Response(null, { status, headers: { "Cache-Control": status === 500 ? "no-store" : "private, no-store" } });
}
