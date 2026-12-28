import { matchesExpectedUser } from "@/lib/expectedUser";
import { NextResponse } from "next/server";
import { studyEventHttpStatus } from "@/lib/studyEventHttpStatus";
import { currentProductUser } from "@/services/productAuth";
import { recordStudyEvent } from "@/services/productStore";
import { studyTarget, type StudyProgressInput } from "@/contracts/knowledge-progress";

export async function POST(request: Request) {
  const user = await currentProductUser(request);
  if (!user) return NextResponse.json({ ok: false, error: "Sign in is required." }, { status: 401 });
  if (!matchesExpectedUser(request, user.id)) return NextResponse.json({ ok: false, error: "account_changed" }, { status: 403 });
  try {
    const body = await request.json() as StudyProgressInput;
    if (!body.courseId || !body.lessonId || !body.event || !body.clientEventId) return NextResponse.json({ ok: false, error: "Course, lesson, event and client event id are required." }, { status: 400 });
    const record = await recordStudyEvent({
      userId: user.id, ...studyTarget(body), event: body.event, completeLesson: body.completeLesson,
      seconds: body.seconds || 0, clientEventId: body.clientEventId,
    });
    return NextResponse.json({ ok: true, record });
  } catch (error) {
    return NextResponse.json({ ok: false, error: error instanceof Error ? error.message : "Study event failed." }, { status: studyEventHttpStatus(error) });
  }
}
