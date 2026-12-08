import { orderRecordsAvailable } from "@/modules/reporting/orders";
import { StudentProblem } from "@/contracts/student-management";
import { requireStudentIntegration, studentJson, studentProblem } from "@/modules/student-management/http";
import { reportSelection, courseSummary } from "@/modules/reporting/analytics";
import type { ReportingPeriod } from "@/modules/reporting/registrations";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    requireStudentIntegration(request);
    const raw = new URL(request.url).searchParams.get("period") ?? "7";
    if (!["1", "7", "30"].includes(raw)) throw new StudentProblem("validation_failed", "period must be 1, 7 or 30", "period");
    try {
      const report = await courseSummary(reportSelection(Number(raw) as ReportingPeriod, request));
      return studentJson({ ...report, ordersAvailable: orderRecordsAvailable() });
    }
    catch { return studentJson({ code: "analytics_unavailable", message: "Course analytics is unavailable for this period." }, 503); }
  } catch (error) { return studentProblem(error, "reporting.course-views"); }
}
