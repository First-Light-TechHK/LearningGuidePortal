import { effectiveLessonNumber, lessonSlots } from "@/lib/courseSyllabus";
import { createHash } from "node:crypto";
import type { ProductCourse, ProductLesson, ProductStudyEvent, ProductStudyRecord } from "./productStore";
import type { LessonBookmark, LessonBookmarkInput, LessonBookmarksByLanguage, LessonBookmarkSnapshot } from "@/contracts/lesson-bookmark";
import type { LessonContent } from "@/contracts/lesson-content";
import type { KnowledgePosition } from "@/contracts/knowledge-progress";
import { courseKnowledgePoints } from "@/lib/knowledgeProgress";
import { sameVideoSource, sourceKey, videoLessonPoint } from "@/lib/videoLessonPoint";
import { LessonBookmarkError } from "@/contracts/lesson-bookmark";
import { lessonEditionLanguage as bookmarkLanguage, lessonForLanguage } from "@/lib/adminCourseAdapter";

export function lessonBookmarkContext(course: ProductCourse, lessonId: string, mode: "video" | "text", language?: string) {
  const lessons = lessonSlots(course);
  const index = lessons.findIndex(item => item?.id === lessonId);
  const sourceLesson = index >= 0 ? lessons[index] : undefined;
  if (!sourceLesson) throw new LessonBookmarkError("not_found", 404);
  const lesson = lessonForLanguage(sourceLesson, language || course.defaultContentLanguage || "", course.defaultContentLanguage);
  const points = (lesson.contents || []).filter(point => point.active !== false && (mode === "video" ? point.type === "video" : point.type !== "video"));
  if (!points.length && (mode === "video" || !lesson.body?.trim())) throw new LessonBookmarkError("mode_unavailable", 400);
  const editionLanguage = bookmarkLanguage(sourceLesson, course.defaultContentLanguage, language);
  return { lesson, points, editionLanguage, contentVersion: bookmarkVersion(mode, lesson.body, points), number: effectiveLessonNumber(sourceLesson, index + 1) };
}

function hashBookmarkValue(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function bookmarkVersion(mode: LessonBookmarkInput["mode"], body: string, points: LessonContent[], legacy = false) {
  const mediaIdentity = mode === "video" && !legacy;
  return hashBookmarkValue({
    version: mediaIdentity ? 2 : undefined,
    mode,
    body: mode === "text" ? body : undefined,
    points: points.map(point => ({
      id: point.id,
      type: point.type,
      html: point.html,
      url: point.url && (mediaIdentity ? sourceKey(point.url) : point.url.split("?")[0]),
      startSeconds: point.startSeconds,
      segmentId: mediaIdentity ? point.videoSegment?.id : undefined,
    })),
  });
}

/** Read old single-slot checkpoints in the language they were written for. */
export function studyBookmarkSlots(course: ProductCourse, record: ProductStudyRecord | undefined): LessonBookmarksByLanguage {
  const valid = (bookmark: LessonBookmark | undefined): bookmark is LessonBookmark =>
    Boolean(bookmark && (bookmark.mode === "text" || bookmark.mode === "video")
      && Number.isSafeInteger(bookmark.revision) && bookmark.revision >= 0);
  if (record?.lessonBookmarksByLanguage) {
    // Treat an absent historical slot as empty. Keep valid siblings and do
    // not mutate the stored object while reading it for another language.
    return Object.fromEntries(Object.entries(record.lessonBookmarksByLanguage).map(([language, lessons]) => [
      language, Object.fromEntries(Object.entries(lessons ?? {}).map(([id, modes]) => [
        id, Object.fromEntries(Object.entries(modes ?? {}).filter(([mode, value]) => valid(value) && value.mode === mode)),
      ])),
    ]));
  }
  const result: LessonBookmarksByLanguage = {};
  const lessons = new Map(lessonSlots(course).filter(lesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  for (const [lessonId, modes] of Object.entries(record?.lessonBookmarks || {})) {
    for (const bookmark of Object.values(modes ?? {})) {
      if (!valid(bookmark)) continue;
      const language = bookmarkLanguage(lessons.get(lessonId), course.defaultContentLanguage, bookmark.language);
      const current = result[language];
      if (!current?.[lessonId]?.[bookmark.mode]) {
        result[language] = { ...current, [lessonId]: { ...current?.[lessonId], [bookmark.mode]: bookmark } };
      }
    }
  }
  return result;
}

export function lessonBookmarkSnapshot(course: ProductCourse, record: ProductStudyRecord | undefined, language?: string, bookmarkedOnly = false): LessonBookmarkSnapshot {
  const slots = studyBookmarkSlots(course, record);
  const snapshot: LessonBookmarkSnapshot = { bookmarks: {}, versions: {} };
  for (const lesson of lessonSlots(course)) {
    if (!lesson) continue;
    const stored = slots[bookmarkLanguage(lesson, course.defaultContentLanguage, language)]?.[lesson.id];
    if (!stored && bookmarkedOnly) continue;
    if (stored) snapshot.bookmarks[lesson.id] = { ...stored };
    snapshot.versions[lesson.id] = {};
    for (const mode of ["video", "text"] as const) {
      try {
        const context = lessonBookmarkContext(course, lesson.id, mode, language);
        snapshot.versions[lesson.id][mode] = context.contentVersion;
        const bookmark = stored?.[mode];
        if (mode === "video" && bookmark && bookmark.contentVersion !== context.contentVersion) {
          const point = earlierVideoBookmarkPoint(context, bookmark);
          if (point) snapshot.bookmarks[lesson.id].video = {
            ...bookmark,
            contentId: point.id,
            contentVersion: context.contentVersion,
            lpNumber: videoBookmarkLp(context, point, bookmark.positionMs ?? 0),
          };
        }
      } catch (error) {
        if (!(error instanceof LessonBookmarkError)) throw error;
      }
    }
  }
  return snapshot;
}

/** The old aggregate cursor has no language provenance. For translated media,
 * resume from an edition's accepted events or a current-version checkpoint.
 */
export function localizedStudyPosition(course: ProductCourse, record: ProductStudyRecord | undefined,
  events: ProductStudyEvent[], mode: LessonBookmarkInput["mode"], language?: string): KnowledgePosition | undefined {
  const cursor = record?.knowledgePositions?.[mode];
  const lessons = new Map(lessonSlots(course).filter(lesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  const multipleEditions = (lesson?: ProductLesson) => Object.keys(lesson?.mediaByLanguage || {}).length > 1;
  if (!language || ![...lessons.values()].some(multipleEditions)) return cursor;
  const points = courseKnowledgePoints(course, mode, language);
  let latest: KnowledgePosition | undefined;
  let latestAt = "";
  function consider(position: KnowledgePosition, updatedAt: string) {
    if (updatedAt >= latestAt && points.some(point => point.lessonId === position.lessonId && point.contentId === position.contentId)) {
      latestAt = updatedAt;
      latest = position;
    }
  }
  for (const event of events) {
    if (event.learningMode !== mode) continue;
    const lesson = lessons.get(event.lessonId);
    if (bookmarkLanguage(lesson, course.defaultContentLanguage, event.contentLanguage)
      !== bookmarkLanguage(lesson, course.defaultContentLanguage, language)) continue;
    consider({ lessonId: event.lessonId, contentId: event.contentId ?? null }, event.createdAt);
  }
  const snapshot = lessonBookmarkSnapshot(course, record, language, true);
  for (const [lessonId, modes] of Object.entries(snapshot.bookmarks)) {
    const bookmark = modes[mode];
    if (bookmark && bookmark.contentVersion === snapshot.versions[lessonId]?.[mode]) {
      consider({ lessonId, contentId: bookmark.contentId }, bookmark.updatedAt);
    }
  }
  return latest ?? (cursor && !multipleEditions(lessons.get(cursor.lessonId)) ? cursor : undefined);
}

export function resolveBookmarkLp(course: ProductCourse, input: LessonBookmarkInput) {
  const context = lessonBookmarkContext(course, input.lessonId, input.mode, input.language);
  if (context.contentVersion !== input.contentVersion) throw new LessonBookmarkError("content_changed", 409);
  const point = context.points.find(point => point.id === input.contentId);
  if (context.points.length ? !point : input.contentId !== null) throw new LessonBookmarkError("invalid_content", 400);
  if (input.mode === "text") {
    const count = point?.type === "pdf" ? 1 : Math.max(1, point ? point.html?.match(/<(?:p|h[1-6]|li|blockquote)\b/gi)?.length || 0 : context.lesson.body.split(/\n\s*\n/).filter(Boolean).length);
    const prefix = `${input.contentId || "body"}:paragraph:`;
    const suffix = input.paragraphId?.startsWith(prefix) ? input.paragraphId.slice(prefix.length) : "";
    const index = /^(0|[1-9][0-9]*)$/.test(suffix) ? Number(suffix) : NaN;
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new LessonBookmarkError("invalid_paragraph", 400);
    return `${context.number}.${Math.max(0, context.points.findIndex(item => item.id === input.contentId)) + 1}`;
  }
  return videoBookmarkLp(context, point!, input.positionMs!);
}

function videoBookmarkLp(context: ReturnType<typeof lessonBookmarkContext>, point: LessonContent, positionMs: number) {
  const current = videoLessonPoint(context.points, point, positionMs / 1000);
  return `${context.number}.${context.points.indexOf(current) + 1}`;
}

function legacyAssetIsUnambiguous(point: LessonContent, language: string) {
  if (!point.url) return false;
  const key = sourceKey(point.url);
  if (!key.includes("?")) return true;
  return key.startsWith("/api/admin-course-media/") && key.endsWith(`?language=${language}`) && !key.includes("&");
}

function earlierVideoBookmarkPoint(context: ReturnType<typeof lessonBookmarkContext>, bookmark: Pick<LessonBookmark, "contentId" | "contentVersion">) {
  const selected = context.points.find(point => point.id === bookmark.contentId);
  if (selected && context.points.every(point => legacyAssetIsUnambiguous(point, context.editionLanguage))
    && bookmark.contentVersion === bookmarkVersion("video", "", context.points, true)) {
    const segment = selected.videoSegment;
    // Admin's generated root ID already bound the segment identity in the old hash.
    const rootId = segment && "video-" + hashBookmarkValue([context.lesson.id, context.editionLanguage, segment.id]);
    if (!segment || segment.id === `legacy:${context.lesson.id}:${context.editionLanguage}`
      || context.points.some(point => point.id === rootId && point.startSeconds === undefined && sameVideoSource(point, selected))) return selected;
  }
  return legacyVideoBookmarkPoint(context, bookmark);
}

function legacyVideoBookmarkPoint(context: ReturnType<typeof lessonBookmarkContext>, bookmark: Pick<LessonBookmark, "contentId" | "contentVersion">) {
  const legacy = context.points.filter(point => point.videoSegment?.id === `legacy:${context.lesson.id}:${context.editionLanguage}` && point.url);
  if (!bookmark.contentId) return undefined;
  const matchesOldVersion = (points: LessonContent[]) => {
    // This historical projection had no segments, but the asset and point
    // sequence still have to match the complete original digest.
    const oldPoints = points.map(point => ({ ...point, videoSegment: undefined }));
    return bookmark.contentVersion === bookmarkVersion("video", "", oldPoints)
      || oldPoints.every(point => legacyAssetIsUnambiguous(point, context.editionLanguage))
        && bookmark.contentVersion === bookmarkVersion("video", "", oldPoints, true);
  };
  if (bookmark.contentId.endsWith("-video")) {
    const roots = legacy.filter(point => point.startSeconds === undefined
      && matchesOldVersion([{ ...point, id: bookmark.contentId! }]));
    return roots.length === 1 ? roots[0] : undefined;
  }
  const point = legacy.find(point => point.id === bookmark.contentId);
  if (!point) return undefined;
  const previousPoints = legacy.filter(candidate => candidate.startSeconds !== undefined && sameVideoSource(candidate, point));
  return matchesOldVersion(previousPoints) ? point : undefined;
}

export function isLegacyVideoBookmark(context: ReturnType<typeof lessonBookmarkContext>, bookmark: Pick<LessonBookmark, "contentId" | "contentVersion">): boolean {
  return legacyVideoBookmarkPoint(context, bookmark) !== undefined;
}
