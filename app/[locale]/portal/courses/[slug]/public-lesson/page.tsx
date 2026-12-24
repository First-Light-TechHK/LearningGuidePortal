import { LessonAccessProblem } from "@/components/portal/LessonAccessProblem";
import { lessonPreviewLimit } from "@/lib/lessonVideoSegments";
import { resolveLessonEntry } from "@/services/lessonEntryPolicy";
import { nextLessonHref } from "@/lib/lessonContinuation";
import { notFound, redirect } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { readLessonSession, publicFirstLesson, getPortalContent } from "@/services/productStore";
import { currentProductUser } from "@/services/productAuth";
import { type TrialGate } from "@/components/portal/LessonContentPlayer";
import { PortalLanguageLink } from "@/components/portal/PortalLanguageLink";
import { getMessages } from "@/lib/i18n/messages";
import { PreviewLessonView } from "@/components/portal/PreviewLessonView";
import { lessonLearningModes, previewLessonOutline } from "@/lib/previewLessonPresentation";
import { courseImageFor } from "@/components/portal/CourseThumbnail";
import { buildTextLessonPreview } from "@/services/textLessonPreview";
import { prepareCourseMediaReferences, signExplorationMedia } from "@/services/courseMediaSigning";
import { signCourseCover } from "@/services/courseCoverSigning";
import { isCourseLearningMode } from "@/contracts/course-learning-mode";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { localizedTitle } from "@/lib/courseTitles";
import { lessonSupplements, previewRecommendations } from "@/services/lessonSupplements";
import { catalogueCategories } from "@/lib/catalogueCategories";

export const dynamic = "force-dynamic";

export default async function PublicLessonPage({ params, searchParams }: { params: Promise<{ locale: string; slug: string }>; searchParams: Promise<{ lessonId?: string; viewMode?: string; contentId?: string; resume?: string; modeSwitch?: string; autoplay?: string }> }) {
  const { locale: rawLocale, slug } = await params;
  const locale = localeFrom(rawLocale);
  const user = await currentProductUser();
  const { lessonId: requestedLesson, viewMode, contentId, resume, modeSwitch, autoplay } = await searchParams;
  const session = requestedLesson
    ? await readLessonSession(slug, user?.id, locale, requestedLesson)
    : await readLessonSession(slug, user?.id, locale, undefined, { entryLesson: "public" });
  if (session.status === "unavailable") return <LessonAccessProblem locale={locale} error={{ status: 503 }} />;
  if (session.status !== "available") notFound();
  const { course, bookmarkSnapshot, mode: courseMode, preferredMode: preferredCourseMode } = session;
  const previewLesson = course ? publicFirstLesson(course) : null;
  const learningLanguage = previewLesson && course ? lessonEffectiveLanguage(course, previewLesson, locale) : locale;
  const localizedPreviewLesson = previewLesson && course ? lessonForLanguage(previewLesson, learningLanguage, course.defaultContentLanguage, locale) : null;
  const lesson = requestedLesson ? (requestedLesson === previewLesson?.id ? localizedPreviewLesson : null) : localizedPreviewLesson;
  if (!course || course.status !== "published" || !lesson) notFound();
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
  if (session.entitled && !courseMode && availableCourseLearningModes(course, learningLanguage).length > 1) redirect(`/${locale}/portal/courses/${encodeURIComponent(course.id)}?lessonEntry=${encodeURIComponent(lesson.id)}`);
  const record = session.completion;
  const entry = bookmarkSnapshot ? resolveLessonEntry({ lessonId: lesson.id, snapshot: bookmarkSnapshot, completed: Boolean(record?.completedLessonIds.includes(lesson.id)), courseMode, preferredCourseMode, preferredLanguageMode: preferredCourseMode, availableModes: lessonLearningModes(lesson), languageContinuation: resume === "1", switchingMode: modeSwitch === "1", requestedMode: isCourseLearningMode(viewMode) ? viewMode : null }) : { preferredMode: preferredCourseMode || (isCourseLearningMode(viewMode) ? viewMode : courseMode), initialContentId: contentId || null, bookmarkRestore: "position" as const };
  const trialGate: TrialGate | undefined = session.entitled ? undefined : {
    pricingHref: `/${locale}/subscription?courseId=${encodeURIComponent(course.id)}`,
    recommendations: previewRecommendations(course, locale, courseImageFor),
    videoLimitSeconds: lessonPreviewLimit(lesson.preview)
  };
  const preview = buildTextLessonPreview(lesson, course.id, session.entitled, course);
  const media = preview.contents.length ? await prepareCourseMediaReferences(preview.contents) : undefined;
  const contents = media?.initial;
  const poster = courseImageFor(course.slug);
  const posterResource = signCourseCover(course.cover || course.thumbnailPath || poster, poster);
  const portal = await getPortalContent();
  const category = course.category || "European Humanities";
  const categoryLabel = catalogueCategories(portal.categories, [course], course.origin === "admin")
    .find(item => item.id === category)?.labels[locale] ?? category;
  return <main className="portal-page portal-public-lesson-page">
    <PreviewLessonView languageSwitch={<PortalLanguageLink locale={locale} label={getMessages(locale).portal.navigation.language} />} {...entry} preferredCourseMode={preferredCourseMode} autoPlayVideo={resume !== "1" && autoplay === "1" && entry.preferredMode === "video"} bookmarkSnapshot={bookmarkSnapshot} bookmarkOwnerId={session.entitled ? user.id : undefined} mediaContents={media?.enriched} posterResource={posterResource} explorationData={session.entitled ? signExplorationMedia(courseExploration(course, learningLanguage)) : undefined} assessmentAvailability={lessonAssessmentAvailability(lesson)} textPreview={preview.textPreview} completedContentIds={record?.completedContentIds || []} key={`${locale}:${lesson.id}`} locale={locale} learningLanguage={learningLanguage} courseId={course.id} courseTitle={localizedTitle(course.title, course.titlesByLanguage, locale)} category={category} categoryLabel={categoryLabel} description={lesson.summary?.trim() || ""} lesson={{ id: lesson.id, title: lesson.title, body: preview.body, durationMinutes: lesson.durationMinutes, contents, preview: lesson.preview }} outline={previewLessonOutline(course, locale, session.entitled)} poster={poster} trialGate={trialGate} initialCompleted={Boolean(record?.completedLessonIds.includes(lesson.id))} entitled={session.entitled} {...lessonSupplements(course, lesson.id, session.entitled)} nextHref={session.entitled ? nextLessonHref(locale, course.id, course.sections.flatMap(section => section.lessons), lesson.id) : null} learningHeader={session.entitled} />
  </main>;
}
