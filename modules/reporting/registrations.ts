import { REPORTING_DAY_MS, reportingWindow, type ReportingPeriod, type ReportingWindowMode } from "./window";

type User = { id: string; role?: string; status: string; createdAt: string; mergedIntoUserId?: string };
export class InvalidRegistrationData extends Error {}

/** Today's KPI is a slice of the live total, not an extra day to add to it. */
export function registrationReport(users: User[], period: ReportingPeriod, now = new Date(), mode: ReportingWindowMode = "completed") {
  const asOf = now.getTime();
  const { start, todayStart, startDate, endDate, timeZone, todayDate, dates } = reportingWindow(period, now, mode);
  const daily = dates.map(date => ({ date, visitors: null, registrations: 0, paying: null }));
  let totalRegisteredStudents = 0;
  let newRegistrations = 0;
  let todayRegistrations = 0;
  const seen = new Set<string>();
  for (const user of users) {
    if ((user.role ?? "student") !== "student" || user.mergedIntoUserId || seen.has(user.id)) continue;
    seen.add(user.id);
    const created = Date.parse(user.createdAt);
    if (!Number.isFinite(created)) throw new InvalidRegistrationData("Invalid student registration timestamp");
    if (created > asOf) continue;
    if (created >= todayStart) {
      todayRegistrations++;
      if (mode === "completed") continue;
    }
    totalRegisteredStudents++;
    if (created >= start) {
      newRegistrations++;
      daily[Math.floor((created - start) / REPORTING_DAY_MS)].registrations++;
    }
  }
  return { period, startDate, endDate, timeZone, uniqueVisitors: null,
    todayDate, todayRegistrations, newRegistrations, newPayingStudents: null, totalRegisteredStudents, daily };
}
