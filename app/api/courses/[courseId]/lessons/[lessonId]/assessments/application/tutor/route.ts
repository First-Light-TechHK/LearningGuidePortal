import { NextResponse } from "next/server";
import { KsTutorError } from "@/services/ksTutorClient";
import { randomUUID } from "node:crypto";
import { requireAssessmentUser } from "@/app/api/courses/[courseId]/assessmentUser";
import { requestOriginMatches } from "@/services/adminHost";
import { AssessmentError } from "@/contracts/lesson-assessment";
import { applicationTutor, readApplicationTutor } from "@/services/applicationTutorService";
import { tutorStreamType } from "@/lib/applicationTutorStream";
import { showAssessmentRequestReference } from "@/services/runtimeConfig";

function streamTutor(run: (emit: (delta: string) => void) => ReturnType<typeof applicationTutor>, headers: HeadersInit) {
  // Keep HTTP errors (especially a stale version's 409) until the first visible text.
  return new Promise<Response>((resolve, reject) => {
    let output: ReadableStreamDefaultController<Uint8Array>;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { output = controller; },
      cancel() { cancelled = true; },
    });
    const response = new Response(body, { headers });
    response.headers.set("Content-Type", tutorStreamType + "; charset=utf-8");
    response.headers.set("Cache-Control", "private, no-store, no-transform");
    response.headers.set("X-Accel-Buffering", "no");
    const encoder = new TextEncoder();
    const write = (event: object) => {
      if (cancelled) return;
      output.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      resolve(response);
    };
    void run(delta => write({ delta })).then(data => {
      write({ done: true, data });
      if (!cancelled) output.close();
    }).catch(error => {
      if (!cancelled) output.error(error);
      reject(error);
    });
  });
}

type Context = { params: Promise<{ courseId: string; lessonId: string }> };

export async function GET(request: Request, context: Context) {
  const requestId = randomUUID(), headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
  try {
    const user = await requireAssessmentUser(request);
    const { courseId, lessonId } = await context.params;
    const snapshot = await readApplicationTutor(user.id, courseId, lessonId, new URL(request.url).searchParams);
    return NextResponse.json({ ok: true, ...snapshot, requestId }, { headers });
  } catch (error) {
    const failure = error instanceof AssessmentError ? error : new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
    return NextResponse.json({ ok: false, code: failure.code, requestId }, { status: failure.status, headers });
  }
}

export async function POST(request: Request, context: Context) {
  const requestId = randomUUID(), headers = { "Cache-Control": "private, no-store", Vary: "Cookie, Accept" };
  try {
    if (!requestOriginMatches(request)) throw new AssessmentError("ASSESSMENT_FORBIDDEN", 403);
    const user = await requireAssessmentUser(request);
    let value: unknown;
    try { value = await request.json(); } catch { throw new AssessmentError("ASSESSMENT_INVALID"); }
    const { courseId, lessonId } = await context.params;
    if (value && typeof value === "object") (value as Record<string, unknown>).questionId = new URL(request.url).searchParams.get("questionId") ?? undefined;
    if (request.headers.get("Accept") === tutorStreamType) {
      return await streamTutor(emit => applicationTutor(user.id, courseId, lessonId, value, requestId, emit), headers);
    }
    const data = await applicationTutor(user.id, courseId, lessonId, value, requestId);
    return NextResponse.json({ ok: true, data, requestId }, { headers });
  } catch (error) {
    if (error instanceof KsTutorError && error.status === 429) {
      const { code, retryAfterMs } = error;
      const retryHeaders = new Headers(headers);
      if (retryAfterMs) retryHeaders.set("Retry-After", String(Math.ceil(retryAfterMs / 1000)));
      return NextResponse.json({ ok: false, code, retryAfterMs, requestId }, { status: 429, headers: retryHeaders });
    }
    const failure = error instanceof AssessmentError ? error : new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
    console.warn(JSON.stringify({ event: "application_tutor_failed", requestId, code: failure.code, status: failure.status }));
    return NextResponse.json({
      ok: false, code: failure.code, requestId,
      ...(failure.reason ? { reason: failure.reason } : {}),
      ...(showAssessmentRequestReference(request) ? { showRequestReference: true } : {}),
    }, { status: failure.status, headers });
  }
}
