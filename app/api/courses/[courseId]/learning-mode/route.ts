import { matchesExpectedUser } from "@/lib/expectedUser";
import { isLocale } from "@/lib/i18n/config";
import { NextResponse } from "next/server";
import { CourseLearningModeError, isCourseLearningMode, isCourseLearningModeContext } from "@/contracts/course-learning-mode";
import { currentProductUserFromRequest } from "@/services/productAuth";
import { requestOriginMatches } from "@/services/adminHost";
import { saveCourseLearningMode } from "@/services/productStore";

export async function PUT(request: Request, { params }: { params: Promise<{ courseId: string }> }) {
  if (!requestOriginMatches(request)) return NextResponse.json({ ok: false, code: "forbidden", message: "Request origin is not allowed." }, { status: 403 });
  // Reserve time for the response before the client's five-second deadline.
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(4500)]);
  const user = await currentProductUserFromRequest(request);
  if (!user) return NextResponse.json({ ok: false, code: "unauthorised", message: "Sign in is required." }, { status: 401 });
  if (!matchesExpectedUser(request, user.id)) return NextResponse.json({ ok: false, code: "account_changed", message: "The signed-in account has changed." }, { status: 403 });
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ ok: false, code: "invalid", message: "Choose a learning mode." }, { status: 400 }); }
  if (!body || typeof body !== "object" || !("mode" in body) || !isCourseLearningMode(body.mode)) {
    return NextResponse.json({ ok: false, code: "invalid", message: "Choose a learning mode." }, { status: 400 });
  }
  if ("lessonId" in body && (typeof body.lessonId !== "string" || !body.lessonId.trim() || body.lessonId.length > 200)) {
    return NextResponse.json({ ok: false, code: "invalid", message: "Choose a lesson." }, { status: 400 });
  }
  if ("accessContext" in body && !isCourseLearningModeContext(body.accessContext)) {
    return NextResponse.json({ ok: false, code: "invalid", message: "Choose a learning context." }, { status: 400 });
  }
  if ("intent" in body && (body.intent !== "entry" || !("lessonId" in body))) return NextResponse.json({ ok: false, code: "invalid", message: "Choose a lesson." }, { status: 400 });
  try {
    const language = request.headers.get("Content-Language");
    const { courseId } = await params;
    const data = await saveCourseLearningMode(user.id, courseId, body.mode, "lessonId" in body ? body.lessonId as string : undefined,
      "accessContext" in body && isCourseLearningModeContext(body.accessContext) ? body.accessContext : undefined,
      "intent" in body && body.intent === "entry" ? "entry" : undefined,
      language && isLocale(language) ? language : undefined,
      { signal, expected: user.courseLearningModeRevisions?.[courseId], expectedByLanguage: user.courseLearningModeRevisionsByLanguage?.[courseId] });
    return NextResponse.json({ ok: true, code: "saved", message: "Learning mode saved.", data });
  } catch (error) {
    if (error instanceof CourseLearningModeError) return NextResponse.json({ ok: false, code: error.code, message: error.message }, { status: { invalid: 400, notFound: 404, unauthorised: 401, access_changed: 409, request_expired: 408, stale_mode: 409 }[error.code] });
    return NextResponse.json({ ok: false, code: "failed", message: "Learning mode could not be saved." }, { status: 500 });
  }
}
