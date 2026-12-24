import type { LessonBookmark, LessonBookmarks } from "@/contracts/lesson-bookmark";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";

export function latestLessonBookmark(bookmarks: LessonBookmarks, lessonId: string, versions?: Partial<Record<"video" | "text", string>>): LessonBookmark | undefined {
  return Object.values(bookmarks[lessonId] || {}).filter(bookmark => !versions || versions[bookmark.mode] === bookmark.contentVersion).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** The newest checkpoint whose content version still matches this Lesson. */
export function latestValidBookmarkForLesson(bookmarks: LessonBookmarks | undefined, versions: Partial<Record<"video" | "text", string>> | undefined, lessonId: string): LessonBookmark | undefined {
  return bookmarks ? latestLessonBookmark(bookmarks, lessonId, versions) : undefined;
}

export function bookmarkLessonRevision(bookmarks: LessonBookmarks, lessonId: string) {
  return Object.values(bookmarks[lessonId] || {}).reduce((sum, bookmark) => sum + bookmark.revision, 0);
}

export function lessonModeBookmark(bookmarks: LessonBookmarks, lessonId: string, versions: Partial<Record<CourseLearningMode, string>> | undefined, mode: CourseLearningMode) {
  const bookmark = bookmarks[lessonId]?.[mode];
  return bookmark && versions?.[mode] === bookmark.contentVersion ? bookmark : undefined;
}
