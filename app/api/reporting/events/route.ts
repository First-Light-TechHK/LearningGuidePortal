import { createHash } from "node:crypto";
import { analyticsConfigured, parseEvent, isReportingUuid } from "@/modules/reporting/events";
import { currentPersistedUserFromRequest, currentProductUserFromRequest } from "@/services/productAuth";
import { isAdminHost, requestOriginMatches } from "@/services/adminHost";
import { adminCatalogueEnabled } from "@/services/adminCatalogue";
import { findVisibleCourse, readLearnerCourse, readPersistedProductSnapshot } from "@/services/productStore";
import { reportingCourseReference } from "@/modules/reporting/courseReference";
import { insertReportingEvent } from "@/repositories/reportingEventsRepository";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };
const consented = (request: Request) => /(?:^|;\s*)lg_analytics_consent=optional(?:;|$)/.test(request.headers.get("cookie") || "");
const reportingDay = () => new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
// A per-opening comparison value, never a credential or a replacement for
// rechecking the authenticated viewer and the published course on every POST.
function context(id: string, day: string, userId?: string) {
  return createHash("sha256").update(JSON.stringify([id, day, userId])).digest("hex");
}

export async function GET(request: Request) {
  const enabled = analyticsConfigured();
  const id = request.headers.get("x-reporting-event");
  if (!enabled || !isReportingUuid(id)) return Response.json({ enabled }, { headers: noStore });
  if (isAdminHost(request) || !consented(request)) return new Response(null, { status: 403, headers: noStore });
  const day = reportingDay();
  try {
    const viewer = await currentPersistedUserFromRequest(request);
    return Response.json({ enabled }, { headers: { ...noStore, "x-reporting-context": context(id, day, viewer?.id) } });
  } catch {
    return new Response(null, { status: 503, headers: noStore });
  }
}
export async function POST(request: Request) {
  if (!analyticsConfigured()) return new Response(null, { status: 503, headers: noStore });
  if (isAdminHost(request) || !requestOriginMatches(request) || !consented(request)) return new Response(null, { status: 403, headers: noStore });
  const agent = request.headers.get("user-agent") || "";
  if (!agent || /bot|crawler|spider|headless|preview|slurp|facebookexternalhit/i.test(agent)) return new Response(null, { status: 204, headers: noStore });
  try {
    const day = reportingDay();
    const raw = await request.text();
    if (raw.length > 1024) return new Response(null, { status: 400, headers: noStore });
    let event: ReturnType<typeof parseEvent>;
    try {
      event = parseEvent(JSON.parse(raw));
    } catch {
      return new Response(null, { status: 400, headers: noStore });
    }
    let snapshot: ReturnType<typeof readPersistedProductSnapshot> | undefined;
    const readData = () => snapshot ??= readPersistedProductSnapshot();
    // An impression resolves course visibility from the same snapshot as the
    // viewer. Lesson access has its own authoritative publication/grant read.
    const user = event.type === "course"
      ? await currentProductUserFromRequest(request, false, readData)
      : await currentPersistedUserFromRequest(request);
    const expected = request.headers.get("x-reporting-context");
    if (expected !== null && expected !== context(event.id, day, user?.id)) return new Response(null, { status: 409, headers: noStore });
    const excluded = new Set((process.env.REPORTING_EXCLUDED_STUDENT_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
    if (user && (user.role !== "student" || excluded.has(user.id))) return new Response(null, { status: 204, headers: noStore });
    let courseId = event.courseId;
    if (courseId) {
      const reference = await reportingCourseReference(event, async id => {
        if (event.type === "lesson") return readLearnerCourse(id, user?.id, request.signal);
        // Impressions need identity only. Never seed or refresh the store for them.
        const data = await readData();
        const admin = adminCatalogueEnabled();
        const course = findVisibleCourse(data.courses, id, admin);
        if (course) return { status: "available", course, entitled: false };
        return { status: admin && data.adminCatalogueSnapshot?.completeness === "partial" ? "unavailable" : "missing" };
      });
      if (reference.status !== 200) return new Response(null, { status: reference.status, headers: noStore });
      courseId = reference.courseId;
    }
    const saved = await insertReportingEvent({ ...event, courseId }, user?.id ?? null, day);
    return new Response(null, { status: saved.rows[0]?.valid ? 204 : 409, headers: noStore });
  } catch (error) {
    console.error(JSON.stringify({ type: "reporting", event: "ingestion_failed", error: error instanceof Error ? error.name : "unknown" }));
    return new Response(null, { status: 503, headers: noStore });
  }
}
