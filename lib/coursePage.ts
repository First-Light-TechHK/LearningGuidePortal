import { totalCourseMinutes } from "@/lib/courseDuration";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";
import { localizedTitle } from "@/lib/courseTitles";
import { effectiveLessonNumber } from "@/lib/courseSyllabus";
import {
  courseProgressFromUniqueLearningPoints,
  type AccessState,
} from "@/lib/myLearningOverview";

/** D1 Course page primitives — identity, syllabus access, CTA bands. */
export type CoursePageState = "available" | "withdrawn" | "failed";
export type SyllabusAccess = "previewable" | "locked" | "entitled";
export type CoursePageCta =
  | "start_preview"
  | "continue_preview"
  | "view_plans"
  | "continue_learning"
  | null;

export type CourseIdentity = {
  title: string;
  track: string;
  lessonCount: number;
  previewAvailable: boolean;
  totalMinutes: number;
};

export type CourseSyllabusItem = {
  /** Server-verified unfinished Lesson with a current-version reading bookmark. */
  continuable?: boolean;
  completed?: boolean;
  lessonId: string;
  /** Effective Lesson Number (Admin lessonNumber when present, else index + 1). */
  number: number;
  title: string;
  access: SyllabusAccess;
  openable: boolean;
};

export type CoursePage = {
  /** Public edition identity for detecting changes unrelated to study progress. */
  publishedVersionId?: string;
  /** Nonpersisted aggregate of accepted per-mode bookmark revisions. */
  bookmarkRevision?: number;
  preferredMode?: CourseLearningMode | null;
  pageState: CoursePageState;
  identity: CourseIdentity | null;
  syllabus: CourseSyllabusItem[];
  cta: CoursePageCta;
  secondaryCta: CoursePageCta;
  accessState: AccessState;
  openedLearningPointCount: number;
  totalLearningPoints: number;
  progress: number | null;
  nextPreviewLessonId: string | null;
  /** Recommended resume/preview target; entitled syllabus rows each retain their own entry. */
  actionLessonId: string | null;
  /** Unique Continue target; null when all visible Lessons are complete or access is not live. */
  recommendedLessonId: string | null;
  /** Most recently viewed visible Lesson in the requested language track. */
  lastViewedLessonId: string | null;
  entitlementScope?: "course" | "category" | "everything";
};

type CourseLike = {
  adminPublishedVersionId?: string;
  title: string;
  titlesByLanguage?: Record<string, string>;
  category?: string | null;
  status: string;
  sections: Array<{ lessons: Array<{ id: string; title: string; titlesByLanguage?: Record<string, string>; isPublic: boolean; durationMinutes?: number; videoDurationSeconds?: number | null; lessonNumber?: number }> }>;
};

/** D1.1 Identity is title / track / lesson count / preview-available from the store. */
export function courseIdentityFrom(course: CourseLike, locale?: string): CourseIdentity {
  const lessons = course.sections.flatMap((section) => section.lessons);
  return {
    title: locale ? localizedTitle(course.title, course.titlesByLanguage, locale) : course.title,
    track: course.category || "European Humanities",
    lessonCount: lessons.length,
    previewAvailable: Boolean(lessons[0]?.isPublic),
    totalMinutes: totalCourseMinutes(lessons),
  };
}

/** D1.2 Syllabus access: entitled when live access, else previewable vs locked. */
export function syllabusAccessForLesson(input: {
  pageState: CoursePageState;
  hasLiveEntitlement: boolean;
  isPublic: boolean;
}): SyllabusAccess {
  if (input.pageState !== "available") return "locked";
  if (input.hasLiveEntitlement) return "entitled";
  return input.isPublic ? "previewable" : "locked";
}

/** D1.3 Same access bands as My Learning: none / previewing / subscribed / expired. */
export function resolveCoursePageCta(input: {
  pageState: CoursePageState;
  hasLiveEntitlement: boolean;
  accessEnded: boolean;
  previewLessonIds: string[];
  openedLessonIds: string[];
  completedPreviewIds: string[];
}): CoursePageCta {
  if (input.pageState !== "available") return null;
  if (input.hasLiveEntitlement) return "continue_learning";
  if (input.accessEnded) return "view_plans";
  const previewRemaining = input.previewLessonIds.some((id) => !input.completedPreviewIds.includes(id));
  if (input.previewLessonIds.length > 0 && previewRemaining) {
    const openedPreview = input.openedLessonIds.some((id) => input.previewLessonIds.includes(id));
    return openedPreview ? "continue_preview" : "start_preview";
  }
  if (input.previewLessonIds.length > 0 && input.openedLessonIds.some((id) => input.previewLessonIds.includes(id))) {
    return "view_plans";
  }
  return "view_plans";
}

/** D1.4 From public content a visitor can still View plans (UC-PORTAL-2). */
export function resolveCoursePageSecondaryCta(cta: CoursePageCta): CoursePageCta {
  return cta === "start_preview" || cta === "continue_preview" ? "view_plans" : null;
}

export function emptyFailedCoursePage(): CoursePage {
  return {
    pageState: "failed",
    identity: null,
    syllabus: [],
    cta: null,
    secondaryCta: null,
    accessState: "none",
    openedLearningPointCount: 0,
    totalLearningPoints: 0,
    progress: null,
    nextPreviewLessonId: null,
    actionLessonId: null,
    recommendedLessonId: null,
    lastViewedLessonId: null,
  };
}

export function buildCoursePage(input: {
  course: CourseLike | null;
  locale?: string;
  hasLiveEntitlement: boolean;
  accessEnded: boolean;
  accessState: AccessState;
  openedLessonIds: string[];
  completedLessonIds: string[];
}): CoursePage {
  if (!input.course) return emptyFailedCoursePage();
  const pageState: CoursePageState = input.course.status === "published" ? "available" : "withdrawn";
  const lessons = input.course.sections.flatMap((section) => section.lessons);
  const previewLessons = lessons[0]?.isPublic ? [lessons[0]] : [];
  const previewLessonIds = previewLessons.map((lesson) => lesson.id);
  const completedPreviewIds = previewLessonIds.filter((id) => input.completedLessonIds.includes(id));
  const computed = courseProgressFromUniqueLearningPoints(input.openedLessonIds.length, lessons.length);
  const cta = resolveCoursePageCta({
    pageState,
    hasLiveEntitlement: input.hasLiveEntitlement,
    accessEnded: input.accessEnded,
    previewLessonIds,
    openedLessonIds: input.openedLessonIds,
    completedPreviewIds,
  });
  return {
    pageState,
    ...(pageState === "available" && input.course.adminPublishedVersionId
      ? { publishedVersionId: input.course.adminPublishedVersionId } : {}),
    identity: courseIdentityFrom(input.course, input.locale),
    syllabus: lessons.map((lesson, index) => {
      const access = syllabusAccessForLesson({
        pageState,
        hasLiveEntitlement: input.hasLiveEntitlement,
        isPublic: lesson.id === previewLessons[0]?.id,
      });
      return { lessonId: lesson.id, number: effectiveLessonNumber(lesson, index + 1), title: input.locale ? localizedTitle(lesson.title, lesson.titlesByLanguage, input.locale) : lesson.title, access, openable: access === "previewable" || access === "entitled" };
    }),
    cta,
    secondaryCta: resolveCoursePageSecondaryCta(cta),
    accessState: input.accessState,
    openedLearningPointCount: input.openedLessonIds.length,
    totalLearningPoints: lessons.length,
    progress: computed.progress,
    nextPreviewLessonId: previewLessons.find((lesson) => !input.openedLessonIds.includes(lesson.id))?.id || null,
    actionLessonId: pageState === "available" ? lessons[0]?.id || null : null,
    recommendedLessonId: null,
    lastViewedLessonId: null,
  };
}
