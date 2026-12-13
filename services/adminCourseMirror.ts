import { createHash, randomUUID } from "node:crypto";
import { cache } from "react";
import { AdminCatalogueError, adminCatalogueEnabled, getCourse, listCourses } from "./adminCatalogue";
import { toProductCourseDetail, toProductCourseSummary } from "@/lib/adminCourseAdapter";
import { canAccessHiddenCourse, editProductData, findVisibleCourse, readProductData, type ProductCourse, type ProductData } from "./productStore";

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
let nextRead = 0;
let lastSuccessfulRead = 0;
let preparingRead: Promise<boolean> | null = null;
const detailInFlight = new Map<string, Promise<boolean>>();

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
  nextRead = lastSuccessfulRead = 0;
  preparingRead = null;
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

function sameCourseIdentity(left: ProductCourse, right: ProductCourse) {
  return left.id === right.id && left.adminCourseId === right.adminCourseId && left.slug === right.slug
    && left.adminPublishedVersionId === right.adminPublishedVersionId
    && Boolean(left.adminHidden) === Boolean(right.adminHidden)
    && left.category === right.category && Boolean(left.categoryUnmapped) === Boolean(right.categoryUnmapped);
}

function syllabusFields(detail: ProductCourse) {
  const { overview, detailByLanguage, outcomes, features, professor, teacherName, sections, defaultContentLanguage, learningLanguages, adminDetailSyncedAt } = detail;
  return { overview, detailByLanguage, outcomes, features, professor, teacherName, sections, defaultContentLanguage, learningLanguages, adminDetailSyncedAt };
}

// A list refresh only owns the short descriptions. An older Admin can omit
// the whole map, but a supplied map replaces all previous summaries.
function refreshSummaries(previous: ProductCourse["detailByLanguage"], summaries: ProductCourse["detailByLanguage"]) {
  if (!previous || !summaries) return summaries ?? previous;
  const languages = new Set([...Object.keys(previous), ...Object.keys(summaries)]);
  return Object.fromEntries(Array.from(languages, language => [
    language, { ...previous[language], shortDescription: summaries[language]?.shortDescription },
  ]));
}

/**
 * The detail TTL is never evidence that a course is still on sale or available.
 * Fetch a complete, validated projection outside the product lock on each read.
 * An unchanged list costs no product write. If another worker committed while we
 * were fetching, re-read Admin instead of overwriting it with an older response.
 */
async function reconcileCatalogue(force: boolean): Promise<boolean> {
  const read = ++nextRead;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Readers can join until the upstream request actually begins. A later
      // reader must not inherit a snapshot that predates its own request.
      const before = await readProductData().finally(() => {
        if (!force && attempt === 0) preparingRead = null;
      });
      const revision = before.adminCatalogueSnapshot?.revision;
      const summaries = await listCourses(true);
      if (read < lastSuccessfulRead) return true;
      // Remap old mirrored rows once to hydrate the learning languages already in the upstream list.
      const digest = createHash("sha256").update(JSON.stringify({ summaries, mirrorSchemaVersion: 2 })).digest("hex");
      if (!force && before.adminCatalogueSnapshot?.digest === digest) {
        const current = await readProductData();
        if (current.adminCatalogueSnapshot?.revision !== revision) continue;
        // Imported legacy data may have ambiguous IDs even when Admin did not change.
        if (new Set(current.courses.map(course => course.id)).size === current.courses.length) {
          lastSuccessfulRead = Math.max(lastSuccessfulRead, read);
          return true;
        }
      }
      const committed = await editProductData(data => {
        if (read < lastSuccessfulRead) return true;
        if (data.adminCatalogueSnapshot?.revision !== revision) return false;
        const nowIso = new Date().toISOString();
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
            // A new publication must replace the previous edition's detail.
            const sameVersion = existing.adminPublishedVersionId === mapped.adminPublishedVersionId;
            const keepSyllabus = sameVersion && (existing.status === "published" || Boolean(mapped.adminPublishedVersionId));
            data.courses[index] = keepSyllabus
              ? { ...existing, ...mapped, archivedAt: null, sections: existing.sections,
                detailByLanguage: refreshSummaries(existing.detailByLanguage, mapped.detailByLanguage),
                adminDetailSyncedAt: sameCourseIdentity(existing, mapped) ? existing.adminDetailSyncedAt : undefined }
              : { ...mapped, adminConflictedId: existing.adminConflictedId,
                tutorKnowledgeCourseId: existing.tutorKnowledgeCourseId, archivedAt: null };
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
        data.adminCatalogueSnapshot = { revision: randomUUID(), digest };
        return true;
      });
      if (committed) {
        lastSuccessfulRead = Math.max(lastSuccessfulRead, read);
        return true;
      }
    }
  } catch (error) {
    log("degraded", { kind: errorKind(error) });
  }
  return false;
}

// React scopes this memo to one server render. Route handlers and other
// callers outside a render can still share the pre-fetch work above.
const validateForRender = cache(() => preparingRead ??= reconcileCatalogue(false));

export async function syncCatalogueIfStale(force = false): Promise<boolean> {
  if (!adminCatalogueEnabled()) return true;
  return force ? reconcileCatalogue(true) : validateForRender();
}

/**
 * A launch email can arrive before the catalogue TTL expires, or after its
 * human-readable slug has changed owners. Only a unique live UUID is trusted.
 * Store-only portals retain their original slug route.
 */
export async function courseNoticeTarget(adminId: string | string[]) {
  if (!adminCatalogueEnabled()) return undefined;
  if (typeof adminId !== "string" || !adminId.trim() || adminId.length > 128) return null;
  if (!await syncCatalogueIfStale()) return null;
  const { courses } = await readProductData();
  const matches = courses.filter(course => course.origin === "admin" && course.adminCourseId === adminId);
  const [course] = matches;
  return matches.length === 1 && course.status === "published"
    && findVisibleCourse(courses, course.id, true) === course ? course.id : null;
}

/**
 * A public Lesson embeds readable text directly in the server response. Trial
 * changes are absent from list summaries and may leave the revision unchanged,
 * so neither the detail TTL nor an earlier in-flight request can grant access.
 * Return only this request's projection, never a fallback or a cache write.
 */
export async function readPublicLessonCourse(slugOrId: string): Promise<ProductCourse | null> {
  const verified = await syncCatalogueIfStale();
  const before = await readProductData();
  const course = findVisibleCourse(before.courses, slugOrId, true);
  if (!course || course.status !== "published") return null;
  if (course.origin !== "admin") return course;
  if (!verified || !course.adminCourseId) return null;
  try {
    const detail = await getCourse(course.adminCourseId);
    const projected = toProductCourseDetail(detail, new Date().toISOString(), course);
    if (!sameCourseIdentity(projected, course)) return null;
    const after = await readProductData();
    const current = findVisibleCourse(after.courses, slugOrId, true);
    if (after.adminCatalogueSnapshot?.revision !== before.adminCatalogueSnapshot?.revision
      || current?.status !== "published" || !sameCourseIdentity(current, course)) return null;
    return { ...current, ...syllabusFields(projected) };
  } catch (error) {
    log("preview-degraded", { kind: errorKind(error) });
    return null;
  }
}

/**
 * Refresh one mirrored course's detail at most once per TTL. Returns quietly when the
 * slug is not an Admin-mirrored course, so local store courses are untouched.
 */
export async function refreshCourseIfStale(slugOrId: string, force = false, userId?: string): Promise<boolean> {
  if (!adminCatalogueEnabled()) return true;
  if (!await syncCatalogueIfStale()) return false;

  const data = await readProductData();
  const course = findVisibleCourse(data.courses, slugOrId, true, Boolean(userId));
  if (course?.origin !== "admin" || course.status !== "published" || !course.adminCourseId) return true;
  if (course.adminHidden && (!userId || !canAccessHiddenCourse(data, userId, course))) return false;
  const adminCourseId = course.adminCourseId;
  const detailSyncedAt = course.adminDetailSyncedAt ? Date.parse(course.adminDetailSyncedAt) : 0;
  if (!force && isFresh(detailSyncedAt)) return true;
  const revision = data.adminCatalogueSnapshot?.revision;
  const detailKey = JSON.stringify([adminCourseId, revision]);
  const inFlight = detailInFlight.get(detailKey);
  if (inFlight) return inFlight;

  const task = (async () => {
    try {
      const detail = await getCourse(adminCourseId, Boolean(course.adminHidden));
      const projected = toProductCourseDetail(detail, new Date().toISOString(), course);
      if (!sameCourseIdentity(projected, course)) return false;
      return await editProductData(aggregate => {
        const row = aggregate.courses.find(item => item.origin === "admin" && item.adminCourseId === adminCourseId);
        if (aggregate.adminCatalogueSnapshot?.revision !== revision
          || row?.status !== "published" || !sameCourseIdentity(row, course)) return false;
        // Availability, category and card fields come from the catalogue list.
        Object.assign(row, syllabusFields(projected));
        return true;
      });
    } catch (error) {
      log("detail-degraded", { kind: errorKind(error) });
      return false;
    } finally {
      detailInFlight.delete(detailKey);
    }
  })();
  detailInFlight.set(detailKey, task);
  return task;
}

/** True when the row is a read-only Admin mirror that authoring must not modify. */
export function isAdminMirroredCourse(course: Pick<ProductCourse, "origin">) {
  return course.origin === "admin";
}
