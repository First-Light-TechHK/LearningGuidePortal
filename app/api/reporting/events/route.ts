import { analyticsConfigured, parseEvent, stableCourseId, validCourseReference } from "@/modules/reporting/events";
import { currentProductUserFromRequest } from "@/services/productAuth";
import { isAdminHost, requestOriginMatches } from "@/services/adminHost";
import { findVisibleCourse, readPersistedProductSnapshot } from "@/services/productStore";
import { adminCatalogueEnabled } from "@/services/adminCatalogue";
import { query } from "@/services/persistence/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };
export async function GET() {
  return Response.json({ enabled: analyticsConfigured() }, { headers: noStore });
}
export async function POST(request: Request) {
  if (!analyticsConfigured()) return new Response(null, { status: 503, headers: noStore });
  if (isAdminHost(request) || !requestOriginMatches(request) || !/(?:^|;\s*)lg_analytics_consent=optional(?:;|$)/.test(request.headers.get("cookie") || "")) return new Response(null, { status: 403, headers: noStore });
  const agent = request.headers.get("user-agent") || "";
  if (!agent || /bot|crawler|spider|headless|preview|slurp|facebookexternalhit/i.test(agent)) return new Response(null, { status: 204, headers: noStore });
  try {
    const raw = await request.text();
    if (raw.length > 1024) return new Response(null, { status: 400, headers: noStore });
    const event = parseEvent(JSON.parse(raw));
    let snapshot: ReturnType<typeof readPersistedProductSnapshot> | undefined;
    const readData = () => snapshot ??= readPersistedProductSnapshot();
    const user = await currentProductUserFromRequest(request, false, readData);
    const excluded = new Set((process.env.REPORTING_EXCLUDED_STUDENT_IDS || "").split(",").map(x => x.trim()).filter(Boolean));
    if (user && (user.role !== "student" || excluded.has(user.id))) return new Response(null, { status: 204, headers: noStore });
    let courseId = event.courseId;
    if (courseId) {
      const data = await readData();
      const course = findVisibleCourse(data.courses, courseId, adminCatalogueEnabled());
      if (!validCourseReference(event, course)) return new Response(null, { status: 400, headers: noStore });
      courseId = stableCourseId(course!);
    }
    await query("INSERT INTO reporting_page_events (event_id, visitor_id, event_type, course_id, lesson_id, student_id) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (event_id) DO NOTHING", [event.id, event.visitorId, event.type, courseId, event.lessonId, user?.id ?? null]);
    return new Response(null, { status: 204, headers: noStore });
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof Error && /^(invalid |missing )/.test(error.message)) return new Response(null, { status: 400, headers: noStore });
    console.error(JSON.stringify({ type: "reporting", event: "ingestion_failed", error: error instanceof Error ? error.name : "unknown" }));
    return new Response(null, { status: 503, headers: noStore });
  }
}
