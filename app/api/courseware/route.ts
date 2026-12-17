import { NextResponse } from "next/server";
import { coursewareState } from "@/contracts/courseware";
import { requestOriginMatches } from "@/services/adminHost";
import { coursewareAccess, coursewareAvailability, coursewareFrameUrl, getOwnedCoursewareCard, publishedCourseware } from "@/services/courseware";
import { currentProductUserFromRequest } from "@/services/productAuth";
import { saveCoursewareState } from "@/services/productStore";

function unavailable(status: number, code = "COURSEWARE_UNAVAILABLE") {
  return NextResponse.json({ ok: false, code, error: "Courseware is unavailable." }, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: Request) {
  const user = await currentProductUserFromRequest(request);
  if (!user) return unavailable(401);
  const query = new URL(request.url).searchParams;
  const courseId = query.get("courseId") ?? "";
  const lessonId = query.get("lessonId") ?? "";
  const course = await coursewareAccess(user.id, courseId, lessonId);
  if (!course) return unavailable(403);
  try {
    const instanceId = query.get("instanceId");
    const reference = instanceId
      ? (await getOwnedCoursewareCard(user.id, course.id, lessonId, query.get("conversationId") ?? "", instanceId))?.reference
      : (await publishedCourseware(course.slug, lessonId, request.signal)).find((item) => item.id === query.get("referenceId") && item.releaseId === query.get("releaseId"));
    if (!reference) return unavailable(404);
    if (instanceId) {
      const availability = await coursewareAvailability(course.slug, lessonId, reference, request.signal);
      if (availability.status !== 200) return unavailable(availability.status, availability.code);
    }
    const url = coursewareFrameUrl(user.id, course.id, lessonId, reference);
    return url ? NextResponse.json({ ok: true, url }, { headers: { "Cache-Control": "private, no-store" } }) : unavailable(503);
  } catch {
    return unavailable(503);
  }
}

export async function PUT(request: Request) {
  if (!requestOriginMatches(request)) return unavailable(403);
  const user = await currentProductUserFromRequest(request);
  if (!user) return unavailable(401);
  const body = await request.text();
  if (body.length > 16000) return unavailable(413);
  let value: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return unavailable(400);
    value = parsed as Record<string, unknown>;
  } catch {
    return unavailable(400);
  }
  const { courseId, lessonId, conversationId, instanceId, state } = value;
  if (typeof courseId !== "string" || typeof lessonId !== "string" || typeof conversationId !== "string" || typeof instanceId !== "string") return unavailable(400);
  const course = await coursewareAccess(user.id, courseId, lessonId);
  if (!course) return unavailable(403);
  const card = await getOwnedCoursewareCard(user.id, course.id, lessonId, conversationId, instanceId);
  const validated = card && coursewareState(card.reference, state);
  if (!validated) return unavailable(404);
  const saved = await saveCoursewareState(user.id, course.id, lessonId, conversationId, instanceId, validated);
  return saved ? NextResponse.json({ ok: true }) : unavailable(409);
}
