import { readReportFacts } from "@/repositories/reportingRepository";
import { stableCourseId } from "./events";

export type CourseTitle = { id: string; adminCourseId?: string; title: string };
type Names = {
  titles: Map<string, string>;
  reason?: "COURSE_NAMES_TIMEOUT" | "COURSE_NAMES_UNAVAILABLE";
};

// Names decorate an already reconciled ranking. Leave time for the 8s Admin
// request to return even if the historical snapshot is slow or missing.
export async function courseNames(count: number, elapsedMs: number, catalogue?: CourseTitle[]): Promise<Names> {
  const titles = new Map<string, string>();
  if (!count) return { titles };
  const budget = Math.min(1_000, 6_500 - elapsedMs);
  if (!catalogue && budget <= 0) return { titles, reason: "COURSE_NAMES_TIMEOUT" };
  const controller = new AbortController();
  const { signal } = controller;
  const timer = setTimeout(() => controller.abort(), budget);
  try {
    const data = catalogue ?? await Promise.race([
      readReportFacts("courses", undefined, signal),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
    ]);
    for (const item of data) {
      if (typeof item?.title === "string" && item.title.trim()) titles.set(stableCourseId(item), item.title);
    }
    return { titles };
  } catch {
    return { titles, reason: signal.aborted ? "COURSE_NAMES_TIMEOUT" : "COURSE_NAMES_UNAVAILABLE" };
  } finally {
    clearTimeout(timer);
  }
}
