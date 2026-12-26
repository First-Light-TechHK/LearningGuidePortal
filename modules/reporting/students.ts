import { readReportFacts } from "@/repositories/reportingRepository";
import { AnalyticsFailure, selectedWindow, visitorSummary, type Selection } from "./analytics";
import { orderRecordsAvailable } from "./orders";
import { InvalidRegistrationData, registrationReport } from "./registrations";

export async function studentSummary(selection: Selection, now = new Date(), signal?: AbortSignal) {
  const { period, startDate, endDate, timeZone, todayDate, dates, live } = selectedWindow(selection, now);
  const [accounts, visits] = await Promise.allSettled([
    readReportFacts("users", undefined, signal).then(users => registrationReport(users, period, now, live?.window)),
    visitorSummary(selection, undefined, now, signal),
  ]);
  const registrations = accounts.status === "fulfilled" ? accounts.value : null;
  const visitors = visits.status === "fulfilled" ? visits.value : null;
  if (!registrations && (!visitors || visitors.coverageStatus === "unavailable")) {
    return null;
  }
  return {
    ...live, period, startDate, endDate, timeZone,
    registrationReason: accounts.status === "fulfilled" ? undefined
      : accounts.reason instanceof InvalidRegistrationData ? "REGISTRATION_INVALID_DATA" : "REGISTRATION_SOURCE_FAILED",
    coverageReason: visits.status === "fulfilled" ? visits.value.coverageReason
      : visits.reason instanceof AnalyticsFailure ? visits.reason.code : "ANALYTICS_QUERY_FAILED",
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
