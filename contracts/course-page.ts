import type { CoursePage } from "@/lib/coursePage";

export type CoursePageResponse = { ok: true; page: CoursePage };
export type CourseEntrySnapshot = Pick<CoursePage, "publishedVersionId" | "pageState" | "cta" | "actionLessonId" | "progress" | "openedLearningPointCount" | "bookmarkRevision" | "preferredMode"> & { lastViewedLessonId?: string | null; continuableLessonIds?: string[]; completedLessonIds?: string[] };
