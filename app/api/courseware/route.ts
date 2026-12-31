import { NextResponse } from "next/server";
import { matchesExpectedUser } from "@/lib/expectedUser";
import { coursewareState } from "@/contracts/courseware";
import { requestOriginMatches } from "@/services/adminHost";
import { coursewareAccess, coursewareAvailability, coursewareFrameUrl, getOwnedCoursewareCard, publishedCourseware } from "@/services/courseware";
import { ConversationOverride } from "@/repositories/conversationRows";
import { currentProductUserFromRequest, learnerSessionToken } from "@/services/productAuth";
import { saveCoursewareState } from "@/services/productStore";

function unavailable(status: number, code = "COURSEWARE_UNAVAILABLE") {
  return NextResponse.json({ ok: false, code, error: "Courseware is unavailable." }, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: Request) {
  const user = await currentProductUserFromRequest(request);
  if (!user) return unavailable(401);
  if (!matchesExpectedUser(request, user.id)) return unavailable(403, "account_changed");
  const query = new URL(request.url).searchParams;
  const courseId = query.get("courseId") ?? "";
  const lessonId = query.get("lessonId") ?? "";
  const access = await coursewareAccess(user.id, courseId, lessonId, request.signal);
  if (access.status !== 200) return unavailable(access.status);
  const { course } = access;
  try {
    const instanceId = query.get("instanceId");
    const reference = instanceId
      ? (await getOwnedCoursewareCard(user.id, course.id, lessonId, query.get("conversationId") ?? "", instanceId))?.reference
      : (await publishedCourseware(course.slug, lessonId, request.signal, course)).find((item) => item.id === query.get("referenceId") && item.releaseId === query.get("releaseId"));
    if (!reference) return unavailable(404);
    if (instanceId) {
      const availability = await coursewareAvailability(course.slug, lessonId, reference, request.signal, course);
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
  if (!matchesExpectedUser(request, user.id)) return unavailable(403, "account_changed");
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
  const access = await coursewareAccess(user.id, courseId, lessonId, request.signal);
  if (access.status !== 200) return unavailable(access.status);
  const { course } = access;
  const card = await getOwnedCoursewareCard(user.id, course.id, lessonId, conversationId, instanceId);
  if (!card) return unavailable(404);
  const validated = coursewareState(card.reference, state);
  if (!validated) return unavailable(404);
  // A tab may have remained open across withdrawal. Do not hold a database
  // transaction while checking the original published reference.
  const availability = await coursewareAvailability(course.slug, lessonId, card.reference, request.signal, course);
  if (availability.status !== 200) return unavailable(availability.status, availability.code);
  const token = learnerSessionToken(request);
  if (!token) return unavailable(401);
  try {
    const saved = await saveCoursewareState(user.id, course.id, lessonId, conversationId, instanceId, validated,
      { token, verified: access.verified, reference: card.reference, signal: request.signal });
    return saved
      ? NextResponse.json({ ok: true }, { headers: { "Cache-Control": "private, no-store" } })
      : unavailable(409);
  } catch (error) {
    if (error instanceof ConversationOverride) return unavailable(503);
    throw error;
  }
}
