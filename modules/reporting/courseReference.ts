import type { ProductCourse } from "@/contracts/product";
import { publicFirstLesson } from "@/modules/study/progress";
import type { ReportingEvent } from "./events";

type Readers = {
  publicCourse: (id: string) => Promise<ProductCourse | null>;
  entitled: (userId: string, id: string) => Promise<boolean>;
  enrolledCourse: (id: string, userId: string) => Promise<ProductCourse | null>;
};

/** Public previews cover only the first public lesson. Hidden courses require
 * the current viewer's entitlement and a fresh enrolled-course read. */
export async function reportingCourseReference(event: ReportingEvent, userId: string | undefined, readers: Readers) {
  if (!event.courseId) return null;
  const course = await readers.publicCourse(event.courseId);
  if (course && !course.adminHidden && (event.type !== "lesson" || publicFirstLesson(course)?.id === event.lessonId)) return course;
  if (!userId || !await readers.entitled(userId, event.courseId)) return null;
  return readers.enrolledCourse(event.courseId, userId);
}
