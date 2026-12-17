import { REPORTING_DAY_MS, reportingWindow, type ReportingPeriod } from "./window";

type User = { id: string; role?: string; status: string; createdAt: string; mergedIntoUserId?: string };
/** Completed Hong Kong days and a separate count for today through now. */
export function registrationReport(users: User[], period: ReportingPeriod, now = new Date()) {
  const asOf = now.getTime();
  const { start, todayStart, startDate, endDate, timeZone, todayDate, dates } = reportingWindow(period, now);
  const daily = dates.map(date => ({ date, visitors: null, registrations: 0, paying: null }));
  let totalRegisteredStudents = 0;
  let newRegistrations = 0;
  let todayRegistrations = 0;
  const seen = new Set<string>();
  for (const user of users) {
    if ((user.role ?? "student") !== "student" || user.mergedIntoUserId || seen.has(user.id)) continue;
    seen.add(user.id);
    const created = Date.parse(user.createdAt);
    if (!Number.isFinite(created)) throw new Error("Invalid student registration timestamp");
    if (created < todayStart) totalRegisteredStudents++;
    else if (created <= asOf) todayRegistrations++;
    if (created >= start && created < todayStart) {
      newRegistrations++;
      daily[Math.floor((created - start) / REPORTING_DAY_MS)].registrations++;
    }
  }
  return { period, startDate, endDate, timeZone, uniqueVisitors: null,
    todayDate, todayRegistrations, newRegistrations, newPayingStudents: null, totalRegisteredStudents, daily };
}
