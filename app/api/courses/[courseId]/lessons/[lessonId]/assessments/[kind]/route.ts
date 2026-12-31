import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { AssessmentError } from "@/contracts/lesson-assessment";
import { requireAssessmentUser } from "@/app/api/courses/[courseId]/assessmentUser";
import { assessmentOwner, readApplicationStatus, readAssessmentBundle, writeAssessment } from "@/services/lessonAssessmentService";
type Context = { params: Promise<{ courseId: string; lessonId: string; kind: string }> };
async function respond(request: Request, context: Context, write: boolean) {
  const requestId = randomUUID(), headers = new Headers({ "Cache-Control": "private, no-store", Vary: "Cookie" });
  try {
    const user = await requireAssessmentUser(request);
    headers.set("x-assessment-owner", assessmentOwner(user.id, request.headers.get("x-assessment-owner")));
    const { courseId, lessonId, kind } = await context.params;
    if (kind !== "knowledge" && kind !== "application") throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
    let input: unknown;
    if (write) { try { input = await request.json(); } catch { throw new AssessmentError("ASSESSMENT_INVALID"); } }
    const locale = request.headers.get("x-learning-content-language") ?? undefined;
    const questionId = kind === "application" ? request.headers.get("x-application-question-id") ?? undefined : undefined;
    if (!write && kind === "application") {
      const params = new URL(request.url).searchParams;
      if (params.get("view") === "status") {
        const status = await readApplicationStatus(user.id, courseId, lessonId, locale, params, questionId);
        return NextResponse.json({ ok: true, status, requestId }, { headers });
      }
    }
    const result = write ? { data: await writeAssessment(user.id, courseId, lessonId, kind, input, locale, questionId) } : await readAssessmentBundle(user.id, courseId, lessonId, kind, locale, questionId);
    if (!write && request.headers.get("x-assessment-record-only") === "1")
      return NextResponse.json({ ok: true, data: result.data, ...("learningLanguage" in result && result.learningLanguage ? { learningLanguage: result.learningLanguage } : {}), requestId }, { headers });
    return NextResponse.json({ ok: true, ...result, requestId }, { headers });
  } catch (error) {
    const failure = error instanceof AssessmentError ? error : new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
    return NextResponse.json({ ok: false, code: failure.code, message: failure.code, requestId }, { status: failure.status, headers });
  }
}
export const GET = (request: Request, context: Context) => respond(request, context, false);
export const PUT = (request: Request, context: Context) => respond(request, context, true);
