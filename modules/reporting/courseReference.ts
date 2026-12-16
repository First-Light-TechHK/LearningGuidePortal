import type { ProductCourse } from "@/contracts/product";
import { publicFirstLesson } from "@/modules/study/progress";
import { validCourseReference, stableCourseId, type ReportingEvent } from "./events";

export type ReportingCourseRead =
  | { status: "available"; course: ProductCourse; entitled: boolean }
  | { status: "missing" | "unavailable" };

/** The same published revision must prove identity, lesson membership and access.
 * Missing and hidden non-member rows are indistinguishable to the collector. */
export async function reportingCourseReference(event: ReportingEvent, read: (id: string) => Promise<ReportingCourseRead>) {
  if (!event.courseId) return { status: 400 } as const;
  const result = await read(event.courseId);
  if (result.status !== "available") return { status: result.status === "unavailable" ? 503 : 400 } as const;
  const { course, entitled } = result;
  if (!validCourseReference(event, course) || (course.adminHidden && !entitled)) return { status: 400 } as const;
  if (event.type === "lesson" && !entitled && publicFirstLesson(course)?.id !== event.lessonId) return { status: 403 } as const;
  return { status: 200, courseId: stableCourseId(course) } as const;
}
