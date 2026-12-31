import { NextResponse } from "next/server";
import { randomUUID } from "node:crypto";
import { requireAssessmentUser } from "@/app/api/courses/[courseId]/assessmentUser";
import { requestOriginMatches } from "@/services/adminHost";
import { AssessmentError } from "@/contracts/lesson-assessment";
import { submitApplicationAssessment } from "@/services/applicationAssessmentService";
import { assessmentOwner } from "@/services/lessonAssessmentService";
import { showAssessmentRequestReference } from "@/services/runtimeConfig";

export async function POST(request: Request, context: { params: Promise<{ courseId: string; lessonId: string }> }) {
  const requestId = randomUUID(), headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
  try {
    if (!requestOriginMatches(request)) throw new AssessmentError("ASSESSMENT_FORBIDDEN", 403);
    const user = await requireAssessmentUser(request);
    assessmentOwner(user.id, request.headers.get("x-assessment-owner"));
    let value: unknown;
    try { value = await request.json(); } catch { throw new AssessmentError("ASSESSMENT_INVALID"); }
    const { courseId, lessonId } = await context.params;
    const data = await submitApplicationAssessment(user.id, courseId, lessonId, value, requestId);
    return NextResponse.json({ ok: true, data, requestId }, { headers, status: data.evaluation?.progress && data.evaluation.status === "pending" ? 202 : 200 });
  } catch (error) {
    const failure = error instanceof AssessmentError ? error : new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
    console.warn(JSON.stringify({ event: "assessment_request_failed", requestId, code: failure.code, status: failure.status }));
    return NextResponse.json({
      ok: false, code: failure.code, requestId, retryAfterMs: failure.retryAfterMs,
      ...(failure.reason ? { reason: failure.reason } : {}),
      ...(showAssessmentRequestReference(request) ? { showRequestReference: true } : {}),
    }, { status: failure.status, headers: failure.retryAfterMs
      ? { ...headers, "Retry-After": String(Math.ceil(failure.retryAfterMs / 1000)) } : headers });
  }
}
