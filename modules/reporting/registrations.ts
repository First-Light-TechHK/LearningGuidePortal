type User = { id: string; role?: string; status: string; createdAt: string; mergedIntoUserId?: string };
export type ReportingPeriod = 1 | 7 | 30;
const DAY = 86400000;
const HK_OFFSET = 8 * 3600000;

/** Completed Hong Kong days and a separate count for today through now. */
export function registrationReport(users: User[], period: ReportingPeriod, now = new Date()) {
  const asOf = now.getTime();
  const end = Math.floor((asOf + HK_OFFSET) / DAY) * DAY - HK_OFFSET;
  const start = end - period * DAY;
  const date = (instant: number) => new Date(instant + HK_OFFSET).toISOString().slice(0, 10);
  const daily = Array.from({ length: period }, (_, i) => ({ date: date(start + i * DAY), visitors: null, registrations: 0, paying: null }));
  let totalRegisteredStudents = 0;
  let newRegistrations = 0;
  let todayRegistrations = 0;
  const seen = new Set<string>();
  for (const user of users) {
    if ((user.role ?? "student") !== "student" || user.mergedIntoUserId || seen.has(user.id)) continue;
    seen.add(user.id);
    const created = Date.parse(user.createdAt);
    if (!Number.isFinite(created)) throw new Error("Invalid student registration timestamp");
    if (created < end) totalRegisteredStudents++;
    else if (created <= asOf) todayRegistrations++;
    if (created >= start && created < end) {
      newRegistrations++;
      daily[Math.floor((created - start) / DAY)].registrations++;
    }
  }
  return { period, startDate: date(start), endDate: date(end - DAY), timeZone: "Asia/Hong_Kong", uniqueVisitors: null,
    todayDate: date(end), todayRegistrations, newRegistrations, newPayingStudents: null, totalRegisteredStudents, daily };
}
