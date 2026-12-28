import { headerAvatar } from "@/lib/avatarVersion.server";
import type { ReactNode } from "react";
import Link from "next/link";
import { catalogueCategories } from "@/lib/catalogueCategories";
import { resolveDiscoveryBanner } from "@/lib/discoveryBanner";
import { adminCatalogueEnabled } from "@/services/adminCatalogue";
import { getMessages } from "@/lib/i18n/messages";
import { localeFrom } from "@/lib/i18n/config";
import { readCatalogueCategoryLabels } from "@/repositories/catalogueRows";
import { checkEntitlement, getPortalContent, listPublishedCourses } from "@/services/productStore";
import { CatalogueCourseCard } from "@/components/portal/CatalogueCourseCard";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { StreamedContent } from "@/components/portal/StreamedContent";
import { currentProductUser } from "@/services/productAuth";
import { signCourseCover } from "@/services/courseCoverSigning";

export default async function CoursesPage({ params, searchParams }: { params: Promise<{ locale: string }>; searchParams: Promise<{ category?: string | string[] }> }) {
  const { locale: rawLocale } = await params;
  const locale = localeFrom(rawLocale);
  const messages = getMessages(locale);
  const copy = messages.portal;
  const courses = await listPublishedCourses("card");
  const user = await currentProductUser();
  const discovery = await resolveDiscoveryBanner(courses, locale);
  let hero: ReactNode = null;
  if (discovery.kind === "legacy") {
    const featuredCourse = courses.find(course => course.slug === "quintus-horatius-flaccus" || course.id === "quintus-horatius-flaccus");
    const canStudyFeatured = user && featuredCourse && (await checkEntitlement(user.id, featuredCourse.id)).allowed;
    const featuredHref = featuredCourse && (canStudyFeatured
      ? `/${locale}/account/learn/${encodeURIComponent(featuredCourse.id)}`
      : `/${locale}/portal/courses/${encodeURIComponent(featuredCourse.id)}/public-lesson`);
    hero = (
      <section className="courses-design-hero"><div><h1>{copy.coursesHeroTitle}</h1><p>{copy.coursesHeroDescription}</p>{featuredHref && <Link className="portal-button" href={featuredHref}>{canStudyFeatured ? copy.featuredLearningCta : copy.startPreview}</Link>}</div></section>
    );
  } else if (discovery.banner) {
    const { course, headline, subheading, buttonLabel } = discovery.banner;
    const canStudy = user ? (await checkEntitlement(user.id, course.id)).allowed : false;
    const href = canStudy
      ? `/${locale}/account/learn/${encodeURIComponent(course.id)}`
      : `/${locale}/portal/courses/${encodeURIComponent(course.id)}/public-lesson`;
    hero = (
      <section className="courses-design-hero"><div><h1>{headline}</h1><p>{subheading}</p><Link className="portal-button" href={href}>{buttonLabel}</Link></div></section>
    );
  }
  const labels = await readCatalogueCategoryLabels() ?? (await getPortalContent()).categories;
  const categories = [{ id: "All", labels: { "en-GB": copy.allCategories, "zh-CN": copy.allCategories } }, ...catalogueCategories(labels, courses, adminCatalogueEnabled())];
  const { category: categoryParam } = await searchParams;
  const requestedCategory = (Array.isArray(categoryParam) ? categoryParam[0] : categoryParam)?.trim() || "All";
  const category = categories.find(item => item.id.toLowerCase() === requestedCategory.toLowerCase())?.id ?? requestedCategory;
  const visibleCourses = category === "All" ? courses : courses.filter((course) => (course.category || "European Humanities") === category);

  return (
    <main className="portal-page portal-catalog-page">
      <StreamedContent>
      <PortalHeader locale={locale} active="courses" signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={headerAvatar(user)} />
      {hero}
      <section className="portal-section portal-section-first portal-catalog-courses">
        <div className="portal-section-heading"><div><h2>{copy.exploreAllCourses}</h2><p className="portal-section-description">{copy.exploreDescription}</p></div></div>
        <nav className="portal-category-filter" aria-label={copy.category}>{categories.map(item => <Link key={item.id} prefetch={false} className={category === item.id ? "active" : ""} aria-current={category === item.id ? "page" : undefined} href={`/${locale}/portal/courses?category=${encodeURIComponent(item.id)}`}>{item.labels[locale]}</Link>)}</nav>
        {visibleCourses.length ? <div className="portal-course-grid">{await Promise.all(visibleCourses.map(async course => <CatalogueCourseCard key={course.id} course={{ ...course, cover: await signCourseCover(course.cover || course.thumbnailPath || ""), thumbnailPath: null }} locale={locale} category={categories.find(item => item.id === (course.category || "European Humanities"))?.labels[locale] || course.category || ""} />))}</div> : <p className="portal-empty">{copy.noCourses}</p>}
      </section>
      <PortalFooter locale={locale} />
      </StreamedContent>
    </main>
  );
}
