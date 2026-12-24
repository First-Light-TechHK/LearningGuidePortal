import { createHash, randomUUID } from "node:crypto";
import { AssessmentError, type SavedAssessment } from "@/contracts/lesson-assessment";
import { readTutorSession, saveLessonAssessment } from "@/repositories/lessonAssessmentRepository";
import { assessmentContext, readAssessment } from "./lessonAssessmentService";
import { askApplicationTutor, tutorCourseRef, type ApplicationTutorReply } from "./ksTutorClient";
import { lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { lessonSlots } from "@/lib/courseSyllabus";

type Exchange = ApplicationTutorReply & { message: string; sentAt?: string; receivedAt?: string };
type SessionRecord = SavedAssessment & {
  tutorSession: { recoveredAt?: string; turns: Exchange[]; seen: string[]; events: { id: string; hash: string }[] };
};

export function publicTutor(record: SessionRecord) {
  const turns = record.tutorSession.turns;
  const last = turns.at(-1);
  const finished = !!last?.state?.session?.learning || !!last && (last.status === "completed" && !!last.completion ||
    (!last.status && !last.state && !!last.completed?.length));
  const status = finished ? "completed" : last?.state ? "active" : "unavailable";
  return { version: record.version, finished, status, paused: last?.state?.session?.paused === true,
    ...(last?.state?.retryable && last.message && turns.length > 1 && !finished && { retryable: true }),
    turns: turns.map(({ message, text, sentAt, receivedAt }) => ({ message, text, sentAt, receivedAt })) };
}

// Coalesce duplicate deliveries while a retry is in flight. The repository version
// and event checks below remain authoritative across processes and after reload.
const pendingRetries = new Map<string, Promise<ReturnType<typeof publicTutor>>>();

export async function applicationTutor(userId: string, courseId: string, lessonId: string, value: unknown, requestId: string, onDelta?: (delta: string) => void) {
  const execute = () => runApplicationTutor(userId, courseId, lessonId, value, requestId, onDelta);
  if ((value as { action?: unknown } | null)?.action !== "retry") return execute();
  const key = createHash("sha256").update(JSON.stringify([userId, courseId, lessonId, value])).digest("hex");
  const pending = pendingRetries.get(key);
  if (pending) return pending;
  const request = execute().finally(() => pendingRetries.delete(key));
  pendingRetries.set(key, request);
  return request;
}

async function runApplicationTutor(userId: string, courseId: string, lessonId: string, value: unknown, requestId: string, onDelta?: (delta: string) => void) {
  if (!value || typeof value !== "object") throw new AssessmentError("ASSESSMENT_INVALID");
  const { evaluationId, action, message, eventId, version, locale } = value as Record<string, unknown>;
  if (typeof evaluationId !== "string" || typeof action !== "string" || !["start","send","undo","regenerate","retry"].includes(action)
    || (locale !== "en-GB" && locale !== "zh-CN") || typeof eventId !== "string" || !/^[a-f\d-]{36}$/i.test(eventId)
    || !Number.isSafeInteger(version) || (action === "send" && (typeof message !== "string" || !message.trim() || message.length > 4000)))
    throw new AssessmentError("ASSESSMENT_INVALID");
  const { course } = await assessmentContext(userId, courseId);
  const questionId = (value as { questionId?: unknown }).questionId;
  if (questionId !== undefined && (typeof questionId !== "string" || !questionId)) throw new AssessmentError("ASSESSMENT_INVALID");
  const sourceLesson = lessonSlots(course).find(item => item?.id === lessonId);
  if (!sourceLesson) throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  const effectiveLanguage = lessonEffectiveLanguage(course, sourceLesson, locale);
  const assessment = await readAssessment(userId, course.id, lessonId, "application", locale, questionId);
  const evaluation = assessment?.evaluation;
  if (!evaluation?.result || evaluation.status !== "done" || evaluation.id !== evaluationId ||
    !evaluation.questionParagraphs?.length || evaluation.releaseId === undefined ||
    (!evaluation.releaseId && !evaluation.courseSource)) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const pin = evaluation.courseSource;
  const ref = tutorCourseRef(course);
  if (pin && (pin.courseId !== ref.key || ref.source !== "commerce" || pin.lessonId !== lessonId || !evaluation.result.bindingId ||
      (pin.applicationQuestionId === "legacy" ? undefined : pin.applicationQuestionId) !== (questionId === "legacy" ? undefined : questionId)))
    throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const key = JSON.stringify(["application-tutor", lessonId, evaluationId]);
  const existing = await readTutorSession(userId, course.id, key) as SessionRecord | undefined;
  const { turns = [], seen = [], events = [] } = existing?.tutorSession ?? {};
  const { feedback, bindingId, yourAnswer: answer } = evaluation.result;
  const legacyOpening = turns.length === 1 && !turns[0].message && !turns[0].state &&
    !turns[0].completion && !turns[0].completed?.length && !turns[0].status;
  const unresolved = feedback.overallBand !== "strong" || feedback.needsReview;
  const recover = action === "start" && legacyOpening && !!unresolved;
  const hash = createHash("sha256").update(JSON.stringify([action, message, version])).digest("hex");
  const event = events.find(item => item.id === eventId);
  if (event && event.hash !== hash) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  if (existing && !recover && (event || action === "start")) return publicTutor(existing);
  const expected = recover ? existing!.version : Number(version);
  if ((existing?.version ?? 0) !== expected || (!existing && action !== "start")) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const last = turns.at(-1);
  const completed = existing && publicTutor(existing).finished;
  if ((action === "send" && !last?.state && !completed) || (["undo", "regenerate"].includes(action) && turns.length < 2))
    throw new AssessmentError("ASSESSMENT_INVALID");
  const retry = action === "retry";
  if (retry && (!last?.state?.retryable || !last.message || !turns.at(-2)?.state || completed || message))
    throw new AssessmentError("ASSESSMENT_INVALID");
  if (action === "regenerate" && last?.state?.retryable) throw new AssessmentError("ASSESSMENT_INVALID");
  // A retry replays the saved input against its pre-turn state, never a browser-provided answer.
  const previousTurn = retry ? turns.at(-2) : last;
  const text = retry ? last!.message : action === "send" ? String(message).trim() : "";
  const sentAt = (retry && last?.sentAt) || new Date().toISOString();
  const next = recover ? [] : turns.slice();
  const exposed = new Set(seen);
  if (recover) exposed.add("*");
  if (action === "undo") {
    next.pop();
  } else {
    const previous = assessment?.submissions?.findLast(s => s.id !== evaluationId && s.result);
    const source = await readTutorSession(userId, course.id, lessonId, assessment?.contentLanguage, questionId === "legacy" ? undefined : questionId);
    if (source?.evaluation?.id !== evaluationId || source.evaluation.releaseId !== evaluation.releaseId ||
      source.evaluation.result?.bindingId !== bindingId) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
    const state = previousTurn?.state ?? (completed && last ? {
      key: "discussion", question: evaluation.questionParagraphs.join("\n\n"), prompted: false, returns: [],
      completed: last.completed ?? [], session: { version: 2 as const, learning: last.completion ?? "explained" as const, recap: last.text },
    } : undefined);
    const unified = !previousTurn || recover || !!state?.session;
    const reply: ApplicationTutorReply = await askApplicationTutor({
      ...(unified && {dialogueVersion: "socratic.v2"}),
      teachingVersion: "teaching.v1", teaching: source.teaching,
      ...(pin && { courseVersionId: pin.courseVersionId, lessonId, assessmentId: pin.assessmentId, applicationQuestionId: pin.applicationQuestionId }),
      contentLanguage: pin?.contentLanguage ?? assessment?.contentLanguage ?? effectiveLanguage,
      evaluationId, externalCourseId: course.slug, releaseId: evaluation.releaseId, bindingId,
      question: evaluation.questionParagraphs.join("\n\n"), answer,
      locale: effectiveLanguage, uiLocale: locale, userId, message: text, state, seen: [...exposed],
      assessment: feedback && ["application_feedback.v2","application_feedback.v3","application_feedback.v4"].includes(feedback.schemaVersion) ? feedback : undefined,
      discipline: pin ? pin.discipline : course.category === "Society" ? undefined : course.category,
      regenerate: action === "regenerate" ? last?.text : undefined,
      previousDifficulty: previous?.result && (pin || previous.result.releaseId === evaluation.releaseId) && !!bindingId &&
        previous.result.bindingId === bindingId
        ? previous.result.feedback.dimensions?.filter(d => d.process !== "correct").map(d => d.name).join(", ").slice(0, 2000) : undefined,
    }, requestId, ref, onDelta);
    if (action === "start" && reply.status === "completed" && (unresolved || !feedback?.dimensions?.length))
      throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
    if (reply.status === "completed" && reply.completion && unified) {
      const learning = reply.completion === "explained" ? "explained" : reply.completed?.some(step => step.outcome === "prompted") ? "prompted" : "demonstrated";
      reply.status = "active";
      reply.state = { key:"discussion", view:reply.view, question:evaluation.questionParagraphs.join("\n\n"), prompted:false, returns:[],
        completed: reply.completed ?? [], session:{version:2, learning, recap:reply.text, anchor:state?.session?.anchor, asked:state?.session?.asked, generatedAsked:state?.session?.generatedAsked} };
    }
    const receivedAt = new Date().toISOString();
    if (action === "regenerate" && last) next[next.length - 1] = {
      ...last, text: reply.text, receivedAt,
      state: reply.text === last.text ? last.state :
        last.state?.prompted ? { ...last.state, hint: reply.text } :
        last.state && reply.state?.key === last.state.key && !reply.state.prompted
          ? { ...last.state, question: reply.state.question, asked: reply.state.asked ?? last.state.asked } : last.state,
    };
    else {
      if (retry) next.pop();
      if (!reply.state?.retryable && !reply.presentationOnly && previousTurn?.state && (reply.state?.prompted || previousTurn.state.prompted || reply.state?.session?.support)) exposed.add(previousTurn.state.key);
      for (const step of reply.state?.completed ?? reply.completed ?? []) {
        if (step.outcome === "explained" || step.outcome === "prompted") exposed.add(step.key);
      }
      next.push({ ...reply, message: text, sentAt, receivedAt });
    }
  }
  const record: SessionRecord = {
    lessonId: key, version: expected + 1, kind: "application", updatedAt: new Date().toISOString(), completedAt: null,
    attempt: { kind: "application", answer: "", phase: "submitted" },
    tutorSession: { recoveredAt: recover ? sentAt : existing?.tutorSession.recoveredAt, turns: next, seen: [...exposed], events: [...events, { id: eventId, hash }] },
  };
  if ((await readAssessment(userId, course.id, lessonId, "application", locale, questionId))?.evaluation?.id !== evaluationId)
    throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  try {
    const saved = await saveLessonAssessment(userId, course.id, key, "application", expected, randomUUID(), hash, record);
    if (recover) console.info(JSON.stringify({event:"assessment_tutor_recovered",requestId,evaluationId,version:saved.version}));
    return publicTutor(saved as SessionRecord);
  } catch (error) {
    if (!(error instanceof AssessmentError && error.status === 409)) throw error;
    console.info(JSON.stringify({event:"assessment_tutor_conflict", requestId,evaluationId,action,version}));
    const current = await readTutorSession(userId, course.id, key) as SessionRecord | undefined;
    if (current && (action === "start" && current.tutorSession.turns[0]?.state ||
      current.tutorSession.events.some(e => e.id === eventId && e.hash === hash))) return publicTutor(current);
    throw error;
  }
}
