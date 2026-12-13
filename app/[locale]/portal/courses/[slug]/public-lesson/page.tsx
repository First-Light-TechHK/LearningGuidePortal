import { lessonPreviewLimit } from "@/lib/lessonVideoSegments";
import { getLessonBookmarks } from "@/services/productStore";
import { resolveLessonEntry } from "@/services/lessonEntryPolicy";
import { nextLessonHref } from "@/lib/lessonContinuation";
import { notFound, redirect } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { checkEntitlement, getLearningOverview, getProductCourse, getCourseLearningModeSelection, listPreviewCourseRecommendations, publicFirstLesson } from "@/services/productStore";
import { currentProductUser } from "@/services/productAuth";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { type TrialGate } from "@/components/portal/LessonContentPlayer";
import { PreviewLessonView } from "@/components/portal/PreviewLessonView";
import { lessonLearningModes, previewLessonOutline } from "@/lib/previewLessonPresentation";
import { courseImageFor } from "@/components/portal/CourseThumbnail";
import { buildTextLessonPreview } from "@/services/textLessonPreview";
import { signCourseMediaReferences } from "@/services/courseMediaSigning";
import { signCourseMediaUrl } from "@/services/persistence/s3";
import { isCourseLearningMode } from "@/contracts/course-learning-mode";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { getTutorAvailability, tutorCourseRef } from "@/services/ksTutorClient";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { localizedTitle } from "@/lib/courseTitles";
import { publishedCourseware } from "@/services/courseware";

export const dynamic = "force-dynamic";

export default async function PublicLessonPage({ params, searchParams }: { params: Promise<{ locale: string; slug: string }>; searchParams: Promise<{ lessonId?: string; viewMode?: string; contentId?: string; resume?: string; modeSwitch?: string; autoplay?: string }> }) {
  const { locale: rawLocale, slug } = await params;
  const locale = localeFrom(rawLocale);
  const course = await getProductCourse(slug, "public-lesson");
  const { lessonId: requestedLesson, viewMode, contentId, resume, modeSwitch, autoplay } = await searchParams;
  const previewLesson = course ? publicFirstLesson(course) : null;
  const localizedPreviewLesson = previewLesson && course ? lessonForLanguage(previewLesson, locale, course.defaultContentLanguage) : null;
  const lesson = requestedLesson ? (requestedLesson === previewLesson?.id ? localizedPreviewLesson : null) : localizedPreviewLesson;
  if (!course || course.status !== "published" || !lesson) notFound();
  const user = await currentProductUser();
  if (!user) {
    const query = new URLSearchParams();
    if (requestedLesson) query.set("lessonId", requestedLesson);
    if (contentId) query.set("contentId", contentId);
    if (isCourseLearningMode(viewMode)) query.set("viewMode", viewMode);
    if (resume === "1") query.set("resume", "1");
    if (modeSwitch === "1") query.set("modeSwitch", "1");
    if (autoplay === "1") query.set("autoplay", "1");
    redirect(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(`/${locale}/portal/courses/${course.id}/public-lesson${query.size ? `?${query}` : ""}`)}`);
  }
  const access = await checkEntitlement(user.id, course.id);
  const { mode: courseMode, preferredMode: preferredCourseMode } = await getCourseLearningModeSelection(user.id, course.id);
  if (access.allowed && !courseMode && availableCourseLearningModes(course, locale).length > 1) redirect(`/${locale}/portal/courses/${encodeURIComponent(course.id)}?lessonEntry=${encodeURIComponent(lesson.id)}`);
  const bookmarkSnapshot = access.allowed ? await getLessonBookmarks(user.id, course.id, locale) : undefined;
  const overview = await getLearningOverview(user.id, locale);
  const record = overview?.courses.find(item => item.courseId === course.id);
  const entry = bookmarkSnapshot ? resolveLessonEntry({ lessonId: lesson.id, snapshot: bookmarkSnapshot, completed: Boolean(record?.completedLessonIds.includes(lesson.id)), courseMode, preferredCourseMode, availableModes: lessonLearningModes(lesson), languageContinuation: resume === "1", switchingMode: modeSwitch === "1", requestedMode: isCourseLearningMode(viewMode) ? viewMode : null }) : { preferredMode: preferredCourseMode || (isCourseLearningMode(viewMode) ? viewMode : courseMode), initialContentId: contentId || null, bookmarkRestore: "position" as const };
  const recommendationCourses = access.allowed ? [] : await listPreviewCourseRecommendations(course);
  const recommendations = await Promise.all(recommendationCourses.map(async item => ({
    title: item.title,
    href: `/${locale}/portal/courses/${item.id}`,
    image: await signCourseMediaUrl(item.cover || item.thumbnailPath || courseImageFor(item.slug || item.id))
  })));
  const trialGate: TrialGate | undefined = access.allowed ? undefined : {
    pricingHref: `/${locale}/subscription?courseId=${encodeURIComponent(course.id)}`,
    recommendations,
    videoLimitSeconds: lessonPreviewLimit(lesson.preview)
  };
  const preview = buildTextLessonPreview(lesson, course.id, access.allowed, course);
  const contents = preview.contents.length ? await signCourseMediaReferences(preview.contents) : undefined;
  const poster = await signCourseMediaUrl(course.cover || course.thumbnailPath || courseImageFor(course.slug));
  const [tutorAvailability, courseware] = await Promise.all([
    getTutorAvailability(tutorCourseRef(course)),
    access.allowed ? publishedCourseware(course.slug, lesson.id).catch(() => []) : [],
  ]);
  return <main className="portal-page portal-public-lesson-page">
    <PortalHeader locale={locale} active="courses" signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={user?.avatarPath ? "/api/my-learning/avatar" : undefined} />
    <PreviewLessonView {...entry} preferredCourseMode={preferredCourseMode} autoPlayVideo={resume !== "1" && autoplay === "1" && entry.preferredMode === "video"} bookmarkSnapshot={bookmarkSnapshot} bookmarkOwnerId={access.allowed ? user.id : undefined} explorationData={access.allowed ? courseExploration(course, locale) : undefined} assessmentAvailability={lessonAssessmentAvailability(lesson)} textPreview={preview.textPreview} completedContentIds={record?.completedContentIds || []} key={`${locale}:${lesson.id}`} locale={locale} courseId={course.id} courseTitle={localizedTitle(course.title, course.titlesByLanguage, locale)} category={course.category || ""} description={lesson.summary?.trim() || ""} lesson={{ id: lesson.id, title: lesson.title, body: preview.body, durationMinutes: lesson.durationMinutes, contents, preview: lesson.preview }} outline={previewLessonOutline(course, locale, access.allowed)} poster={poster} trialGate={trialGate} initialCompleted={Boolean(record?.completedLessonIds.includes(lesson.id))} entitled={access.allowed} tutorOnline={tutorAvailability.online} courseware={courseware} nextHref={access.allowed ? nextLessonHref(locale, course.id, course.sections.flatMap(section => section.lessons), lesson.id) : null} />
  </main>;
}
