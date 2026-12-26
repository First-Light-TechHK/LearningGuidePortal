import { orderRecordsAvailable } from "@/modules/reporting/orders";
import { StudentProblem } from "@/contracts/student-management";
import { requireStudentIntegration, studentJson, studentProblem } from "@/modules/student-management/http";
import { AnalyticsFailure, reportSelection, courseSummary } from "@/modules/reporting/analytics";
import type { ReportingPeriod } from "@/modules/reporting/window";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    requireStudentIntegration(request);
    const raw = new URL(request.url).searchParams.get("period") ?? "7";
    if (!["1", "7", "30"].includes(raw)) throw new StudentProblem("validation_failed", "period must be 1, 7 or 30", "period");
    const selection = reportSelection(Number(raw) as ReportingPeriod, request);
    try {
      const report = await courseSummary(selection, undefined, new Date(), undefined, request.signal);
      return studentJson({ ...report, ordersAvailable: orderRecordsAvailable() });
    }
    catch (error) {
      const code = error instanceof AnalyticsFailure ? error.code.toLowerCase() : "analytics_unavailable";
      return studentJson({ code, message: "Course analytics is unavailable for this period." }, 503);
    }
  } catch (error) { return studentProblem(error, "reporting.course-views"); }
}
