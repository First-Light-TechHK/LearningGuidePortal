import { lessonPreviewLimit, previewVideoAllowed } from "@/lib/lessonVideoSegments";
import { isLocale } from "@/lib/i18n/config";
import type { LessonNode } from "@/contracts/lesson-content";
import { AdminCatalogueError, adminCatalogueConfig, getCourse } from "./adminCatalogue";
import { hasMirroredMediaGrant, publicFirstLesson, readLearnerCourse, readProductData, type ProductCourse, type ProductLesson, type ProductUser } from "./productStore";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";
import { excerptNodes } from "./textExcerptNodes";
import { isContentId } from "./lessonContent";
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

/** Only the course's own proxy path, with the optional published language selector. */
function mediaAssetId(url: unknown, courseId?: string): string | null {
  if (!courseId || typeof url !== "string") return null;
  const prefix = `/api/admin-course-media/${encodeURIComponent(courseId)}/assets/`;
  if (!url.startsWith(prefix)) return null;
  const match = /^([a-zA-Z0-9_-]+)(?:\?language=([a-zA-Z0-9-]+))?$/.exec(url.slice(prefix.length));
  if (!match || (match[2] && !isLocale(match[2]))) return null;
  return match[1];
}

function courseReferencesAsset(course: ProductCourse, assetId: string) {
  // Mirrors can predate the current adapter. Missing fields must neither
  // suppress a later valid reference nor count as evidence of membership.
  const owned = (value: unknown) => mediaAssetId(value, course.adminCourseId);
  const referencesNode = (node?: LessonNode, thumbnail = node?.thumbnail) => {
    if (!node || !isContentId(node.id) || (node.active !== undefined && node.active !== true)
      || !["image", "video", "model3d", "audio"].includes(node.type)) return false;
    const source = owned(node.url);
    return source !== null && (source === assetId || owned(thumbnail) === assetId);
  };
  const referencesContent = (contents: ProductLesson["contents"]) => Array.isArray(contents) && contents.some(content => {
    if (!content || !isContentId(content.id) || (content.active !== undefined && content.active !== true)) return false;
    if (content.type !== "text") {
      if (content.type !== "video" && content.type !== "pdf") return false;
      const source = owned(content.url);
      if (!source) return false;
      if (source === assetId) return true;
    }
    return Array.isArray(content.nodes) && content.nodes.some(node => referencesNode(node));
  });
  return Array.isArray(course.sections) && course.sections.some(section =>
    Array.isArray(section?.lessons) && section.lessons.some(lesson => {
      if (referencesContent(lesson?.contents)) return true;
      const variants = lesson?.mediaByLanguage;
      if (!variants || typeof variants !== "object" || Array.isArray(variants)) return false;
      return Object.values(variants).some(variant => {
        if (referencesContent(variant?.contents)) return true;
        const exhibits = variant?.exploration?.exhibits;
        return Array.isArray(exhibits) && exhibits.some(item => referencesNode(item?.node, item?.thumbnail));
      });
    }));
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
    return mediaAssetId(content.url, course.adminCourseId) === assetId ||
      excerptNodes(content, course.id).some(node =>
        (mediaAssetId(node.url, course.adminCourseId) === assetId || mediaAssetId(node.thumbnail, course.adminCourseId) === assetId) &&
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
  // An unscanned row is an identity only. Require the current UUID projection
  // and its grant before inspecting assets, even for direct course grants.
  const live = course.adminCatalogueUnavailable ? await readLearnerCourse(course.id, user?.id, request.signal) : undefined;
  if (live?.status === "unavailable") throw new AdminMediaError("Could not verify current course access.", 502);
  if (live && (live.status !== "available" || live.course.adminCourseId !== adminCourseId)) {
    throw new AdminMediaError("Media not found.", 404);
  }
  const enrolledAudience = Boolean(course.adminHidden && user && (live ? live.entitled : hasMirroredMediaGrant(data, user.id, course)));
  if (course.adminHidden && !enrolledAudience) throw new AdminMediaError("Media not found.", 404);

  if (kind === "asset") {
    if (!assetId) throw new AdminMediaError("Media not found.", 404);
    // Direct previews can reference new assets before the ordinary detail cache
    // catches up. Only known assets with a category-independent grant may skip
    // the detail read. Admin still checks publication and membership on each Range.
    if (live || enrolledAudience || !user || !hasMirroredMediaGrant(data, user.id, { ...course, category: null }) || !courseReferencesAsset(course, assetId)) {
      let current: ProductCourse;
      let entitled: boolean;
      if (live) {
        current = live.course;
        entitled = live.entitled;
      } else {
        const detail = await getCourse(adminCourseId, enrolledAudience, request.signal).catch((error: unknown) => {
          if (error instanceof AdminCatalogueError && error.status === 404) throw new AdminMediaError("Media not found.", 404);
          throw new AdminMediaError("Could not verify current course access.", 502);
        });
        current = toProductCourseDetail(detail, new Date().toISOString(), course);
        entitled = Boolean(user && hasMirroredMediaGrant(data, user.id, { ...current, category: adminAccessCategory(detail.category) }));
      }
      if (!courseReferencesAsset(current, assetId)) throw new AdminMediaError("Media not found.", 404);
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
