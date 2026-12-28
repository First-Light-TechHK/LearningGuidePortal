import { NextResponse } from "next/server";
import { matchesExpectedUser } from "@/lib/expectedUser";
import { requestOriginMatches } from "@/services/adminHost";
import { currentProductUserFromRequest } from "@/services/productAuth";
import { saveTutorFeedbackPreference } from "@/services/productStore";
import { FeedbackProblem, submitTutorFeedback, tutorFeedbackAvailable } from "@/modules/tutor-feedback/service";

export const dynamic = "force-dynamic";

async function feedbackUser(request: Request) {
  const user = await currentProductUserFromRequest(request);
  if (user && !matchesExpectedUser(request, user.id)) {
    return NextResponse.json({ ok: false, code: "account_changed" }, { status: 403, headers: { "Cache-Control": "private, no-store" } });
  }
  return user;
}

export async function GET(request: Request) {
  const user = await feedbackUser(request);
  if (user instanceof Response) return user;
  return NextResponse.json({ enabled: user?.tutorFeedbackEnabled === true && tutorFeedbackAvailable() }, { headers: { "Cache-Control": "private, no-store" } });
}

export async function PATCH(request: Request) {
  if (!requestOriginMatches(request)) return NextResponse.json({ ok: false, code: "FEEDBACK_FORBIDDEN" }, { status: 403 });
  const user = await feedbackUser(request);
  if (user instanceof Response) return user;
  if (!user) return NextResponse.json({ ok: false, code: "SIGN_IN_REQUIRED" }, { status: 401 });
  const body = await request.json().catch(() => null);
  const enabled = body?.enabled;
  if (typeof enabled !== "boolean") return NextResponse.json({ ok: false, code: "INVALID_FEEDBACK_PREFERENCE" }, { status: 400 });
  if (enabled && !tutorFeedbackAvailable()) return NextResponse.json({ ok: false, code: "FEEDBACK_DISABLED" }, { status: 403 });
  try {
    if (!await saveTutorFeedbackPreference(user.id, enabled)) return NextResponse.json({ ok: false, code: "SIGN_IN_REQUIRED" }, { status: 401 });
    return NextResponse.json({ ok: true, enabled });
  } catch (error) {
    console.error("Tutor feedback preference save failed", error);
    return NextResponse.json({ ok: false, code: "FEEDBACK_UNAVAILABLE" }, { status: 503 });
  }
}

export async function POST(request: Request) {
  if (!requestOriginMatches(request)) return NextResponse.json({ ok: false, code: "FEEDBACK_FORBIDDEN" }, { status: 403 });
  const user = await feedbackUser(request);
  if (user instanceof Response) return user;
  if (!user) return NextResponse.json({ ok: false, code: "SIGN_IN_REQUIRED" }, { status: 401 });
  try {
    const raw: unknown = await request.json().catch(() => null);
    const result = await submitTutorFeedback(user.id, raw);
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof FeedbackProblem) return NextResponse.json({ ok: false, code: error.code }, { status: error.status });
    console.error("Tutor feedback submission failed", error);
    return NextResponse.json({ ok: false, code: "FEEDBACK_UNAVAILABLE" }, { status: 503 });
  }
}
