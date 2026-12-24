import { notFound, redirect } from "next/navigation";
import { localeFrom } from "@/lib/i18n/config";
import { localizedTitle } from "@/lib/courseTitles";
import { currentProductUser } from "@/services/productAuth";
import { checkEntitlement, getEnrolledCourse, getProductCourse, getPortalContent } from "@/services/productStore";
import { getUnderstandingOverview } from "@/services/understandingOverview";
import { catalogueCategories } from "@/lib/catalogueCategories";
import { LearningHeader } from "@/components/portal/LearningHeader";
import { UnderstandingOverview } from "@/components/portal/UnderstandingOverview";

export default async function UnderstandingPage({ params, searchParams }: {
  params: Promise<{ locale:string; slug:string }>; searchParams: Promise<{ lessonId?:string; from?:string }>;
}) {
  const { locale:rawLocale, slug } = await params;
  const locale = localeFrom(rawLocale), query = await searchParams;
  const user = await currentProductUser();
  const course = await getProductCourse(slug) ?? (user ? await getEnrolledCourse(slug, user.id) : null);
  if (!course || course.status !== "published") notFound();
  const lessons = course.sections.flatMap(section => section.lessons);
  const lesson = query.lessonId ? lessons.find(item => item.id === query.lessonId) : lessons[0];
  if (!lesson) notFound();
  const destination = `/${locale}/portal/courses/${encodeURIComponent(course.id)}/understanding?lessonId=${encodeURIComponent(lesson.id)}${query.from === "preview" ? "&from=preview" : ""}`;
  if (!user) redirect(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(destination)}`);
  if (!(await checkEntitlement(user.id, course.id)).allowed) redirect(`/${locale}/portal/courses/${encodeURIComponent(course.id)}`);
  const backHref = query.from === "preview" ? `/${locale}/portal/courses/${encodeURIComponent(course.id)}/public-lesson?lessonId=${encodeURIComponent(lesson.id)}` : `/${locale}/account/learn/${encodeURIComponent(course.id)}?lessonId=${encodeURIComponent(lesson.id)}`;
  const portal = await getPortalContent();
  const category = course.category || "European Humanities";
  const categoryLabel = catalogueCategories(portal.categories, [course], course.origin === "admin")
    .find(item => item.id === category)?.labels[locale] ?? category;
  return <main className="portal-page portal-public-lesson-page">
    <LearningHeader locale={locale} courseHref={`/${locale}/portal/courses/${encodeURIComponent(course.id)}`} />
    <UnderstandingOverview locale={locale} courseId={course.id} courseTitle={localizedTitle(course.title, course.titlesByLanguage, locale)} category={category} categoryLabel={categoryLabel} backHref={backHref} data={await getUnderstandingOverview(user.id, course.id, locale)}/>
  </main>;
}
