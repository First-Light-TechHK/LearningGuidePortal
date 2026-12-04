import path from "node:path";
import { pathExists, systemRoot } from "@/services/fileStore";
import { StudentProblem } from "@/contracts/student-management";
import { requireStudentIntegration, studentJson, studentProblem } from "@/modules/student-management/http";
import { visitorSummary } from "@/modules/reporting/analytics";
import { registrationReport, type ReportingPeriod } from "@/modules/reporting/registrations";
import { persistenceEnabled } from "@/services/persistence/config";
import { readProductData } from "@/services/productStore";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    requireStudentIntegration(request);
    const raw = new URL(request.url).searchParams.get("period") ?? "7";
    if (!["1", "7", "30"].includes(raw)) throw new StudentProblem("validation_failed", "period must be 1, 7 or 30", "period");
    // Local default data can be seeded; it is not a production reporting source.
    if (!persistenceEnabled() || !await pathExists(path.join(systemRoot(), "learning_guide", "product.json"))) return studentJson({ code: "students_unavailable", message: "Student data is unavailable." }, 503);
    const data = await readProductData();
    const report = registrationReport(data.users, Number(raw) as ReportingPeriod);
    try {
      const visitors = await visitorSummary(Number(raw) as ReportingPeriod);
      return studentJson({ ...report, coverageStartDate: visitors.coverageStartDate, uniqueVisitors: visitors.uniqueVisitors,
        daily: report.daily.map((item, index) => ({ ...item, visitors: visitors.daily[index].visitors })) });
    } catch {
      return studentJson({ ...report, coverageStartDate: null });
    }
  } catch (error) { return studentProblem(error, "reporting.students"); }
}
