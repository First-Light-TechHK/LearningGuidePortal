import { StudentProblem } from "@/contracts/student-management";
import { orderCurrency, orderSummary } from "@/modules/reporting/orders";
import type { ReportingPeriod } from "@/modules/reporting/window";
import { requireStudentIntegration, studentJson, studentProblem } from "@/modules/student-management/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    requireStudentIntegration(request);
    const params = new URL(request.url).searchParams;
    const period = params.get("period") ?? "7";
    if (!["1", "7", "30"].includes(period) || params.getAll("period").length > 1)
      throw new StudentProblem("validation_failed", "period must be 1, 7 or 30", "period");
    if ((params.get("currency") ?? orderCurrency).toUpperCase() !== orderCurrency || params.getAll("currency").length > 1)
      throw new StudentProblem("validation_failed", "Unsupported order currency", "currency");
    const window = params.get("window");
    if (window !== null && (window !== "through-today" || period !== "1" || params.getAll("window").length > 1))
      throw new StudentProblem("validation_failed", "Today requires period=1 and window=through-today", "window");
    if (window !== null && params.has("coverage"))
      throw new StudentProblem("validation_failed", "Order windows do not accept visitor coverage", "coverage");
    try {
      const selection = window === null ? (Number(period) as ReportingPeriod) : "today";
      return studentJson(await orderSummary(selection, request.signal));
    } catch {
      return studentJson({ code: "orders_unavailable", message: "Order reporting is unavailable." }, 503);
    }
  } catch (error) { return studentProblem(error, "reporting.orders"); }
}
