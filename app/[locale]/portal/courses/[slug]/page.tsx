import { localizedCourseCopy } from "@/lib/courseTitles";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { getLessonBookmarks } from "@/services/productStore";
import { latestLessonBookmark, lessonModeBookmark } from "@/lib/lessonBookmarkDisplay";
import { availableLessonMode, localizedLessonModes } from "@/lib/previewLessonPresentation";
import Image from "next/image";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getMessages } from "@/lib/i18n/messages";
import { isLocale, localeFrom } from "@/lib/i18n/config";
import { fillCount } from "@/lib/i18n/count";
import { catalogueCategories } from "@/lib/catalogueCategories";
import { courseCategoryPlan, courseDurationParts, coursePrimaryLessonId } from "@/lib/courseDetailPresentation";
import { formatPlanPrice } from "@/lib/planPricing";
import { getCoursePage, getProductCourse, getCourseLearningMode, getPortalContent, isHiddenAdminCourse, listPlans } from "@/services/productStore";
import { CourseLearningModeDialog } from "@/components/portal/CourseLearningModeDialog";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { CourseThumbnail } from "@/components/portal/CourseThumbnail";
import { CourseCurriculumAction } from "@/components/portal/CourseCurriculumAction";
import { CourseCurriculumDisclosure } from "@/components/portal/CourseCurriculumDisclosure";
import { CourseDetailSync } from "@/components/portal/CourseDetailSync";
import { PortalFooter } from "@/components/portal/PortalFooter";
import { PortalHeader } from "@/components/portal/PortalHeader";
import { StreamedContent } from "@/components/portal/StreamedContent";
import { currentProductUser } from "@/services/productAuth";
import { signCourseMediaUrl } from "@/services/persistence/s3";
import styles from "@/components/portal/course-detail.module.css";

const asset = (name: string) => `/portal/course-detail/${name}.svg`;

export default async function CourseDetailPage({ params, searchParams }: {
  params: Promise<{ locale: string; slug: string }>;
  searchParams?: Promise<{ lessonEntry?: string; adminCourseId?: string | string[] }>;
}) {
  const { locale: rawLocale, slug } = await params;
  const locale = localeFrom(rawLocale);
  const query = await searchParams;
  if (query?.adminCourseId !== undefined) {
    const { courseNoticeTarget } = await import("@/services/adminCourseMirror");
    const target = await courseNoticeTarget(query.adminCourseId);
    if (target !== undefined) {
      redirect(target ? `/${locale}/portal/courses/${encodeURIComponent(target)}` : `/${locale}/portal/courses`);
    }
  }
  const user = await currentProductUser();
  const [page, course, portal] = await Promise.all([getCoursePage(slug, user?.id, locale), getProductCourse(slug), getPortalContent()]);
  if (!course && await isHiddenAdminCourse(slug)) notFound();
  const savedMode = user && course ? await getCourseLearningMode(user.id, course.id) : null;
  // A visitor signs in to return to the course detail, not to replay the
  // unauthenticated lesson-entry redirect. Preview remains an explicit action.
  const courseDetailHref = `/${locale}/portal/courses/${encodeURIComponent(slug)}`;
  const signInHref = `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(courseDetailHref)}`;
  const entryLessonId = query?.lessonEntry;
  const hasCourseAccess = page.cta === "continue_learning";
  const primaryLessonId = coursePrimaryLessonId(page);
  const needsMode = !savedMode && Boolean(course && availableCourseLearningModes(course, locale).length > 1);
  const entryLesson = page.pageState === "available" && entryLessonId
    ? page.syllabus.find(lesson => lesson.lessonId === entryLessonId && lesson.openable)
    : null;
  const entryDestination = course && entryLesson ? entryLesson.access === "entitled"
    ? `/${locale}/account/learn/${course.id}?lessonId=${encodeURIComponent(entryLesson.lessonId)}`
    : `/${locale}/portal/courses/${course.id}/public-lesson?lessonId=${encodeURIComponent(entryLesson.lessonId)}` : null;
  if (entryDestination && !user) redirect(signInHref);
  if (entryDestination && user && !needsMode) redirect(entryDestination);
  const messages = getMessages(locale);
  const copy = messages.portal;
  const detail = messages.courseDetailDesign;
  const identity = page.identity;
  const learningLanguage = course?.learningLanguages?.length === 1 ? course.learningLanguages[0] : undefined;
  const licensor = course?.professor?.trim() || course?.teacherName?.trim() || "-";
  const trackLabel = catalogueCategories(portal.categories, course ? [course] : [], course?.origin === "admin")
    .find(category => category.id === identity?.track)?.labels[locale] ?? identity?.track;
  const { summary, outcomes } = localizedCourseCopy(course ?? undefined, locale, "detail");
  const localizedDetail = course?.detailByLanguage?.[locale];
  const defaultDetail = course?.detailByLanguage?.[course.defaultContentLanguage ?? "en-GB"];
  const features = (localizedDetail?.features ?? defaultDetail?.features ?? (course?.features?.length ? course.features : detail.features))
    .filter(feature => !/^(?:AI-guided deep comprehension|AI\s*引导的深度理解)$/i.test(feature.trim()));
  const featureIcons = ["video", "exhibits", "assistant", "readings", "bilingual"];
  const catalogHref = `/${locale}/portal/courses`;
  const bookmarkSnapshot = user && course && hasCourseAccess ? await getLessonBookmarks(user.id, course.id, locale) : undefined;
  const plans = page.pageState === "available" && !hasCourseAccess ? await listPlans() : [];
  const plan = courseCategoryPlan(plans, identity?.track || "");
  const pricingHref = `/${locale}/subscription?courseId=${encodeURIComponent(course?.id || slug)}${plan ? `&planId=${encodeURIComponent(plan.id)}` : ""}`;
  const price = plan ? formatPlanPrice(locale, plan) : null;
  const signedCover = await signCourseMediaUrl(course?.cover || course?.thumbnailPath || "");
  const durationParts = courseDurationParts(identity?.totalMinutes || 0);
  const durationNumber = new Intl.NumberFormat(locale);
  const durationLabel = `${durationNumber.format(durationParts.hours)}${messages.homeDesign.hourShort}${durationNumber.format(durationParts.minutes)}${messages.homeDesign.minuteShort}`;
  const lessonMetadata = new Map(course?.sections.flatMap(section => section.lessons.map(lesson => [lesson.id, {
    // Only public syllabus metadata, never protected lesson body/content.
    description: lessonForLanguage(lesson, locale, course.defaultContentLanguage).summary?.trim() || "",
    modes: localizedLessonModes(lesson, locale, course.defaultContentLanguage),
  }] as const)) || []);

  return (
    <main className={`portal-page ${styles.page}`} data-page-state={page.pageState} data-course-cta={page.cta || "none"} data-access-state={page.accessState}>
      <StreamedContent>
      {course && (user || page.pageState === "available") && <CourseDetailSync locale={locale} slug={slug} courseId={page.pageState === "available" ? course.id : undefined} syncEnabled={Boolean(user)} snapshot={{ bookmarkRevision: page.bookmarkRevision, preferredMode: page.preferredMode, pageState: page.pageState, cta: page.cta, actionLessonId: page.actionLessonId, progress: page.progress, openedLearningPointCount: page.openedLearningPointCount, continuableLessonIds: page.syllabus.filter(lesson => lesson.continuable).map(lesson => lesson.lessonId), completedLessonIds: page.syllabus.filter(lesson => lesson.completed).map(lesson => lesson.lessonId) }}/>}
      <PortalHeader locale={locale} active="courses" signedIn={Boolean(user)} displayName={user?.nickname} avatarUrl={user?.avatarPath ? "/api/my-learning/avatar" : undefined} serverUserId={user?.id ?? null} />
      {page.pageState === "failed" || !identity ? (
        <section className="portal-section portal-section-first" data-course-failed="true">
          <h1>{copy.courseUnavailable}</h1>
          <p>{copy.courseUnavailableDescription}</p>
          <Link className="portal-text-link" href={catalogHref}>{copy.viewCourses}</Link>
        </section>
      ) : <>
        <nav className={styles.breadcrumb} aria-label={detail.breadcrumb}>
          <Link href={`/${locale}/portal`}>{detail.home}</Link><Image src={asset("chevron-right")} alt="" width={12} height={12} />
          <Link href={catalogHref}>{copy.navigation.courses}</Link><Image src={asset("chevron-right")} alt="" width={12} height={12} />
          <Link href={`${catalogHref}?category=${encodeURIComponent(identity.track)}`}>{trackLabel}</Link><Image src={asset("chevron-right")} alt="" width={12} height={12} />
          <span aria-current="page">{identity.title}</span>
        </nav>
        <section className={styles.hero}>
          <div className={styles.cover}><CourseThumbnail slug={course?.slug || slug} title={identity.title} src={signedCover} /></div>
          <div className={styles.heroCopy}>
            <p className={styles.tag} data-course-track={identity.track}>{trackLabel}</p>
            <h1 data-course-title={identity.title}>{identity.title}</h1>
            <p className={styles.summary}>{summary}</p>
            {learningLanguage && learningLanguage !== locale && isLocale(learningLanguage) && (
              <p className={styles.learningLanguage} data-course-learning-language={learningLanguage}>{detail.taughtIn[learningLanguage]}</p>
            )}
            <p className={styles.heroCredit} data-preview-available={identity.previewAvailable ? "true" : "false"}>
              <Image src={asset("book")} alt="" width={18} height={18} />
              <span>{detail.inCollaborationWith} <strong>{licensor}</strong></span>
            </p>
          </div>
        </section>
        {page.pageState === "withdrawn" ? (
          <section className={styles.body}><p data-course-withdrawn="true">{messages.learning.courseWithdrawn}</p></section>
        ) : (
          <section className={styles.body}>
            <div className={styles.mainColumn}>
              <section className={`${styles.card} ${styles.overview}`}>
                <h2>{detail.overview}</h2>
                <p className={styles.description}>{localizedDetail?.overview ?? course?.overview ?? course?.description ?? ""}</p>
                {outcomes.length > 0 && <div className={styles.outcomes}>
                  <h3>{detail.outcomesTitle}</h3>
                  <ul>{outcomes.map(outcome => <li key={outcome}>{outcome}</li>)}</ul>
                </div>}
              </section>
              <section className={`${styles.card} ${styles.curriculum}`} data-syllabus="true">
                <h2>{detail.curriculum}</h2>
                <CourseCurriculumDisclosure summary={<>
                    <span className={styles.meta}>
                      <span><Image src={asset("lessons")} alt="" width={20} height={20} />{fillCount(locale, detail.lessons, identity.lessonCount)}</span>
                      <span><Image src={asset("clock")} alt="" width={20} height={20} />{durationLabel}</span>
                    </span>
                    <span className={styles.toggle}><span className={styles.less}>{detail.less}</span><span className={styles.more}>{detail.more}</span><Image src={asset("chevron-up")} alt="" width={16} height={16} /></span>
                  </>}>
                  <div className={styles.lessonList}>
                    {page.syllabus.map((lesson, index) => {
                      const lessonHref = !course || !lesson.openable ? null : lesson.access === "entitled"
                        ? `/${locale}/account/learn/${course.id}?lessonId=${encodeURIComponent(lesson.lessonId)}`
                        : `/${locale}/portal/courses/${course.id}/public-lesson?lessonId=${encodeURIComponent(lesson.lessonId)}`;
                      const metadata = lessonMetadata.get(lesson.lessonId);
                      const lessonMode = page.preferredMode ? availableLessonMode(metadata?.modes, page.preferredMode) : null;
                      const versions = bookmarkSnapshot?.versions[lesson.lessonId];
                      const latestBookmark = bookmarkSnapshot ? latestLessonBookmark(bookmarkSnapshot.bookmarks, lesson.lessonId, versions) : undefined;
                      const bookmark = bookmarkSnapshot && lessonMode
                        ? lessonModeBookmark(bookmarkSnapshot.bookmarks, lesson.lessonId, versions, lessonMode)
                        : latestBookmark;
                      const lastStudied = lesson.lessonId === page.actionLessonId && (page.openedLearningPointCount > 0 || Boolean(latestBookmark));
                      return <article className={`${styles.lesson} ${lastStudied ? styles.lastStudied : ""}`} key={lesson.lessonId} data-lesson-id={lesson.lessonId} data-lesson-access={lesson.access} data-lesson-openable={lesson.openable ? "true" : "false"}>
                        <div className={styles.lessonMain}>
                          <h3><span>{detail.lesson} {index + 1}</span><span className={styles.lessonTitle} title={lesson.title}>{lesson.title}</span></h3>
                          {metadata?.description && <p className={styles.lessonDescription} title={metadata.description}>{metadata.description}</p>}
                        </div>
                        {lastStudied && <span className={styles.lastStudiedTag}>{detail.lastStudied}</span>}
                        {lesson.completed ? <p className={styles.lessonBookmark} data-lesson-completed={lesson.lessonId}><Image src="/portal/course-detail/completed.svg" alt="" width={16} height={16}/>{detail.completed}</p> : bookmark && <p className={styles.lessonBookmark} data-lesson-bookmark={lesson.lessonId}><Image src={`/portal/course-detail/bookmark-${bookmark.mode}.svg`} alt="" width={16} height={16}/>{(bookmark.mode === "video" ? messages.lessonBookmark.video : messages.lessonBookmark.text).replace("{lp}", bookmark.lpNumber)}</p>}
                        <CourseCurriculumAction lesson={lesson} href={lessonHref && !user ? signInHref : lessonHref && needsMode ? `/${locale}/portal/courses/${slug}?lessonEntry=${encodeURIComponent(lesson.lessonId)}` : lessonHref} className={styles.preview} copy={detail} cta={page.cta} actionLessonId={page.actionLessonId} primaryLessonId={primaryLessonId} />
                      </article>;
                    })}
                  </div>
                </CourseCurriculumDisclosure>
              </section>
            </div>
            <aside className={styles.aside}>
              <section className={`${styles.card} ${styles.provides}`}>
                <h2>{detail.provides}</h2>
                <ul>
                  <li className={styles.licensor}><Image src={asset("professor")} alt="" width={20} height={20} /><div><span>{detail.licensedFrom}</span>{licensor}</div></li>
                  {features.map((feature, index) => <li key={feature}><Image src={asset(featureIcons[index % featureIcons.length])} alt="" width={20} height={20} />{feature}</li>)}
                </ul>
              </section>
              {!hasCourseAccess && <section className={styles.subscription} data-course-plan-status="purchase">
                <h2>{detail.included}</h2>
                <p className={styles.price}>{price && plan ? <><strong>{price} /</strong><span>{plan.termMonths} {detail.months}</span></> : <span>{messages.pricingDesign.unavailable}</span>}</p>
                <Link className={styles.benefits} href={pricingHref} data-course-cta-link={page.cta === "view_plans" ? "view_plans" : undefined} data-course-secondary-cta={page.secondaryCta || undefined}>{detail.benefits}</Link>
              </section>}
            </aside>
          </section>
        )}
      </>}
      <PortalFooter locale={locale} />
      {course && user && needsMode && entryDestination ? <CourseLearningModeDialog key={`${user.id}:${course.id}:${entryLessonId}:${entryLesson?.access}`} courseId={course.id} locale={locale} signedIn destinationHref={entryDestination} accessContext={entryLesson?.access === "entitled" ? "entitled" : "preview"}/> : null}
      </StreamedContent>
    </main>
  );
}
