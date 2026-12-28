import { REPORT_READ_MS, ReportReadTimeout } from "@/repositories/reportingRead";
import { readReportCourseTitles } from "@/repositories/reportingRepository";
import { stableCourseId } from "./events";

export type CourseTitle = { id: string; adminCourseId?: string; title: string };
type Names = {
  titles: Map<string, string>;
  reason?: "COURSE_NAMES_TIMEOUT" | "COURSE_NAMES_UNAVAILABLE";
};

// Names decorate an already reconciled ranking. Leave time for the 8s Admin
// request to return even if the historical snapshot is slow or missing.
export async function courseNames(courseIds: readonly string[], elapsedMs: number, catalogue?: CourseTitle[], signal?: AbortSignal): Promise<Names> {
  const titles = new Map<string, string>();
  if (!courseIds.length) return { titles };
  const budget = Math.min(1_000, REPORT_READ_MS - elapsedMs);
  if (!catalogue && budget <= 0) return { titles, reason: "COURSE_NAMES_TIMEOUT" };
  try {
    const data = catalogue ?? await readReportCourseTitles(courseIds, signal, budget);
    for (const item of data) {
      if (typeof item?.title === "string" && item.title.trim()) titles.set(stableCourseId(item), item.title);
    }
    return { titles };
  } catch (error) {
    return { titles, reason: error instanceof ReportReadTimeout ? "COURSE_NAMES_TIMEOUT" : "COURSE_NAMES_UNAVAILABLE" };
  }
}
