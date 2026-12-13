import { resolveLessonEntry } from "@/services/lessonEntryPolicy";
import { nextLessonHref } from "@/lib/lessonContinuation";
import { redirect, notFound } from "next/navigation";
import { currentProductUser } from "@/services/productAuth";
import { checkEntitlement, getLearningOverview, getEnrolledCourse, getCourseLearningModeSelection, getLessonBookmarks } from "@/services/productStore";
import { localeFrom } from "@/lib/i18n/config";
import { PreviewLessonView } from "@/components/portal/PreviewLessonView";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { lessonLearningModes, previewLessonOutline } from "@/lib/previewLessonPresentation";
import { courseImageFor } from "@/components/portal/CourseThumbnail";
import { signCourseMediaUrl } from "@/services/persistence/s3";
import { sanitiseLessonContents } from "@/services/lessonContent";
import { signCourseMediaReferences } from "@/services/courseMediaSigning";
import { isCourseLearningMode } from "@/contracts/course-learning-mode";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { getTutorAvailability, tutorCourseRef } from "@/services/ksTutorClient";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { localizedTitle } from "@/lib/courseTitles";
import { publishedCourseware } from "@/services/courseware";

export const dynamic = "force-dynamic";

export default async function LearningPage({ params, searchParams }: { params: Promise<{ locale: string; courseId: string }>; searchParams: Promise<{ lessonId?: string; viewMode?: string; contentId?: string; resume?: string; modeSwitch?: string; autoplay?: string }> }) {
  const { locale: rawLocale, courseId } = await params;
  const locale = localeFrom(rawLocale);
  const { lessonId, viewMode, contentId, resume, modeSwitch, autoplay } = await searchParams;
  const user = await currentProductUser();
  if (!user) {
    const query = new URLSearchParams();
    if (lessonId) query.set("lessonId", lessonId);
    if (contentId) query.set("contentId", contentId);
    if (isCourseLearningMode(viewMode)) query.set("viewMode", viewMode);
    if (resume === "1") query.set("resume", "1");
    if (modeSwitch === "1") query.set("modeSwitch", "1");
    if (autoplay === "1") query.set("autoplay", "1");
    const destination = `/${locale}/account/learn/${encodeURIComponent(courseId)}${query.size ? `?${query}` : ''}`;
    redirect(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(destination)}`);
  }
  const course = await getEnrolledCourse(courseId, user.id);
  if (!course || course.status !== "published") notFound();
  const access = await checkEntitlement(user.id, course.id);
  if (!access.allowed) redirect(`/${locale}/portal/courses/${course.id}`);
  const lessons = course.sections.flatMap((section) => section.lessons.map((item) => ({ ...item, sectionTitle: section.title })));
  const selectedLesson = lessonId ? lessons.find((item) => item.id === lessonId) : lessons[0];
  if (!selectedLesson) notFound();
  const lesson = { ...lessonForLanguage(selectedLesson, locale, course.defaultContentLanguage), sectionTitle: selectedLesson.sectionTitle };
  const { mode: courseMode, preferredMode: preferredCourseMode } = await getCourseLearningModeSelection(user.id, course.id);
  if (!course.adminHidden && !courseMode && availableCourseLearningModes(course, locale).length > 1) redirect(`/${locale}/portal/courses/${encodeURIComponent(course.id)}?lessonEntry=${encodeURIComponent(lesson.id)}`);
  lesson.contents = lesson.contents?.length ? await signCourseMediaReferences(sanitiseLessonContents(lesson.contents, course.id, course)) : undefined;
  const bookmarkSnapshot = await getLessonBookmarks(user.id, course.id, locale);
  const overview = await getLearningOverview(user.id, locale);
  const study = overview.courses.find((item) => item.courseId === course.id);
  const entry = bookmarkSnapshot ? resolveLessonEntry({ lessonId: lesson.id, snapshot: bookmarkSnapshot, completed: Boolean(study?.completedLessonIds.includes(lesson.id)), courseMode, preferredCourseMode, availableModes: lessonLearningModes(lesson), languageContinuation: resume === "1", switchingMode: modeSwitch === "1", requestedMode: isCourseLearningMode(viewMode) ? viewMode : null }) : { preferredMode: preferredCourseMode || (isCourseLearningMode(viewMode) ? viewMode : courseMode), initialContentId: contentId || null, bookmarkRestore: "position" as const };
  const poster = await signCourseMediaUrl(course.cover || course.thumbnailPath || courseImageFor(course.slug));
  const [tutorAvailability, courseware] = await Promise.all([
    getTutorAvailability(tutorCourseRef(course)),
    publishedCourseware(course.slug, lesson.id).catch(() => []),
  ]);
  return <main className="portal-page portal-public-lesson-page">
    <PortalHeader locale={locale} active="courses" signedIn displayName={user.nickname} avatarUrl={user.avatarPath ? "/api/my-learning/avatar" : undefined} />
    <PreviewLessonView {...entry} preferredCourseMode={preferredCourseMode} autoPlayVideo={resume !== "1" && autoplay === "1" && entry.preferredMode === "video"} bookmarkSnapshot={bookmarkSnapshot} bookmarkOwnerId={user.id} explorationData={courseExploration(course, locale)} assessmentAvailability={lessonAssessmentAvailability(lesson)} completedContentIds={study?.completedContentIds || []} key={`${locale}:${lesson.id}`} locale={locale} courseId={course.id} courseTitle={localizedTitle(course.title, course.titlesByLanguage, locale)} category={course.category || ""} description={lesson.summary?.trim() || ""}
      lesson={{ id: lesson.id, title: lesson.title, body: lesson.body, durationMinutes: lesson.durationMinutes, contents: lesson.contents, preview: lesson.preview }} outline={previewLessonOutline(course, locale, true)} poster={poster} entitled tutorOnline={tutorAvailability.online} courseware={courseware}
      studyEndpoint="/api/study/events" initialCompleted={study?.completedLessonIds.includes(lesson.id) || false} nextHref={nextLessonHref(locale, course.id, lessons, lesson.id)} />
  </main>;
}
