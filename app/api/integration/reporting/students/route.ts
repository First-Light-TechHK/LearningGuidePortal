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
    const period = Number(raw) as ReportingPeriod;
    const now = new Date();
    const [accounts, visits] = await Promise.allSettled([
      (async () => {
        // The local seeded product aggregate must never count as real registrations.
        if (!persistenceEnabled() || !await pathExists(path.join(systemRoot(), "learning_guide", "product.json"))) {
          throw new Error("Registration data unavailable");
        }
        return registrationReport((await readProductData()).users, period, now);
      })(),
      visitorSummary(period, undefined, now),
    ]);
    const registrations = accounts.status === "fulfilled" ? accounts.value : null;
    const visitors = visits.status === "fulfilled" ? visits.value : null;
    if (!registrations && !visitors) {
      return studentJson({ code: "students_unavailable", message: "Student data is unavailable." }, 503);
    }
    const window = registrations ?? registrationReport([], period, now);
    return studentJson({
      ...window,
      newRegistrations: registrations?.newRegistrations ?? null,
      totalRegisteredStudents: registrations?.totalRegisteredStudents ?? null,
      coverageStartDate: visitors?.coverageStartDate ?? null,
      uniqueVisitors: visitors?.uniqueVisitors ?? null,
      daily: window.daily.map((day, index) => ({
        ...day,
        registrations: registrations?.daily[index].registrations ?? null,
        visitors: visitors?.daily[index].visitors ?? null,
      })),
    });
  } catch (error) { return studentProblem(error, "reporting.students"); }
}
