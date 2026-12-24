import type { OverviewDisplay, OverviewDisplayCourse } from "@/contracts/overview-display";
import type { ProductStudyEvent } from "@/contracts/product";
import { localeFrom, type Locale } from "@/lib/i18n/config";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { courseKnowledgePoints } from "@/lib/knowledgeProgress";
import { effectiveLessonNumber, lessonSlots } from "@/lib/courseSyllabus";
import { courseTrackLanguage, eventEffectiveLanguage, lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { latestValidBookmarkForLesson, recommendContinueLesson, resolveLastViewedLesson } from "@/lib/learningRecommendation";
import { getLearningDashboard, getPortalContent, publicFirstLesson, type ProductLesson } from "./productStore";
import { lessonBookmarkSnapshot } from "./lessonBookmarkPolicy";
import { availableLessonMode, localizedLessonModes } from "@/lib/previewLessonPresentation";
import { signCourseCover } from "@/services/courseCoverSigning";
import { localizedTitle } from "@/lib/courseTitles";

export async function getOverviewDisplay(userId: string, name: string, locale: Locale): Promise<OverviewDisplay> {
  const [{ overview, courses, cardRecords, cardEvents }, portal] = await Promise.all([getLearningDashboard(userId, locale, { prepareCardDetails: true }), getPortalContent()]);
  const catalogue = new Map(courses.map(course => [course.id, course]));
  const cards = await Promise.all([...overview.courses].sort((a,b) => (b.updatedAt || "").localeCompare(a.updatedAt || "")).map(async (record): Promise<OverviewDisplayCourse | null> => {
    const course = catalogue.get(record.courseId);
    if (!course) return null;
    const lessons = lessonSlots(course).filter((lesson): lesson is ProductLesson => lesson !== null);
    const lessonMap = new Map(lessons.map(lesson => [lesson.id, lesson]));
    const lessonCount = course.origin === "admin" && !course.adminDetailSyncedAt ? course.catalogueLessonCount ?? null : lessons.length;
    const entitlement = Boolean(record.entitlement);
    const expired = !entitlement && record.accessEnded;
    const rawRecord = cardRecords.get(course.id);
    const bookmarks = entitlement ? lessonBookmarkSnapshot(course, rawRecord, locale) : null;
    const latest = bookmarks ? lessons.map(lesson => ({ lessonId: lesson.id, bookmark: latestValidBookmarkForLesson(bookmarks.bookmarks, bookmarks.versions[lesson.id], lesson.id) }))
      .filter(item => item.bookmark).sort((a, b) => b.bookmark!.updatedAt.localeCompare(a.bookmark!.updatedAt))[0] : undefined;
    const completedIds = new Set(record.completedLessonIds);
    const completed = lessons.length > 0 && lessons.every(lesson => completedIds.has(lesson.id));
    const hasCompletedLesson = lessons.some(lesson => completedIds.has(lesson.id));
    const learningState = completed ? "completed" : latest || hasCompletedLesson ? "in_progress" : "not_started";
    const modes = availableCourseLearningModes(course, locale);
    let lastViewedLessonId: string | null = null;
    let recommendation: ReturnType<typeof recommendContinueLesson> = null;
    if (entitlement && !expired) {
      const learningLanguage = courseTrackLanguage(course, locale);
      const defaultLanguage = localeFrom(course.defaultContentLanguage);
      const eventLanguage = (event: ProductStudyEvent) => {
        const lesson = lessonMap.get(event.lessonId);
        return lesson ? eventEffectiveLanguage(course, lesson, event) : undefined;
      };
      lastViewedLessonId = resolveLastViewedLesson({
        lessons, language: locale, lastViewedByLanguage: rawRecord?.lastViewedByLanguage,
        events: cardEvents.get(course.id) ?? [], bookmarks: bookmarks?.bookmarks, versions: bookmarks?.versions,
        lessonLanguage: id => {
          const lesson = lessonMap.get(id);
          return lesson ? lessonEffectiveLanguage(course, lesson, locale) : undefined;
        },
        eventLanguage,
        legacyLessonId: learningLanguage === defaultLanguage ? rawRecord?.currentLessonId ?? null : null,
      });
      if (!completed) recommendation = recommendContinueLesson({
        lessons, completedLessonIds: [...completedIds], lastViewedLessonId,
        bookmarks: bookmarks?.bookmarks, versions: bookmarks?.versions,
      });
    }
    const targetLesson = recommendation ? lessonMap.get(recommendation.lessonId) : undefined;
    const preferredMode = entitlement && record.preferredMode;
    const preferredTargetMode = preferredMode && targetLesson
      ? availableLessonMode(localizedLessonModes(targetLesson, lessonEffectiveLanguage(course, targetLesson, locale), course.defaultContentLanguage), preferredMode)
      : null;
    const mode = recommendation?.mode ?? preferredTargetMode ?? (modes.includes(record.mode) ? record.mode : modes[0] || "text");
    const points = courseKnowledgePoints(course, mode, locale);
    const position = points.find(point => point.lessonId === record.currentLessonId && point.contentId === record.currentContentId)
      || points.find(point => point.lessonId === record.currentLessonId) || points[0];
    const withholdPosition = course.origin === "admin" && !entitlement;
    const legacyLessonId = withholdPosition ? null : position?.lessonId || lessons.find(lesson => lesson.id === record.currentLessonId)?.id || lessons[0]?.id || null;
    const legacyContentId = withholdPosition ? null : position?.contentId || null;
    const lessonId = expired ? null : entitlement ? targetLesson?.id ?? null : legacyLessonId;
    const contentId = expired ? null : entitlement ? recommendation?.bookmark?.contentId ?? null : legacyContentId;
    const currentLessonLesson = lessonId ? lessonMap.get(lessonId) : undefined;
    const currentLesson = currentLessonLesson ? effectiveLessonNumber(currentLessonLesson, lessons.indexOf(currentLessonLesson) + 1) : null;
    // Compatibility only: display state comes from bookmarks and Lesson completion.
    const progress = !points.length ? null : record.progress;
    const category = portal.categories.find(item => item.id === course.categoryId || item.id === course.category || Object.values(item.labels).includes(course.category || ""));
    const courseDetailHref = `/${locale}/portal/courses/${encodeURIComponent(course.origin === "admin" ? course.id : course.slug)}`;
    let action: OverviewDisplayCourse["action"] = "detail";
    let href = courseDetailHref;
    if (expired) {
      action = "plans";
      href = `/${locale}/subscription?courseId=${encodeURIComponent(course.id)}`;
    } else if (entitlement) {
      if (completed) action = "review";
      else if (recommendation) {
        action = learningState === "in_progress" ? "resume" : "start";
        href = `/${locale}/account/learn/${encodeURIComponent(course.id)}?lessonId=${encodeURIComponent(recommendation.lessonId)}`;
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
    return {
      id:record.id, courseId:course.id, title:localizedTitle(course.title, course.titlesByLanguage, locale), category:category?.labels[locale] || course.category || "",
      cover:await signCourseCover(course.cover || course.thumbnailPath || "/portal/course-study.jpg"),
      lessonCount, currentLesson, lessonId, contentId, progress, mode, action, href, learningState,
      ...(expired ? { expired: true } : {}),
      lessonTitle: currentLessonLesson ? localizedTitle(currentLessonLesson.title, currentLessonLesson.titlesByLanguage, locale) : null,
      bookmark: entitlement && recommendation?.bookmark ? { mode: recommendation.bookmark.mode, lpNumber: recommendation.bookmark.lpNumber } : null };
  }));
  return { name, courses:cards.filter((card): card is OverviewDisplayCourse => card !== null),
    syncCourses: overview.courses.filter(record => catalogue.has(record.courseId)).map(record => ({
      courseId: record.courseId, mode: record.mode, currentLessonId: record.currentLessonId,
      preferredMode: record.preferredMode,
      currentContentId: record.currentContentId, progress: record.progress, updatedAt: record.updatedAt,
      bookmarkRevision: record.bookmarkRevision, completedLessonIds: record.completedLessonIds,
    })) };
}
