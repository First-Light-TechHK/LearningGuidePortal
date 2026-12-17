import { previewLessonOutline } from "@/lib/previewLessonPresentation";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { notFound, redirect } from "next/navigation";
import { modelingLifeDemo, modelingLifeDemoEnabled } from "@/services/modelingLifeDemo";
import { currentProductUser } from "@/services/productAuth";
import { checkEntitlement, getCourseLearningMode } from "@/services/productStore";
import { buildTextLessonPreview } from "@/services/textLessonPreview";
import { signCourseMediaReferences, signExplorationMedia } from "@/services/courseMediaSigning";
import { localeFrom } from "@/lib/i18n/config";

import { lessonPreviewLimit } from "@/lib/lessonVideoSegments";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { DemoLesson } from "@/components/portal/modeling-life-demo/DemoLesson";

export default async function DemoPage({ params, searchParams }: {
  params: Promise<{ locale: string }>; searchParams: Promise<{ viewMode?: string }>;
}) {
  if (!await modelingLifeDemoEnabled()) notFound();
  const locale = localeFrom((await params).locale);
  const { viewMode } = await searchParams;
  const course = modelingLifeDemo(), lesson = course.sections[0].lessons[0];
  const user = await currentProductUser();
  const href = `/${locale}/portal/courses/${course.slug}/study`;
  if (!user) redirect(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(href + (viewMode === "video" ? "?viewMode=video" : ""))}`);
  const entitled = (await checkEntitlement(user.id, "modeling-life")).allowed;
  const mode = viewMode === "text" || viewMode === "video" ? viewMode : await getCourseLearningMode(user.id, "modeling-life") || "text";
  const preview = buildTextLessonPreview(lesson, "modeling-life", entitled);
  return <main className="portal-page portal-public-lesson-page">
    <PortalHeader locale={locale} active="courses" signedIn displayName={user.nickname} avatarUrl={user.avatarPath ? "/api/my-learning/avatar" : undefined}/>
    <DemoLesson locale={locale} courseId="modeling-life" courseTitle={course.title} category={course.category || ""}
      description={lesson.summary || ""} poster={course.cover} preferredMode={mode} preferredCourseMode={mode}
      lesson={{ id: lesson.id, title: lesson.title, durationMinutes: lesson.durationMinutes, preview: lesson.preview,
        body: preview.body, contents: await signCourseMediaReferences(preview.contents) }}
      outline={previewLessonOutline(course, locale, entitled).map(item => ({ ...item, href }))}
      explorationData={entitled ? await signExplorationMedia(courseExploration(course)) : undefined} assessmentAvailability={lessonAssessmentAvailability(lesson)}
      nextHref={null} entitled={entitled} initialCompleted={false} tutorOnline={false} textPreview={preview.textPreview}
      trialGate={entitled ? undefined : { pricingHref: `/${locale}/subscription?courseId=modeling-life`, recommendations: [], videoLimitSeconds: lessonPreviewLimit(lesson.preview) }}/>
  </main>;
}
