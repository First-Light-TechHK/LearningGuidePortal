import Link from "next/link";
import { CourseModeEntryLink } from "./CourseModeEntryLink";
import type { CourseSyllabusItem, CoursePageCta } from "@/lib/coursePage";

export function CourseCurriculumAction({ lesson, href, chooseMode, className, copy, cta, actionLessonId, primaryLessonId }: {
  lesson: CourseSyllabusItem;
  href: string | null;
  chooseMode?: boolean;
  className: string;
  copy: { start: string; preview: string; continue: string; review: string };
  cta: CoursePageCta;
  actionLessonId: string | null;
  primaryLessonId?: string | null;
}) {
  if (lesson.access !== "entitled" && lesson.lessonId !== actionLessonId) return null;
  const entitled = lesson.access === "entitled";
  const label = entitled ? lesson.completed ? copy.review : lesson.continuable ? copy.continue : copy.start : copy.preview;
  const primaryTarget = primaryLessonId === undefined ? (lesson.completed ? null : actionLessonId) : primaryLessonId;
  const primary = entitled && lesson.lessonId === primaryTarget;
  if (!lesson.openable || !href) return <button type="button" className={className} disabled>{label}</button>;
  const attributes = {
    href, className,
    "data-course-primary": primary ? "true" : "false",
    "data-course-cta-link": entitled ? "continue_learning" : cta === "continue_preview" ? "continue_preview" : "start_preview",
  };
  const content = <><span>{label}</span>{entitled && !primary && <span aria-hidden="true"> ›</span>}</>;
  return chooseMode
    ? <CourseModeEntryLink {...attributes}>{content}</CourseModeEntryLink>
    : <Link prefetch={false} {...attributes}>{content}</Link>;
}
