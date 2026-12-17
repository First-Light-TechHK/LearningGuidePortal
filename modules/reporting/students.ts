import { readReportFacts } from "@/repositories/reportingRepository";
import { visitorSummary, type Selection } from "./analytics";
import { orderRecordsAvailable } from "./orders";
import { registrationReport } from "./registrations";
import { reportingWindow } from "./window";

export async function studentSummary(selection: Selection, now = new Date()) {
  const period = typeof selection === "number" ? selection : selection.period;
  const [accounts, visits] = await Promise.allSettled([
    readReportFacts("users").then(users => registrationReport(users, period, now)),
    visitorSummary(selection, undefined, now),
  ]);
  const registrations = accounts.status === "fulfilled" ? accounts.value : null;
  const visitors = visits.status === "fulfilled" ? visits.value : null;
  if (!registrations && (!visitors || visitors.coverageStatus === "unavailable")) {
    return null;
  }
  const { startDate, endDate, timeZone, todayDate, dates } = reportingWindow(period, now);
  return {
    period, startDate, endDate, timeZone,
    uniqueVisitors: visitors?.uniqueVisitors ?? null,
    todayDate,
    todayRegistrations: registrations?.todayRegistrations ?? null,
    newRegistrations: registrations?.newRegistrations ?? null,
    newPayingStudents: null,
    totalRegisteredStudents: registrations?.totalRegisteredStudents ?? null,
    daily: dates.map((date, index) => ({
      date,
      visitors: visitors?.daily[index].visitors ?? null,
      registrations: registrations?.daily[index].registrations ?? null,
      paying: null,
    })),
    ordersAvailable: orderRecordsAvailable(),
    coverageStartDate: visitors?.coverageStartDate ?? null,
    coverageVerifiedThrough: visitors?.coverageVerifiedThrough ?? null,
    coverageStatus: visitors?.coverageStatus ?? "unavailable",
  };
}
