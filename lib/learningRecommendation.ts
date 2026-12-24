import type { LessonBookmark, LessonBookmarks, LessonBookmarkSnapshot } from "@/contracts/lesson-bookmark";
import type { ProductStudyEvent } from "@/contracts/product";
import { latestValidBookmarkForLesson } from "@/lib/lessonBookmarkDisplay";
import { localeFrom, type Locale } from "@/lib/i18n/config";

export { latestValidBookmarkForLesson } from "@/lib/lessonBookmarkDisplay";

type LessonLike = { id?: unknown } | null | undefined;
type LastViewedCursor = { lessonId: string; contentId?: string | null; at: string };

type CursorMap = Partial<Record<Locale, LastViewedCursor>> & Record<string, LastViewedCursor | undefined>;

export type ResolveLastViewedInput = {
  lessons: readonly LessonLike[];
  language?: string;
  lastViewedByLanguage?: CursorMap;
  events?: readonly ProductStudyEvent[];
  bookmarks?: LessonBookmarks;
  versions?: LessonBookmarkSnapshot["versions"];
  lessonLanguage?: (lessonId: string) => string | undefined;
  eventLanguage?: (event: ProductStudyEvent) => string | undefined;
  /** Legacy single-version cursor, honoured only when no current-format record exists. */
  legacyLessonId?: string | null;
};

function visibleLessonIds(lessons: readonly LessonLike[]): string[] {
  const ids: string[] = [];
  for (const lesson of lessons) {
    const id = lesson && typeof lesson.id === "string" ? lesson.id : null;
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function timestampOf(value: string | undefined) {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : Number.NEGATIVE_INFINITY;
}

/** Resolve the Lesson a learner most recently viewed in the current language
 * track. An explicit visible cursor wins; otherwise use the latest accepted
 * event or valid checkpoint that belongs to that Lesson's effective track.
 * A visible legacy cursor is used only when no current-format record exists. */
export function resolveLastViewedLesson({
  lessons, language, lastViewedByLanguage, events = [], bookmarks, versions, lessonLanguage, eventLanguage, legacyLessonId,
}: ResolveLastViewedInput): string | null {
  const ids = visibleLessonIds(lessons);
  if (!ids.length) return null;
  const visible = new Set(ids);
  const site = language || "en-GB";
  const trackFor = (lessonId: string) => lessonLanguage?.(lessonId) || site;

  let cursorLesson: { lessonId: string; at: number } | null = null;
  for (const [bucket, cursor] of Object.entries(lastViewedByLanguage || {})) {
    if (!cursor || typeof cursor.lessonId !== "string" || !visible.has(cursor.lessonId)) continue;
    if (bucket !== trackFor(cursor.lessonId)) continue;
    const at = timestampOf(cursor.at);
    if (!cursorLesson || at >= cursorLesson.at) cursorLesson = { lessonId: cursor.lessonId, at };
  }
  if (cursorLesson) return cursorLesson.lessonId;

  let latestLesson: string | null = null;
  let latestAt = Number.NEGATIVE_INFINITY;
  let found = false;
  for (const event of events) {
    if (!visible.has(event.lessonId)) continue;
    const eventTrack = eventLanguage?.(event) ?? event.effectiveContentLanguage ?? event.contentLanguage ?? site;
    if (eventTrack !== trackFor(event.lessonId)) continue;
    const at = timestampOf(event.createdAt);
    if (!found || at >= latestAt) {
      latestLesson = event.lessonId;
      latestAt = at;
      found = true;
    }
  }
  if (bookmarks) {
    for (const lessonId of ids) {
      const bookmark = latestValidBookmarkForLesson(bookmarks, versions?.[lessonId], lessonId);
      if (!bookmark) continue;
      const at = timestampOf(bookmark.updatedAt);
      if (!found || at >= latestAt) {
        latestLesson = lessonId;
        latestAt = at;
        found = true;
      }
    }
  }
  return latestLesson ?? (legacyLessonId && visible.has(legacyLessonId) ? legacyLessonId : null);
}

export type LessonRecommendation = {
  lessonId: string;
  bookmark: LessonBookmark | null;
  mode: LessonBookmark["mode"] | null;
  lpNumber: string | null;
};

/** The single Continue algorithm shared by My Learning and Course detail:
 * L = visible Lessons; target = last viewed unfinished, otherwise the next
 * unfinished after a completed last viewed (wrapping to the start), otherwise
 * the first unfinished Lesson. All completed has no recommendation. */
export function recommendContinueLesson({
  lessons, completedLessonIds = [], lastViewedLessonId, bookmarks, versions,
}: {
  lessons: readonly LessonLike[];
  completedLessonIds?: readonly string[];
  lastViewedLessonId?: string | null;
  bookmarks?: LessonBookmarks;
  versions?: LessonBookmarkSnapshot["versions"];
}): LessonRecommendation | null {
  const ids = visibleLessonIds(lessons);
  if (!ids.length) return null;
  const completed = new Set(completedLessonIds);
  let target: string | null = null;
  const lastIndex = lastViewedLessonId ? ids.indexOf(lastViewedLessonId) : -1;
  if (lastIndex >= 0) {
    if (!completed.has(ids[lastIndex])) target = ids[lastIndex];
    else {
      target = ids.slice(lastIndex + 1).find(id => !completed.has(id))
        ?? ids.find(id => !completed.has(id)) ?? null;
    }
  } else {
    target = ids.find(id => !completed.has(id)) ?? null;
  }
  if (!target) return null;
  const bookmark = latestValidBookmarkForLesson(bookmarks, versions?.[target], target) ?? null;
  return {
    lessonId: target,
    bookmark,
    mode: bookmark?.mode ?? null,
    lpNumber: bookmark?.lpNumber ?? null,
  };
}
