import { StudentProblem } from "@/contracts/student-management";
import { requireStudentIntegration, studentJson, studentProblem } from "@/modules/student-management/http";
import { reportSelection } from "@/modules/reporting/analytics";
import { studentSummary } from "@/modules/reporting/students";
import type { ReportingPeriod } from "@/modules/reporting/window";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    requireStudentIntegration(request);
    const raw = new URL(request.url).searchParams.get("period") ?? "7";
    if (!["1", "7", "30"].includes(raw)) throw new StudentProblem("validation_failed", "period must be 1, 7 or 30", "period");
    const period = Number(raw) as ReportingPeriod;
    const report = await studentSummary(reportSelection(period, request), new Date(), request.signal);
    return report ? studentJson(report)
      : studentJson({ code: "reporting_sources_failed", message: "Registration and visitor data are unavailable." }, 503);
  } catch (error) { return studentProblem(error, "reporting.students"); }
}
