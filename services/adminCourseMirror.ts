import { mirrorKeys } from "@/lib/courseMirrorKeys";
import { deliverySource, deliveryReady } from "@/repositories/courseDelivery";
import { changeCatalogue, changeSyllabus, readCatalogueRevision, readCatalogueRows } from "@/repositories/catalogueRows";
import { readCourseView } from "@/repositories/courseLearnerRows";
import { createHash, randomUUID } from "node:crypto";
import { cache } from "react";
import { AdminCatalogueError, adminCatalogueEnabled, getCourse, readCatalogueSnapshot, type CatalogueCheck, type CatalogueValidator } from "./adminCatalogue";
import { toProductCourseDetail, toProductCourseSummary } from "@/lib/adminCourseAdapter";
import { hasCurrentSyllabus, syllabusMatchesSummary } from "@/lib/courseSyllabus";
import { canAccessHiddenCourse, editProductData, findVisibleCourse, readProductData, type ProductCourse, type ProductData } from "./productStore";

/**
 * Mirrors Admin's online courses into the local product aggregate as read-only rows
 * (`origin: "admin"`). Portal's existing readers (course pages, entitlements, bookmarks,
 * learning overview) already read `data.courses`, so a mirror keeps them unchanged while
 * Admin stays the single writer.
 *
 * A failed scan preserves storage and must not authorize a stale mirror. A
 * partial scan verifies only returned rows. A complete scan can archive missing
 * courses while retaining their identity for historical study records.
 */

const DEFAULT_TTL_SECONDS = 60;
let nextRead = 0;
let lastSuccessfulRead = 0;
// A hint only. The authoritative mirror and its revision are shared in PG.
let verified: { revision: string; digest: string; validator: CatalogueValidator } | undefined;
let preparingRead: Promise<boolean> | null = null;
let ordinaryLists: { active: number; wake?: () => void } = { active: 0 };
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
  verified = undefined;
  preparingRead = null;
  ordinaryLists = { active: 0 };
  detailInFlight.clear();
}

export function sameAdminCourseAccess(left: ProductCourse, right: ProductCourse) {
  return left.id === right.id && left.adminCourseId === right.adminCourseId && left.slug === right.slug
    && left.adminPublishedVersionId === right.adminPublishedVersionId
    && left.status === right.status
    && Boolean(left.adminHidden) === Boolean(right.adminHidden)
    && Boolean(left.adminCatalogueUnavailable) === Boolean(right.adminCatalogueUnavailable)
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
 * Fetch the current projection outside the product lock on each read.
 * An unchanged list costs no product write. If another worker committed while we
 * were fetching, re-read Admin instead of overwriting it with an older response.
 */
function* referencedKeys(data: ProductData) {
  for (const items of [data.studyRecords, data.studyEvents, data.entitlements, data.subscriptions, data.plans]) {
    for (const item of items) {
      yield item.courseId;
      if ("scopeId" in item && item.scopeId
        && (item.scope === "course" || (!item.scope && item.courseId !== "*"))) yield item.scopeId;
    }
  }
}

async function catalogueState() {
  const state = await readCatalogueRevision();
  if (state) return { ...state, unique: true };
  const { adminCatalogueSnapshot, courses } = await readProductData();
  return { adminCatalogueSnapshot, unique: new Set(courses.map(course => course.id)).size === courses.length };
}

async function readOrdinaryList(check: CatalogueCheck) {
  const lists = ordinaryLists;
  lists.active++;
  try {
    return await readCatalogueSnapshot(true, check);
  } finally {
    lists.active--;
    lists.wake?.();
  }
}

async function reconcileCatalogue(force: boolean): Promise<boolean> {
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Readers can join until the upstream request actually begins. A later
      // reader must not inherit a snapshot that predates its own request.
      const before = await catalogueState().finally(() => {
        if (!force && attempt === 0) preparingRead = null;
      });
      const read = ++nextRead;
      const prior = before.adminCatalogueSnapshot;
      const revision = prior?.revision;
      const check: CatalogueCheck = {};
      if (!force && attempt === 0 && before.unique && prior?.completeness === "complete"
        && !prior.interruptedAfterId && verified && verified.revision === revision && verified.digest === prior.digest) {
        check.previous = verified.validator;
      }
      const snapshot = force ? await readCatalogueSnapshot(true, check) : await readOrdinaryList(check);
      if (read < lastSuccessfulRead) return true;
      if (snapshot === null) {
        // Another worker may have replaced the mirror while Admin was answering.
        // In that case re-read the full page, never apply a 304 to the new rows.
        const current = await catalogueState();
        const marker = current.adminCatalogueSnapshot;
        if (!check.previous || !current.unique || marker?.completeness !== "complete" || marker.interruptedAfterId
          || marker.revision !== revision || marker.digest !== prior?.digest) continue;
        lastSuccessfulRead = Math.max(lastSuccessfulRead, read);
        return true;
      }
      const summaries = snapshot.courses.filter(row => row.liveStatus === undefined || row.liveStatus === "ONLINE" || row.liveStatus === "HIDDEN");
      // Older projections silently dropped rows whose published version could
      // not be read. Their presence is positive evidence; their absence is not.
      const complete = snapshot.authoritative && snapshot.completeness === "complete" && summaries.length === snapshot.courses.length;
      const { interruptedAfterId } = snapshot;
      const digest = createHash("sha256").update(JSON.stringify({ summaries, complete, interruptedAfterId, mirrorSchemaVersion: 3 })).digest("hex");
      function accept(appliedRevision?: string) {
        if (read >= lastSuccessfulRead) {
          lastSuccessfulRead = read;
          verified = complete && appliedRevision && check.received
            ? { revision: appliedRevision, digest, validator: check.received } : undefined;
        }
        return true;
      }
      if (!force && prior?.digest === digest) {
        const current = await catalogueState();
        if (current.adminCatalogueSnapshot?.revision !== revision || current.adminCatalogueSnapshot?.digest !== digest) continue;
        // Imported legacy data may have ambiguous IDs even when Admin did not change.
        if (current.unique) return accept(revision);
      }
      const nextRevision = randomUUID();
      const apply = (data: Pick<ProductData, "courses" | "adminCatalogueSnapshot">, reserved: Iterable<string>) => {
        if (read < lastSuccessfulRead) return true;
        if (data.adminCatalogueSnapshot?.revision !== revision) return false;
        const nowIso = new Date().toISOString();
        const seen = new Set<string>();
        const allocate = mirrorKeys(data.courses, summaries.map(row => typeof row.slug === "string" && row.slug.trim() || row.id), reserved);
        for (const summary of summaries) {
          const adminCourseId = summary.id;
          if (!adminCourseId) continue;
          seen.add(adminCourseId);
          const existing = data.courses.find(course => course.origin === "admin" && course.adminCourseId === adminCourseId);
          const mapped = toProductCourseSummary(summary, nowIso, existing);
          const sameAccess = Boolean(existing && sameAdminCourseAccess(existing, mapped));
          mapped.adminAccessRevision = sameAccess && existing?.adminAccessRevision || randomUUID();
          mapped.adminCatalogueUnavailable = undefined;
          if (existing) {
            const index = data.courses.indexOf(existing);
            // A new publication must replace the previous edition's detail.
            const sameVersion = existing.adminPublishedVersionId === mapped.adminPublishedVersionId;
            const keepSyllabus = sameVersion && (existing.status === "published" || Boolean(mapped.adminPublishedVersionId));
            data.courses[index] = keepSyllabus
              ? { ...existing, ...mapped, archivedAt: null, sections: existing.sections,
                detailByLanguage: refreshSummaries(existing.detailByLanguage, mapped.detailByLanguage),
                adminDetailSyncedAt: sameAccess ? existing.adminDetailSyncedAt : undefined }
              : { ...mapped, adminConflictedId: existing.adminConflictedId,
                tutorKnowledgeCourseId: existing.tutorKnowledgeCourseId, archivedAt: null };
          } else {
            mapped.id = allocate(adminCourseId, mapped.id);
            data.courses.push(mapped);
          }
        }
        for (const course of data.courses) {
          if (course.origin !== "admin" || !course.adminCourseId || seen.has(course.adminCourseId)) continue;
          if (!complete && course.status === "published" && !course.adminCatalogueUnavailable) {
            course.adminCatalogueUnavailable = true;
            course.adminAccessRevision = randomUUID();
          } else if (complete && course.status !== "archived") {
            course.status = "archived";
            course.adminCatalogueUnavailable = undefined;
            course.adminAccessRevision = randomUUID();
            course.archivedAt = nowIso;
            course.updatedAt = nowIso;
          }
        }
        data.adminCatalogueSnapshot = { revision: nextRevision, digest, completeness: complete ? "complete" : "partial", interruptedAfterId };
        return true;
      };
      const committed = await changeCatalogue(summaries.map(row => row.id), apply)
        ?? await editProductData(data => apply(data, referencedKeys(data)));
      if (committed) return accept(nextRevision);
    }
  } catch (error) {
    log("degraded", { kind: errorKind(error) });
  }
  return false;
}

function prepareCatalogueRead() {
  const lists = ordinaryLists;
  if (!lists.active) return reconcileCatalogue(false);

  // Only one batch can be preparing. An earlier scan can wake it, never
  // supply its result. Keep one timer, with no chained waiters on a hung scan.
  return new Promise<void>(resolve => {
    const timer = setTimeout(start, 3);
    function start() {
      clearTimeout(timer);
      lists.wake = undefined;
      resolve();
    }
    lists.wake = start;
  }).then(() => reconcileCatalogue(false));
}

// React scopes this memo to one server render. Route handlers and other
// callers outside a render can still share the pre-fetch work above.
const validateForRender = cache(() => preparingRead ??= prepareCatalogueRead());

export async function syncCatalogueIfStale(force = false): Promise<boolean> {
  if (!adminCatalogueEnabled()) return true;
  if (deliverySource()) return deliveryReady();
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
  const { courses } = await readCatalogueRows(true) ?? await readProductData();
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
  const before = await readCourseView(slugOrId);
  const course = findVisibleCourse(before.courses, slugOrId, true);
  if (!course || course.status !== "published") return null;
  if (course.origin !== "admin") return course;
  if (!verified || !course.adminCourseId) return null;
  try {
    if (deliverySource()) return hasCurrentSyllabus(course) ? course : null;
    const detail = await getCourse(course.adminCourseId);
    if (!Array.isArray(detail.sections)) return null;
    const projected = toProductCourseDetail(detail, new Date().toISOString(), course);
    if (!hasCurrentSyllabus(projected) || !sameAdminCourseAccess(projected, course) || !syllabusMatchesSummary(course, projected.sections)) return null;
    const after = await readCourseView(slugOrId);
    const current = findVisibleCourse(after.courses, slugOrId, true);
    if (current?.status !== "published" || current.adminAccessRevision !== course.adminAccessRevision
      || !sameAdminCourseAccess(current, course) || !syllabusMatchesSummary(current, projected.sections)) return null;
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

  const data = await readCourseView(slugOrId, userId);
  const course = findVisibleCourse(data.courses, slugOrId, true, Boolean(userId));
  if (!course) return !data.courses.some(row => row.origin === "admin" && row.adminCatalogueUnavailable
    && (row.id === slugOrId || row.slug === slugOrId));
  if (course.origin !== "admin" || course.status !== "published" || !course.adminCourseId) return true;
  if (course.adminHidden && (!userId || !canAccessHiddenCourse(data, userId, course))) return false;
  return refreshVerifiedCourseDetail(course, force);
}

/** Hydrate a row selected from a verified catalogue without scanning that catalogue again. */
export async function refreshVerifiedCourseDetail(course: ProductCourse, force = false): Promise<boolean> {
  if (course.origin !== "admin" || course.status !== "published" || course.adminCatalogueUnavailable || !course.adminCourseId) return false;
  if (deliverySource()) return hasCurrentSyllabus(course) && await deliveryReady();
  const adminCourseId = course.adminCourseId;
  const detailSyncedAt = course.adminDetailSyncedAt ? Date.parse(course.adminDetailSyncedAt) : 0;
  if (!force && isFresh(detailSyncedAt) && hasCurrentSyllabus(course)) return true;
  const revision = course.adminAccessRevision;
  const detailKey = JSON.stringify([adminCourseId, revision]);
  const inFlight = detailInFlight.get(detailKey);
  if (inFlight) return inFlight;

  const task = (async () => {
    try {
      const detail = await getCourse(adminCourseId, Boolean(course.adminHidden));
      if (!Array.isArray(detail.sections)) return false;
      const projected = toProductCourseDetail(detail, new Date().toISOString(), course);
      if (!hasCurrentSyllabus(projected) || !sameAdminCourseAccess(projected, course)) return false;
      const apply = (row?: ProductCourse) => {
        if (row?.status !== "published" || row.adminAccessRevision !== revision
          || !sameAdminCourseAccess(row, course) || !syllabusMatchesSummary(row, projected.sections)) return false;
        // Availability, category and card fields come from the catalogue list.
        Object.assign(row, syllabusFields(projected));
        return true;
      };
      return await changeSyllabus(adminCourseId, apply)
        ?? await editProductData(data => apply(data.courses.find(item =>
          item.origin === "admin" && item.adminCourseId === adminCourseId)));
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
