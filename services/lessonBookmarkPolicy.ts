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
import { eventEffectiveLanguage, lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { textAnchorBlockCount, textAnchorBlocksFromHtml, textLearningPointLp } from "@/lib/textReadingAnchor";
import { localeFrom } from "@/lib/i18n/config";
import { sanitiseLessonContentHtml } from "./lessonContent";

export function lessonBookmarkContext(course: ProductCourse, lessonId: string, mode: "video" | "text", language?: string) {
  const lessons = lessonSlots(course);
  const index = lessons.findIndex(item => item?.id === lessonId);
  const sourceLesson = index >= 0 ? lessons[index] : undefined;
  if (!sourceLesson) throw new LessonBookmarkError("not_found", 404);
  const effective = lessonEffectiveLanguage(course, sourceLesson, language || course.defaultContentLanguage || "en-GB");
  const context = authoredContext(course, sourceLesson, index, mode, effective);
  if (!context) throw new LessonBookmarkError("mode_unavailable", 400);
  return mode === "text" ? { ...context, points: textAnchors(course, context.points) } : context;
}

// Hash the authored projection. Only anchor validation and a verified article
// migration need the sanitised reading blocks, never a version comparison.
function authoredContext(course: ProductCourse, sourceLesson: ProductLesson, index: number, mode: LessonBookmarkInput["mode"], effectiveLanguage: "en-GB" | "zh-CN") {
  const lesson = lessonForLanguage(sourceLesson, effectiveLanguage, course.defaultContentLanguage);
  const points = (lesson.contents || []).filter(point => point.active !== false && (mode === "video" ? point.type === "video" : point.type !== "video"));
  if (!points.length && (mode === "video" || !lesson.body?.trim())) return;
  return {
    lesson, points, effectiveLanguage, editionLanguage: effectiveLanguage, number: effectiveLessonNumber(sourceLesson, index + 1),
    contentVersion: bookmarkVersion(mode, lesson.body, points),
  };
}

function textAnchors(course: ProductCourse, points: LessonContent[]) {
  return points.map(point => point.type === "text" ? { ...point, html: sanitiseLessonContentHtml(point.html, point, course.id, course) } : point);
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
  if (!record?.lessonBookmarks) return result;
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

/** The single checkpoint view shared by snapshots and optimistic-lock writes.
 * An older edition slot remains readable when the effective slot has no primary
 * value for a mode, and its revisions still participate in the Lesson total so
 * client expected values match saveLessonBookmark. */
export function lessonEffectiveBookmarks(course: ProductCourse, slots: LessonBookmarksByLanguage, lesson: ProductLesson, language?: string) {
  const site = language || course.defaultContentLanguage;
  const effective = lessonEffectiveLanguage(course, lesson, site || "en-GB");
  const edition = bookmarkLanguage(lesson, course.defaultContentLanguage, language);
  const primary = slots[effective]?.[lesson.id];
  const legacy = effective !== edition ? slots[edition]?.[lesson.id] : undefined;
  return { effective, edition, bookmarks: primary || legacy ? { ...legacy, ...primary } : undefined };
}

/**
 * Before H1 projection one reading checkpoint addressed the whole article.
 * Restore only when the previous version is reproduced byte for byte and
 * splitting the sanitised article preserves its reading block boundaries.
 * Never persist the translated view or advance a learner's revision here.
 */
function splitArticleBookmark(course: ProductCourse, context: ReturnType<typeof lessonBookmarkContext>, bookmark: LessonBookmark) {
  const id = bookmark.contentId;
  if (typeof id !== "string" || !id.endsWith("-text") || !context.points.length
    || (bookmark.anchorVersion !== undefined && bookmark.anchorVersion !== 2)
    || context.points.some(point => point.type !== "text" || !point.id.startsWith(`${id}-`))) return;
  const index = paragraphIndex(bookmark);
  if (!Number.isSafeInteger(index)) return;
  const authored = context.points;
  const html = authored.map(point => point.html).join("");
  if (bookmarkVersion("text", context.lesson.body, [{ ...authored[0], id, html }]) !== bookmark.contentVersion) return;
  const points = textAnchors(course, authored);
  const nodes = authored.flatMap(point => point.nodes);
  if (sanitiseLessonContentHtml(html, { nodes }, course.id, course) !== points.map(point => point.html).join("")) return;

  let offset = 0;
  for (const [position, point] of points.entries()) {
    const blocks = textAnchorBlocksFromHtml(point.html);
    if (blocks.filter(block => block.tag === "h1").length !== 1) return;
    // Old readers counted leaf paragraphs only. Decline ambiguous rich
    // layouts where images, tables or nested blocks change that ordinal.
    if (!bookmark.anchorVersion && (blocks.some(block => !/^(p|h[1-6])$/.test(block.tag))
      || blocks.length !== point.html?.match(/<(?:p|h[1-6]|li|blockquote)\b/gi)?.length)) return;
    if (index < offset + blocks.length) {
      return {
        ...bookmark, contentId: point.id, contentVersion: context.contentVersion,
        paragraphId: `${point.id}:paragraph:${index - offset}`, lpNumber: `${context.number}.${position + 1}`,
      };
    }
    offset += blocks.length;
  }
}

function paragraphIndex({ contentId, paragraphId }: Pick<LessonBookmark, "contentId" | "paragraphId">) {
  const prefix = `${contentId || "body"}:paragraph:`;
  const suffix = typeof paragraphId === "string" && paragraphId.startsWith(prefix) ? paragraphId.slice(prefix.length) : "";
  return /^(0|[1-9][0-9]*)$/.test(suffix) ? Number(suffix) : NaN;
}

export function lessonBookmarkSnapshot(course: ProductCourse, record: ProductStudyRecord | undefined, language?: string, bookmarkedOnly = false): LessonBookmarkSnapshot {
  return projectBookmarks(course, studyBookmarkSlots(course, record), language, bookmarkedOnly ? "savedLessons" : "all");
}

// Cards and detail consume only saved positions. The revision also counts
// checkpoints from other languages and lessons no longer in the syllabus.
export function courseBookmarkView(course: ProductCourse, record: ProductStudyRecord | undefined, language: string) {
  const slots = studyBookmarkSlots(course, record);
  let bookmarkRevision = 0;
  for (const lessons of Object.values(slots)) {
    for (const modes of Object.values(lessons)) bookmarkRevision += (modes.video?.revision ?? 0) + (modes.text?.revision ?? 0);
  }
  return { snapshot: projectBookmarks(course, slots, language, "savedModes"), bookmarkRevision };
}

function projectBookmarks(course: ProductCourse, slots: LessonBookmarksByLanguage, language: string | undefined,
  scope: "all" | "savedLessons" | "savedModes"): LessonBookmarkSnapshot {
  const snapshot: LessonBookmarkSnapshot = { bookmarks: {}, versions: {} };
  if (scope !== "all" && !Object.keys(slots).length) return snapshot;
  for (const [index, lesson] of lessonSlots(course).entries()) {
    if (!lesson) continue;
    const { bookmarks: stored, effective } = lessonEffectiveBookmarks(course, slots, lesson, language);
    if (!stored && scope !== "all") continue;
    if (stored) snapshot.bookmarks[lesson.id] = stored;
    snapshot.versions[lesson.id] = {};
    for (const mode of ["video", "text"] as const) {
      const bookmark = stored?.[mode];
      if (scope === "savedModes" && !bookmark) continue;
      const context = authoredContext(course, lesson, index, mode, effective);
      if (!context) continue;
      snapshot.versions[lesson.id][mode] = context.contentVersion;
      if (mode === "text" && bookmark) {
        if (bookmark.contentVersion !== context.contentVersion) {
          // The article digest omits language. A fallback slot still counts
          // for optimistic locking, but cannot establish this edition's position.
          // Old single-slot rows may also be reindexed after a translation disappears.
          const primary = slots[context.effectiveLanguage]?.[lesson.id]?.text;
          if (!primary || (primary.language !== undefined && primary.language !== context.effectiveLanguage)) continue;
          const restored = splitArticleBookmark(course, context, primary);
          if (restored) snapshot.bookmarks[lesson.id].text = restored;
        } else if (typeof bookmark.lpNumber === "string") {
          // Renumbering changes the lesson label only, never the LP ordinal.
          const lpNumber = bookmark.lpNumber.replace(/^\d+\./, `${context.number}.`);
          if (lpNumber && lpNumber !== bookmark.lpNumber) snapshot.bookmarks[lesson.id].text = { ...bookmark, lpNumber };
        }
      } else if (mode === "video" && bookmark && bookmark.contentVersion !== context.contentVersion) {
        const point = earlierVideoBookmarkPoint(context, bookmark);
        if (point) snapshot.bookmarks[lesson.id].video = {
          ...bookmark,
          contentId: point.id,
          contentVersion: context.contentVersion,
          lpNumber: videoBookmarkLp(context, point, bookmark.positionMs ?? 0),
        };
      } else if (mode === "video" && bookmark) {
        // Legacy checkpoints may carry a root-inclusive LP even when the
        // content version already matches. Display uses the current LP rules.
        const point = context.points.find(candidate => candidate.id === bookmark.contentId);
        if (point) {
          const lpNumber = videoBookmarkLp(context, point, bookmark.positionMs ?? 0);
          if (lpNumber !== bookmark.lpNumber) snapshot.bookmarks[lesson.id].video = { ...bookmark, lpNumber };
        }
      }
    }
  }
  return snapshot;
}

/** Explicit language cursors win. The old aggregate cursor has no language
 * provenance; for translated media, resume from accepted events or a
 * current-version checkpoint in the requested language. */
export function localizedStudyPosition(course: ProductCourse, record: ProductStudyRecord | undefined,
  events: ProductStudyEvent[], mode: LessonBookmarkInput["mode"], language?: string,
  prepared?: { lessons: ReadonlyMap<string, ProductLesson>; points: KnowledgePosition[]; snapshot?: LessonBookmarkSnapshot }): KnowledgePosition | undefined {
  const cursor = record?.knowledgePositions?.[mode];
  const lessons = prepared?.lessons ?? new Map(lessonSlots(course).filter(lesson => lesson !== null).map(lesson => [lesson.id, lesson]));
  const points = prepared?.points ?? courseKnowledgePoints(course, mode, language);
  const explicit = language && record?.knowledgePositionsByLanguage?.[localeFrom(language)]?.[mode];
  if (explicit && points.some(point => point.lessonId === explicit.lessonId && point.contentId === explicit.contentId)) return explicit;
  const multipleEditions = (lesson?: ProductLesson) => Object.keys(lesson?.mediaByLanguage || {}).length > 1;
  if (!language || ![...lessons.values()].some(multipleEditions)) return cursor;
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
    if (!lesson) continue;
    if (eventEffectiveLanguage(course, lesson, event) !== lessonEffectiveLanguage(course, lesson, language)) continue;
    consider({ lessonId: event.lessonId, contentId: event.contentId ?? null }, event.createdAt);
  }
  const snapshot = prepared?.snapshot ?? projectBookmarks(course, studyBookmarkSlots(course, record), language, "savedModes");
  for (const [lessonId, modes] of Object.entries(snapshot.bookmarks)) {
    const bookmark = modes[mode];
    if (bookmark && bookmark.contentVersion === snapshot.versions[lessonId]?.[mode]) {
      consider({ lessonId, contentId: bookmark.contentId }, bookmark.updatedAt);
    }
  }
  return latest ?? (cursor && !multipleEditions(lessons.get(cursor.lessonId)) ? cursor : undefined);
}

export function resolveBookmarkLp(course: ProductCourse, input: LessonBookmarkInput) {
  if (input.anchorVersion !== undefined && input.anchorVersion !== 2) throw new LessonBookmarkError("invalid_request", 400);
  if (input.mode === "video" && input.anchorVersion !== undefined) throw new LessonBookmarkError("invalid_request", 400);
  const context = lessonBookmarkContext(course, input.lessonId, input.mode, input.language);
  if (context.contentVersion !== input.contentVersion) throw new LessonBookmarkError("content_changed", 409);
  const point = context.points.find(point => point.id === input.contentId);
  if (context.points.length ? !point : input.contentId !== null) throw new LessonBookmarkError("invalid_content", 400);
  if (input.mode === "text") {
    const index = paragraphIndex(input);
    if (input.anchorVersion === 2) {
      const bodyCount = Math.max(1, context.lesson.body.split(/\n\s*\n/).filter(Boolean).length);
      const count = !point ? bodyCount : point.type === "pdf" ? 1 : Math.max(1, textAnchorBlockCount(point.html));
      if (!Number.isInteger(index) || index < 0 || index >= count) throw new LessonBookmarkError("invalid_paragraph", 400);
      if (!point) return `${context.number}.1`;
      return textLearningPointLp({ lessonNumber: context.number, contents: context.points, contentId: point.id, blockIndex: index });
    }
    const count = point?.type === "pdf" ? 1 : Math.max(1, point ? point.html?.match(/<(?:p|h[1-6]|li|blockquote)\b/gi)?.length || 0 : context.lesson.body.split(/\n\s*\n/).filter(Boolean).length);
    if (!Number.isInteger(index) || index < 0 || index >= count) throw new LessonBookmarkError("invalid_paragraph", 400);
    return `${context.number}.${Math.max(0, context.points.findIndex(item => item.id === input.contentId)) + 1}`;
  }
  return videoBookmarkLp(context, point!, input.positionMs!);
}

function videoBookmarkLp(context: ReturnType<typeof lessonBookmarkContext>, point: LessonContent, positionMs: number) {
  const authored = context.points.filter(candidate => candidate.type === "video" && candidate.active !== false && candidate.startSeconds !== undefined);
  if (!authored.length) return `${context.number}.1`;
  const current = videoLessonPoint(context.points, point, positionMs / 1000);
  let target = authored.find(candidate => candidate.id === current.id);
  if (!target) target = authored.find(candidate => sameVideoSource(candidate, point));
  if (!target && point.videoSegment) {
    const order = point.videoSegment.index;
    target = authored.find(candidate => (candidate.videoSegment?.index ?? 0) === order)
      ?? authored.find(candidate => (candidate.videoSegment?.index ?? 0) > order)
      ?? [...authored].reverse().find(candidate => (candidate.videoSegment?.index ?? 0) < order);
  }
  target ??= authored[0];
  return `${context.number}.${authored.indexOf(target) + 1}`;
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
