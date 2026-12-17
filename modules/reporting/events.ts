export type ReportingEvent = { id: string; visitorId: string; type: "visit" | "course" | "lesson"; courseId: string | null; lessonId: string | null };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
export function isReportingUuid(value: unknown): value is string {
  return typeof value === "string" && uuid.test(value);
}

export function analyticsConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const date = env.REPORTING_ANALYTICS_START_DATE || "";
  return env.REPORTING_ANALYTICS_APPROVED === "true" && /^\d{4}-\d{2}-\d{2}$/.test(date) && !Number.isNaN(Date.parse(date + "T00:00:00Z")) && new Date(date + "T00:00:00Z").toISOString().slice(0, 10) === date;
}
export function parseEvent(value: unknown): ReportingEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid event");
  const v = value as Record<string, unknown>;
  if (Object.keys(v).some(k => !["id", "visitorId", "type", "courseId", "lessonId"].includes(k))) throw new Error("invalid fields");
  if (!isReportingUuid(v.id) || !isReportingUuid(v.visitorId)) throw new Error("invalid id");
  if (v.type !== "visit" && v.type !== "course" && v.type !== "lesson") throw new Error("invalid type");
  const courseId = v.courseId ?? null, lessonId = v.lessonId ?? null;
  if (v.type === "visit" && (courseId !== null || lessonId !== null)) throw new Error("invalid visit");
  if (v.type !== "visit" && (typeof courseId !== "string" || !identifier.test(courseId))) throw new Error("missing parent course");
  if (v.type === "lesson" && (typeof lessonId !== "string" || !identifier.test(lessonId))) throw new Error("missing lesson");
  if (v.type === "course" && lessonId !== null) throw new Error("invalid course");
  return { id: v.id, visitorId: v.visitorId, type: v.type, courseId: courseId as string | null, lessonId: lessonId as string | null };
}

/** A submitted lesson can only count beneath its canonical published parent. */
export function stableCourseId(course: { id: string; adminCourseId?: string }): string {
  return course.adminCourseId || course.id;
}

export function validCourseReference(event: ReportingEvent, course: { id: string; slug?: string; status: string; sections: Array<{ lessons: Array<{ id: string }> }> } | null): boolean {
  if (!event.courseId) return event.type === "visit";
  return Boolean(course && course.status === "published" && (course.id === event.courseId || course.slug === event.courseId) && (!event.lessonId || Array.isArray(course.sections) && course.sections.some(section => Array.isArray(section?.lessons) && section.lessons.some(lesson => lesson?.id === event.lessonId))));
}
