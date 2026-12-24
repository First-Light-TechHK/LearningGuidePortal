import type { LessonBookmark, LessonBookmarkSnapshot, LessonEntry } from "@/contracts/lesson-bookmark";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { latestLessonBookmark, lessonModeBookmark } from "@/lib/lessonBookmarkDisplay";
import { availableLessonMode } from "@/lib/previewLessonPresentation";

function entryFor(mode: CourseLearningMode | null, resume: LessonBookmark | undefined): LessonEntry {
  return {
    preferredMode: mode || resume?.mode || null,
    initialContentId: resume?.contentId || null,
    bookmarkRestore: resume?.mode === "text" ? "position" : resume ? "lp" : "start",
  };
}

/** Entry priority: valid checkpoint mode (multiple modes use the newest
 * updatedAt) > language preference (when available) > unique available mode
 * or ask. In-Lesson mode switches honour the requested mode and use only that
 * mode's checkpoint. Completion does not erase a valid checkpoint. */
export function resolveLessonEntry({ lessonId, snapshot, courseMode, preferredCourseMode, preferredLanguageMode, availableModes, languageContinuation = false, requestedMode = null, switchingMode = false }: {
  lessonId: string; snapshot: LessonBookmarkSnapshot; completed: boolean;
  courseMode: CourseLearningMode | null; languageContinuation?: boolean; requestedMode?: CourseLearningMode | null; switchingMode?: boolean;
  preferredCourseMode?: CourseLearningMode | null; preferredLanguageMode?: CourseLearningMode | null; availableModes?: CourseLearningMode[];
}): LessonEntry {
  const versions = snapshot.versions[lessonId];
  const plannedMode = (switchingMode || languageContinuation) ? requestedMode : null;
  if (plannedMode) {
    const entryMode = availableModes?.length ? availableLessonMode(availableModes, plannedMode) : plannedMode;
    return entryFor(entryMode, lessonModeBookmark(snapshot.bookmarks, lessonId, versions, entryMode));
  }
  const latest = latestLessonBookmark(snapshot.bookmarks, lessonId, versions);
  if (latest) return entryFor(latest.mode, latest);
  const preference = preferredLanguageMode ?? preferredCourseMode ?? null;
  let entryMode: CourseLearningMode | null;
  if (preference) {
    entryMode = availableModes?.length ? availableLessonMode(availableModes, preference) : preference;
  } else if (availableModes?.length === 1) {
    entryMode = availableModes[0];
  } else if (availableModes?.length) {
    const fallback = courseMode ?? requestedMode;
    entryMode = fallback ? availableLessonMode(availableModes, fallback) : null;
  } else {
    entryMode = courseMode ?? requestedMode ?? null;
  }
  return entryFor(entryMode, undefined);
}
