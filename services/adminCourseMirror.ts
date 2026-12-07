import { AdminCatalogueError, adminCatalogueEnabled, getCourse, listCourses } from "./adminCatalogue";
import { toProductCourseDetail, toProductCourseSummary } from "@/lib/adminCourseAdapter";
import { editProductData, findVisibleCourse, readProductData, type ProductCourse, type ProductData } from "./productStore";

/**
 * Mirrors Admin's online courses into the local product aggregate as read-only rows
 * (`origin: "admin"`). Portal's existing readers (course pages, entitlements, bookmarks,
 * learning overview) already read `data.courses`, so a mirror keeps them unchanged while
 * Admin stays the single writer.
 *
 * Failure policy: on any Admin error the previous mirror is kept; a page is never
 * taken down because Admin is unreachable. Courses that disappear from the projection
 * are archived (not deleted) so saved study records keep a valid course id.
 */

const DEFAULT_TTL_SECONDS = 60;
let lastCatalogueSyncAt = 0;
let lastNoticeRefreshAt = 0;
let catalogueInFlight: Promise<void> | null = null;
const detailInFlight = new Map<string, Promise<void>>();

function ttlMs() {
  const seconds = Number(process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS);
  const effective = Number.isFinite(seconds) && seconds >= 0 ? seconds : DEFAULT_TTL_SECONDS;
  return effective * 1000;
}

function isFresh(at: number | undefined) {
  return typeof at === "number" && at > 0 && Date.now() - at < ttlMs();
}

function log(event: string, detail: Record<string, unknown> = {}) {
  console.warn(JSON.stringify({ type: "admin-course-mirror", event, ...detail }));
}

function errorKind(error: unknown) {
  return error instanceof AdminCatalogueError ? error.kind : "unknown";
}

/** Test seam: forget TTL/in-flight state between cases. */
export function resetAdminCourseMirrorForTests() {
  lastCatalogueSyncAt = 0;
  lastNoticeRefreshAt = 0;
  catalogueInFlight = null;
  detailInFlight.clear();
}

/**
 * Once allocated, a Portal key belongs to one Admin UUID, even after withdrawal.
 * Previously shared keys cannot safely identify the owner of historical grants or
 * progress. Reserve them and give each affected mirror a fresh, deterministic key.
 */
function mirrorKeys(data: ProductData, incomingSlugs: string[]) {
  const courses = data.courses;
  const occupied = new Set<string>();
  const duplicate = new Set<string>();
  const sharedAliases = new Set<string>();
  const aliases = new Set<string>();
  for (const slug of incomingSlugs) {
    // On first sync a shared alias has no established owner. Never let response
    // order decide which UUID takes it.
    if (aliases.has(slug)) sharedAliases.add(slug);
    aliases.add(slug);
  }

  for (const course of courses) {
    if (occupied.has(course.id)) duplicate.add(course.id);
    occupied.add(course.id);
    aliases.add(course.slug);
  }
  for (const course of courses) {
    if (course.adminConflictedId) occupied.add(course.adminConflictedId);
  }

  // A previous slug-based rename may already have orphaned persisted records.
  // A later course must not accidentally inherit those keys on its first sync.
  for (const items of [data.studyRecords, data.studyEvents, data.entitlements, data.subscriptions, data.plans]) {
    for (const item of items) {
      occupied.add(item.courseId);
      if ("scope" in item && item.scope === "course" && item.scopeId) occupied.add(item.scopeId);
    }
  }

  function allocate(adminId: string, preferred?: string) {
    let key = preferred;
    if (!key || occupied.has(key) || sharedAliases.has(key)) {
      const base = `admin-${adminId}`;
      key = base;
      for (let n = 2; occupied.has(key) || aliases.has(key); n++) key = `${base}-${n}`;
    }
    occupied.add(key);
    return key;
  }

  for (const course of courses) {
    if (course.origin !== "admin" || !course.adminCourseId || !duplicate.has(course.id)) continue;
    course.adminConflictedId = course.id;
    course.id = allocate(course.adminCourseId);
  }
  return allocate;
}

/**
 * Refresh the catalogue mirror at most once per TTL. Concurrent callers share one
 * request. Never throws: a degraded Admin is logged and the previous mirror survives.
 */
export async function syncCatalogueIfStale(force = false): Promise<void> {
  if (!adminCatalogueEnabled()) return;
  if (!force && isFresh(lastCatalogueSyncAt)) return;
  if (catalogueInFlight) return catalogueInFlight;

  catalogueInFlight = (async () => {
    try {
      const summaries = await listCourses();
      const nowIso = new Date().toISOString();
      await editProductData(data => {
        const seen = new Set<string>();
        const allocate = mirrorKeys(data, summaries.map(row => typeof row.slug === "string" && row.slug.trim() || row.id));
        for (const summary of summaries) {
          const adminCourseId = summary.id;
          if (!adminCourseId) continue;
          seen.add(adminCourseId);
          const existing = data.courses.find(course => course.origin === "admin" && course.adminCourseId === adminCourseId);
          const mapped = toProductCourseSummary(summary, nowIso, existing);
          if (existing) {
            const index = data.courses.indexOf(existing);
            // Keep the last detail payload until the detail refresh replaces it.
            data.courses[index] = {
              ...existing, ...mapped, archivedAt: null, sections: existing.sections,
              adminDetailSyncedAt: existing.status === "published" && existing.slug === mapped.slug
                ? existing.adminDetailSyncedAt : undefined,
            };
          } else {
            mapped.id = allocate(adminCourseId, mapped.id);
            data.courses.push(mapped);
          }
        }
        for (const course of data.courses) {
          if (course.origin !== "admin" || !course.adminCourseId) continue;
          if (!seen.has(course.adminCourseId) && course.status !== "archived") {
            course.status = "archived";
            course.archivedAt = nowIso;
            course.updatedAt = nowIso;
          }
        }
      });
      lastCatalogueSyncAt = Date.now();
    } catch (error) {
      log("degraded", { kind: errorKind(error) });
    } finally {
      catalogueInFlight = null;
    }
  })();
  return catalogueInFlight;
}

/**
 * A launch email can arrive before the catalogue TTL expires, or after its
 * human-readable slug has changed owners. Only a unique live UUID is trusted.
 * Store-only portals retain their original slug route.
 */
export async function courseNoticeTarget(adminId: string | string[]) {
  if (!adminCatalogueEnabled()) return undefined;
  if (typeof adminId !== "string" || !adminId.trim() || adminId.length > 128) return null;
  const cached = isFresh(lastCatalogueSyncAt);
  await syncCatalogueIfStale();
  async function lookup() {
    const { courses } = await readProductData();
    const matches = courses.filter(course => course.origin === "admin" && course.adminCourseId === adminId);
    const [course] = matches;
    return matches.length === 1 && course.status === "published"
      && findVisibleCourse(courses, course.id, true) === course ? course.id : null;
  }
  const target = await lookup();
  // Bound the extra refresh even if a caller sends many unknown IDs.
  if (target || !cached || Date.now() - lastNoticeRefreshAt < 5_000) return target;
  lastNoticeRefreshAt = Date.now();
  await syncCatalogueIfStale(true);
  return lookup();
}

/**
 * Refresh one mirrored course's detail at most once per TTL. Returns quietly when the
 * slug is not an Admin-mirrored course, so local store courses are untouched.
 */
export async function refreshCourseIfStale(slugOrId: string, force = false): Promise<void> {
  if (!adminCatalogueEnabled()) return;
  await syncCatalogueIfStale();

  const data = await readProductData();
  const course = findVisibleCourse(data.courses, slugOrId, true);
  if (course?.origin !== "admin" || course.status !== "published" || !course.adminCourseId) return;
  const adminCourseId = course.adminCourseId;
  const detailSyncedAt = course.adminDetailSyncedAt ? Date.parse(course.adminDetailSyncedAt) : 0;
  if (!force && isFresh(detailSyncedAt)) return;
  const inFlight = detailInFlight.get(adminCourseId);
  if (inFlight) return inFlight;

  const task = (async () => {
    try {
      const detail = await getCourse(adminCourseId);
      const nowIso = new Date().toISOString();
      await editProductData(aggregate => {
        const row = aggregate.courses.find(item => item.origin === "admin" && item.adminCourseId === adminCourseId);
        // The list owns availability and routing. An in-flight detail must not undo
        // a withdrawal, key repair or rename made while waiting for Admin.
        if (!row || row.status !== "published" || row.id !== course.id || row.slug !== course.slug) return;
        if (detail.slug && detail.slug !== row.slug) return;
        const mapped = toProductCourseDetail(detail, nowIso, row);
        Object.assign(row, mapped, { adminDetailSyncedAt: nowIso });
      });
    } catch (error) {
      log("detail-degraded", { kind: errorKind(error) });
    } finally {
      detailInFlight.delete(adminCourseId);
    }
  })();
  detailInFlight.set(adminCourseId, task);
  return task;
}

/** True when the row is a read-only Admin mirror that authoring must not modify. */
export function isAdminMirroredCourse(course: Pick<ProductCourse, "origin">) {
  return course.origin === "admin";
}
