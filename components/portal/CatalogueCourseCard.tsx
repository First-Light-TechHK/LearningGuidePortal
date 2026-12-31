import Link from "next/link";
import { CourseThumbnail } from "@/components/portal/CourseThumbnail";
import { totalCourseMinutes } from "@/lib/courseDuration";
import { getMessages } from "@/lib/i18n/messages";
import type { Locale } from "@/lib/i18n/config";
import { fillCount } from "@/lib/i18n/count";
import type { CatalogueCardCourse } from "@/repositories/courseCard";
import { localizedCourseTitle, localizedCourseCopy } from "@/lib/courseTitles";

export function CatalogueCourseCard({ course, category, locale, variant = "catalogue" }: { course: CatalogueCardCourse; category: string; locale: Locale; variant?: "catalogue" | "home" }) {
  const copy = getMessages(locale).portal;
  const courseTitle = localizedCourseTitle(course, locale);
  const { summary } = localizedCourseCopy(course, locale);
  const lessons = course.sections.flatMap(section => section.lessons);
  const lessonCount = lessons.length || course.catalogueLessonCount || 0;
  const lessonCountLabel = fillCount(locale, copy.lessonCount, lessonCount);
  const minutes = lessons.length
    ? totalCourseMinutes(lessons)
    : Math.ceil((course.catalogueDurationSeconds || 0) / 60);
  const homeCopy = getMessages(locale).homeDesign;
  if (variant === "home") {
    return <article className="home-course-card" data-course-id={course.id}>
      <Link prefetch={false} className="home-course-link" href={`/${locale}/portal/courses/${course.id}`} aria-label={`${copy.viewCourse}: ${courseTitle}`}>
        <div className="home-course-cover"><CourseThumbnail slug={course.slug} title={courseTitle} src={course.cover || course.thumbnailPath} /><span className="home-course-category">{category}</span></div>
        <div className="home-course-body"><div className="home-course-heading"><h3>{courseTitle}</h3><p className="home-course-meta">{lessonCountLabel} · {Math.floor(minutes / 60)}{homeCopy.hourShort} {minutes % 60}{homeCopy.minuteShort}</p></div>
          <div className="home-course-description"><p title={summary}>{summary}</p></div>
        </div>
      </Link>
    </article>;
  }
  return <article className="portal-course-card">
    <Link prefetch={false} className="portal-course-link" href={`/${locale}/portal/courses/${course.id}`} aria-label={`${copy.viewCourse}: ${courseTitle}`}>
      <div className="portal-course-image-wrap"><CourseThumbnail slug={course.slug} title={courseTitle} src={course.cover || course.thumbnailPath} /><span className="portal-course-category">{category}</span></div>
      <div className="portal-course-card-body">
        <div className="portal-course-heading"><h3>{courseTitle}</h3><div className="portal-course-meta">{lessonCountLabel} · {Math.floor(minutes / 60)}{homeCopy.hourShort} {minutes % 60}{homeCopy.minuteShort}</div></div>
        <div className="portal-course-card-bottom"><p title={summary}>{summary}</p></div>
      </div>
    </Link>
  </article>;
}
