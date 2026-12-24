import { LessonAccessProblem } from "@/components/portal/LessonAccessProblem";
import { resolveLessonEntry } from "@/services/lessonEntryPolicy";
import { nextLessonHref } from "@/lib/lessonContinuation";
import { redirect, notFound } from "next/navigation";
import { currentProductUser } from "@/services/productAuth";
import { readLessonSession, getPortalContent } from "@/services/productStore";
import { localeFrom } from "@/lib/i18n/config";
import { PortalLanguageLink } from "@/components/portal/PortalLanguageLink";
import { getMessages } from "@/lib/i18n/messages";
import { PreviewLessonView } from "@/components/portal/PreviewLessonView";
import { lessonLearningModes, previewLessonOutline } from "@/lib/previewLessonPresentation";
import { courseImageFor } from "@/components/portal/CourseThumbnail";
import { signCourseCover } from "@/services/courseCoverSigning";
import { sanitiseLessonContents } from "@/services/lessonContent";
import { prepareCourseMediaReferences, signExplorationMedia } from "@/services/courseMediaSigning";
import { isCourseLearningMode } from "@/contracts/course-learning-mode";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { localizedTitle } from "@/lib/courseTitles";
import { lessonSupplements } from "@/services/lessonSupplements";
import { catalogueCategories } from "@/lib/catalogueCategories";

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
  const session = lessonId
    ? await readLessonSession(courseId, user.id, locale, lessonId)
    : await readLessonSession(courseId, user.id, locale, undefined, { entryLesson: "first" });
  if (session.status === "unavailable") return <LessonAccessProblem locale={locale} error={{ status: 503 }} />;
  if (session.status !== "available") notFound();
  const { course, bookmarkSnapshot, mode: courseMode, preferredMode: preferredCourseMode } = session;
  if (!course || course.status !== "published") notFound();
  if (!session.entitled) redirect(`/${locale}/portal/courses/${course.id}`);
  const lessons = course.sections.flatMap((section) => section.lessons.map((item) => ({ ...item, sectionTitle: section.title })));
  const selectedLesson = lessonId ? lessons.find((item) => item.id === lessonId) : lessons[0];
  if (!selectedLesson) notFound();
  const learningLanguage = lessonEffectiveLanguage(course, selectedLesson, locale);
  const lesson = { ...lessonForLanguage(selectedLesson, learningLanguage, course.defaultContentLanguage, locale), sectionTitle: selectedLesson.sectionTitle };
  if (!course.adminHidden && !courseMode && availableCourseLearningModes(course, learningLanguage).length > 1) redirect(`/${locale}/portal/courses/${encodeURIComponent(course.id)}?lessonEntry=${encodeURIComponent(lesson.id)}`);
  const media = lesson.contents?.length ? await prepareCourseMediaReferences(sanitiseLessonContents(lesson.contents, course.id, course)) : undefined;
  lesson.contents = media?.initial;
  const study = session.completion;
  const entry = bookmarkSnapshot ? resolveLessonEntry({ lessonId: lesson.id, snapshot: bookmarkSnapshot, completed: Boolean(study?.completedLessonIds.includes(lesson.id)), courseMode, preferredCourseMode, preferredLanguageMode: preferredCourseMode, availableModes: lessonLearningModes(lesson), languageContinuation: resume === "1", switchingMode: modeSwitch === "1", requestedMode: isCourseLearningMode(viewMode) ? viewMode : null }) : { preferredMode: preferredCourseMode || (isCourseLearningMode(viewMode) ? viewMode : courseMode), initialContentId: contentId || null, bookmarkRestore: "position" as const };
  const poster = courseImageFor(course.slug);
  const posterResource = signCourseCover(course.cover || course.thumbnailPath || poster, poster);
  const portal = await getPortalContent();
  const category = course.category || "European Humanities";
  const categoryLabel = catalogueCategories(portal.categories, [course], course.origin === "admin")
    .find(item => item.id === category)?.labels[locale] ?? category;
  return <main className="portal-page portal-public-lesson-page">
    <PreviewLessonView languageSwitch={<PortalLanguageLink locale={locale} label={getMessages(locale).portal.navigation.language} />} {...entry} preferredCourseMode={preferredCourseMode} autoPlayVideo={resume !== "1" && autoplay === "1" && entry.preferredMode === "video"} bookmarkSnapshot={bookmarkSnapshot} bookmarkOwnerId={user.id} mediaContents={media?.enriched} posterResource={posterResource} explorationData={signExplorationMedia(courseExploration(course, learningLanguage))} assessmentAvailability={lessonAssessmentAvailability(lesson)} completedContentIds={study?.completedContentIds || []} key={`${locale}:${lesson.id}`} locale={locale} learningLanguage={learningLanguage} courseId={course.id} courseTitle={localizedTitle(course.title, course.titlesByLanguage, locale)} category={category} categoryLabel={categoryLabel} description={lesson.summary?.trim() || ""}
      lesson={{ id: lesson.id, title: lesson.title, body: lesson.body, durationMinutes: lesson.durationMinutes, contents: lesson.contents, preview: lesson.preview }} outline={previewLessonOutline(course, locale, true)} poster={poster} entitled {...lessonSupplements(course, lesson.id, true)}
      studyEndpoint="/api/study/events" initialCompleted={study?.completedLessonIds.includes(lesson.id) || false} nextHref={nextLessonHref(locale, course.id, lessons, lesson.id)} />
  </main>;
}
