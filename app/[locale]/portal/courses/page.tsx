import Link from "next/link";
import { catalogueCategories } from "@/lib/catalogueCategories";
import { adminCatalogueEnabled } from "@/services/adminCatalogue";
import { getMessages } from "@/lib/i18n/messages";
import { localeFrom } from "@/lib/i18n/config";
import { checkEntitlement, getPortalContent, listPublishedCourses } from "@/services/productStore";
import { CatalogueCourseCard } from "@/components/portal/CatalogueCourseCard";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { StreamedContent } from "@/components/portal/StreamedContent";
import { currentProductUser } from "@/services/productAuth";
import { signCourseMediaUrl } from "@/services/persistence/s3";

export default async function CoursesPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ category?: string }> }) {
  const { locale: rawLocale } = await params;
  const locale = localeFrom(rawLocale);
  const messages = getMessages(locale);
  const copy = messages.portal;
  const courses = await listPublishedCourses();
  const user = await currentProductUser();
  const featuredCourse = courses.find(course => course.slug === "quintus-horatius-flaccus" || course.id === "quintus-horatius-flaccus");
  const canStudyFeatured = user && featuredCourse && (await checkEntitlement(user.id, featuredCourse.id)).allowed;
  const featuredHref = featuredCourse && (canStudyFeatured
    ? `/${locale}/account/learn/${encodeURIComponent(featuredCourse.id)}`
    : `/${locale}/portal/courses/${encodeURIComponent(featuredCourse.id)}/public-lesson`);
  const category = ((await searchParams).category || "All").trim();
  const visibleCourses = category === "All" ? courses : courses.filter((course) => (course.category || "European Humanities") === category);
  const content = await getPortalContent();
  const categories = [{ id: "All", labels: { "en-GB": copy.allCategories, "zh-CN": copy.allCategories } }, ...catalogueCategories(content.categories, courses, adminCatalogueEnabled())];

  return (
    <main className="portal-page portal-catalog-page">
      <StreamedContent>
      <PortalHeader locale={locale} active="courses" signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={user?.avatarPath ? "/api/my-learning/avatar" : undefined} />
      <section className="courses-design-hero"><div><h1>{copy.coursesHeroTitle}</h1><p>{copy.coursesHeroDescription}</p>{featuredHref && <Link className="portal-button" href={featuredHref}>{canStudyFeatured ? messages.courseDetailDesign.startLearning : copy.startPreview}</Link>}</div></section>
      <section className="portal-section portal-section-first portal-catalog-courses">
        <div className="portal-section-heading"><div><h2>{copy.exploreAllCourses}</h2><p className="portal-section-description">{copy.exploreDescription}</p></div></div>
        <nav className="portal-category-filter" aria-label={copy.category}>{categories.map(item => <Link key={item.id} prefetch={false} className={category === item.id ? "active" : ""} aria-current={category === item.id ? "page" : undefined} href={`/${locale}/portal/courses?category=${encodeURIComponent(item.id)}`}>{item.labels[locale]}</Link>)}</nav>
        {visibleCourses.length ? <div className="portal-course-grid">{await Promise.all(visibleCourses.map(async course => <CatalogueCourseCard key={course.id} course={{ ...course, cover: await signCourseMediaUrl(course.cover || course.thumbnailPath || "") }} locale={locale} category={categories.find(item => item.id === (course.category || "European Humanities"))?.labels[locale] || course.category || ""} />))}</div> : <p className="portal-empty">{copy.noCourses}</p>}
      </section>
      <section className="courses-design-method"><div><p className="portal-eyebrow">{copy.whyUs}</p><h2>{copy.whyUsTitle}</h2><p>{copy.exploreDescription}</p></div><ol><li>Apply what you learn</li><li>Share your perspective</li><li>See the bigger picture</li></ol></section>
      <PortalFooter locale={locale} />
      </StreamedContent>
    </main>
  );
}
