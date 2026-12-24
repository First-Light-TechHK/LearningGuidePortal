import type { OverviewDisplay, OverviewDisplayCourse } from "@/contracts/overview-display";
import type { Locale } from "@/lib/i18n/config";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { courseKnowledgePoints } from "@/lib/knowledgeProgress";
import { effectiveLessonNumber } from "@/lib/courseSyllabus";
import { getLearningDashboard, getPortalContent, publicFirstLesson } from "./productStore";
import { lessonBookmarkSnapshot } from "./lessonBookmarkPolicy";
import { latestLessonBookmark, lessonModeBookmark } from "@/lib/lessonBookmarkDisplay";
import { availableLessonMode, localizedLessonModes } from "@/lib/previewLessonPresentation";
import { signCourseCover } from "@/services/courseCoverSigning";
import { localizedTitle } from "@/lib/courseTitles";

export async function getOverviewDisplay(userId: string, name: string, locale: Locale): Promise<OverviewDisplay> {
  const [{ overview, courses, cardRecords }, portal] = await Promise.all([getLearningDashboard(userId, locale, { prepareCardDetails: true }), getPortalContent()]);
  const catalogue = new Map(courses.map(course => [course.id, course]));
  const cards = await Promise.all([...overview.courses].sort((a,b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")).map(async (record): Promise<OverviewDisplayCourse | null> => {
    const course = catalogue.get(record.courseId);
    if (!course) return null;
    const lessons = course.sections.flatMap(section => section.lessons);
    const lessonCount = course.origin === "admin" && !course.adminDetailSyncedAt ? course.catalogueLessonCount ?? null : lessons.length;
    const bookmarks = record.entitlement ? lessonBookmarkSnapshot(course, cardRecords.get(course.id), locale) : null;
    const latest = bookmarks ? lessons.map(lesson => ({ lessonId: lesson.id, bookmark: latestLessonBookmark(bookmarks.bookmarks, lesson.id, bookmarks.versions[lesson.id]) }))
      .filter(item => item.bookmark).sort((a, b) => b.bookmark!.updatedAt.localeCompare(a.bookmark!.updatedAt))[0] : undefined;
    const completedIds = new Set(record.completedLessonIds);
    const firstUnfinished = lessons.find(lesson => !completedIds.has(lesson.id));
    const completed = lessons.length > 0 && !firstUnfinished;
    const hasCompletedLesson = lessons.some(lesson => completedIds.has(lesson.id));
    const learningState = completed ? "completed" : latest || hasCompletedLesson ? "in_progress" : "not_started";
    const modes = availableCourseLearningModes(course, locale);
    const target = record.entitlement ? (completed ? lessons[0] : lessons.find(lesson => lesson.id === latest?.lessonId) || firstUnfinished) : undefined;
    const preferredMode = record.entitlement && record.preferredMode;
    const mode = preferredMode && target ? availableLessonMode(localizedLessonModes(target, locale, course.defaultContentLanguage), preferredMode)
      : latest?.bookmark?.mode || (modes.includes(record.mode) ? record.mode : modes[0] || "text");
    const resume = completed ? undefined : preferredMode && bookmarks && target
      ? lessonModeBookmark(bookmarks.bookmarks, target.id, bookmarks.versions[target.id], mode) : latest?.bookmark;
    const points = courseKnowledgePoints(course, mode, locale);
    const position = points.find(point => point.lessonId === record.currentLessonId && point.contentId === record.currentContentId)
      || points.find(point => point.lessonId === record.currentLessonId) || points[0];
    const withholdPosition = course.origin === "admin" && !record.entitlement;
    const lessonId = record.entitlement ? target?.id || null
      : withholdPosition ? null : position?.lessonId || lessons.find(lesson => lesson.id === record.currentLessonId)?.id || lessons[0]?.id || null;
    const contentId = record.entitlement ? resume?.contentId || null : withholdPosition ? null : position?.contentId || null;
    const currentLessonIndex = lessonId ? lessons.findIndex(lesson => lesson.id === lessonId) : -1;
    const currentLesson = lessonId ? (currentLessonIndex >= 0 ? effectiveLessonNumber(lessons[currentLessonIndex], currentLessonIndex + 1) : 0) : null;
    // Compatibility only: display state comes from bookmarks and Lesson completion.
    const progress = !points.length ? null : record.progress;
    const category = portal.categories.find(item => item.id === course.categoryId || item.id === course.category || Object.values(item.labels).includes(course.category || ""));
    let action: OverviewDisplayCourse["action"] = "detail";
    let href = `/${locale}/portal/courses/${encodeURIComponent(course.origin === "admin" ? course.id : course.slug)}`;
    if (progress !== null && lessonId && record.entitlement) {
      action = completed ? "review" : learningState === "in_progress" ? "resume" : "start";
      if (action === "start") {
        const query = new URLSearchParams({ viewMode: mode, lessonId });
        href = `/${locale}/account/learn/${encodeURIComponent(course.id)}?${query}`;
      }
    } else if (progress !== null && record.cta === "continue_preview") {
      const preview = publicFirstLesson(course);
      const previewPoint = points.find(point => point.lessonId === preview?.id && point.contentId === contentId) || points.find(point => point.lessonId === preview?.id);
      const previewQuery = new URLSearchParams({ viewMode:mode });
      if (!withholdPosition && previewPoint?.contentId) previewQuery.set("contentId", previewPoint.contentId);
      action = "preview";
      href = `/${locale}/portal/courses/${encodeURIComponent(course.origin === "admin" ? course.id : course.slug)}/public-lesson?${previewQuery}`;
    } else if (progress !== null && record.cta === "view_plans") {
      action = "plans";
      href = `/${locale}/subscription?courseId=${encodeURIComponent(course.id)}`;
    }
    return { id:record.id, courseId:course.id, title:localizedTitle(course.title, course.titlesByLanguage, locale), category:category?.labels[locale] || course.category || "",
      cover:await signCourseCover(course.cover || course.thumbnailPath || "/portal/course-study.jpg"),
      lessonCount, currentLesson,
      lessonId, contentId, progress, mode, action, href, learningState,
      lessonTitle: lessons.find(lesson => lesson.id === lessonId) ? localizedTitle(lessons.find(lesson => lesson.id === lessonId)!.title, lessons.find(lesson => lesson.id === lessonId)!.titlesByLanguage, locale) : null,
      bookmark: resume ? { mode: resume.mode, lpNumber: resume.lpNumber } : null };
  }));
  return { name, courses:cards.filter((card): card is OverviewDisplayCourse => card !== null),
    syncCourses: overview.courses.filter(record => catalogue.has(record.courseId)).map(record => ({
      courseId: record.courseId, mode: record.mode, currentLessonId: record.currentLessonId,
      preferredMode: record.preferredMode,
      currentContentId: record.currentContentId, progress: record.progress, updatedAt: record.updatedAt,
      bookmarkRevision: record.bookmarkRevision, completedLessonIds: record.completedLessonIds,
    })) };
}
