import { publishedCourseware, tutorCoursewareContext } from "./courseware";
import { parseCoursewareReply } from "@/modules/ai-tutor/courseware-reply";
import { coursewareState, type CoursewareCard, type CoursewareQuestion, type CoursewareSuggestion } from "@/contracts/courseware";
import { createHash, randomUUID } from "node:crypto";
import { AssessmentError, type SavedAssessment } from "@/contracts/lesson-assessment";
import { readTutorSession, saveLessonAssessment } from "@/repositories/lessonAssessmentRepository";
import { readApplicationAttempt, readAssessment } from "./lessonAssessmentService";
import { askApplicationTutor, tutorCourseRef, type ApplicationTutorReply } from "./ksTutorClient";

type Exchange = ApplicationTutorReply & { id?: string; courseware?: CoursewareCard; suggestion?: CoursewareSuggestion; message: string; sentAt?: string; receivedAt?: string };
type SessionRecord = SavedAssessment & {
  tutorSession: { opening?: string; recoveredAt?: string; turns: Exchange[]; seen: string[]; events: { id: string; hash: string }[] };
};

export async function assessmentFeedbackTurns(userId: string, courseId: string, lessonId: string, evaluationId: string) {
  const key = JSON.stringify(["application-tutor", lessonId, evaluationId]);
  const record = await readTutorSession(userId, courseId, key) as SessionRecord | undefined;
  if (!record?.tutorSession) return;
  return record.tutorSession.turns.flatMap(({id,message,text}) => [
    { role: "user" as const, content: message || record.tutorSession.opening || "" },
    { role: "assistant" as const, id, content: text, mode: "socratic" as const },
  ]);
}

export function publicTutor(record: SessionRecord) {
  const turns = record.tutorSession.turns;
  const last = turns.at(-1);
  const finished = !!last?.state?.session?.learning || !!last && (last.status === "completed" && !!last.completion ||
    (!last.status && !last.state && !!last.completed?.length));
  const status = finished ? "completed" : last?.state ? "active" : "unavailable";
  return { version: record.version, finished, status, paused: last?.state?.session?.paused === true,
    ...(last?.state?.retryable && last.message && turns.length > 1 && !finished && { retryable: true }),
    opening: record.tutorSession.opening,
    turns: turns.map(({ id, courseware, suggestion, message, text, sentAt, receivedAt }) => ({ ...(id && {id}), ...(courseware && {courseware}), ...(suggestion && {suggestion}), message, text, sentAt, receivedAt })) };
}

// Only share identical work. The repository still arbitrates across processes.
const pendingTurns = new Map<string, { operation: string; request: Promise<ReturnType<typeof publicTutor>> }>();
function turnKey(userId: string, courseId: string, lessonId: string, evaluationId: string, locale: string, questionId?: string) {
  return JSON.stringify([userId, courseId, lessonId, evaluationId, locale, questionId]);
}

export async function applicationTutor(userId: string, courseId: string, lessonId: string, value: unknown, requestId: string, onDelta?: (delta: string) => void): Promise<ReturnType<typeof publicTutor>> {
  if (!value || typeof value !== "object") throw new AssessmentError("ASSESSMENT_INVALID");
  const { evaluationId, action, message, eventId, version, locale, questionId, courseware } = value as Record<string, unknown>;
  if (typeof evaluationId !== "string" || typeof action !== "string" || !["start","send","undo","regenerate","retry"].includes(action)
    || (locale !== "en-GB" && locale !== "zh-CN") || typeof eventId !== "string" || !/^[a-f\d-]{36}$/i.test(eventId)
    || !Number.isSafeInteger(version) || (action === "send" && (typeof message !== "string" || !message.trim() || message.length > 4000)))
    throw new AssessmentError("ASSESSMENT_INVALID");
  if (questionId !== undefined && (typeof questionId !== "string" || !questionId)) throw new AssessmentError("ASSESSMENT_INVALID");
  const key = turnKey(userId, courseId, lessonId, evaluationId, locale, questionId);
  const operation = createHash("sha256").update(JSON.stringify([action, message, version, courseware, action === "start" ? null : eventId])).digest("hex");
  const pending = pendingTurns.get(key);
  if (pending) {
    if (pending.operation === operation) return pending.request;
    if (action !== "start") throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
    await Promise.allSettled([pending.request]);
    return applicationTutor(userId, courseId, lessonId, value, requestId, onDelta);
  }
  const request = runApplicationTutor(userId, courseId, lessonId, { evaluationId, action, message, eventId, version: Number(version), locale, questionId,
    courseware: courseware as Partial<CoursewareQuestion> | undefined }, requestId, onDelta).finally(() => pendingTurns.delete(key));
  pendingTurns.set(key, { operation, request });
  return request;
}

async function tutorContext(userId: string, courseId: string, lessonId: string, evaluationId: string, locale: string, questionId?: string) {
  const { course, effectiveLanguage, data: assessment } =
    await readApplicationAttempt(userId, courseId, lessonId, locale, questionId, "tutor");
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
  return { course, assessment, effectiveLanguage, pin, ref, key, existing, evaluation: {
    result: evaluation.result, questionParagraphs: evaluation.questionParagraphs, releaseId: evaluation.releaseId, locale: evaluation.locale,
  } };
}

export async function readApplicationTutor(userId: string, courseId: string, lessonId: string, params: URLSearchParams) {
  const evaluationId = params.get("evaluationId"), locale = params.get("locale"), eventId = params.get("eventId");
  const questionId = params.get("questionId") ?? undefined;
  if (!evaluationId || evaluationId.length > 100 || (locale !== "en-GB" && locale !== "zh-CN") || questionId === "" ||
    (eventId !== null && !/^[a-f\d-]{36}$/i.test(eventId))) throw new AssessmentError("ASSESSMENT_INVALID");
  const pending = pendingTurns.get(turnKey(userId, courseId, lessonId, evaluationId, locale, questionId));
  // Even a failed response may have been saved. Recheck access and the current evaluation after the wait.
  if (pending) await Promise.allSettled([pending.request]);
  const { existing } = await tutorContext(userId, courseId, lessonId, evaluationId, locale, questionId);
  return { data: existing ? publicTutor(existing) : null, recorded: !!existing?.tutorSession.events?.some(event => event.id === eventId) };
}

async function runApplicationTutor(userId: string, courseId: string, lessonId: string, value: {
  evaluationId: string; action: string; message: unknown; eventId: string; version: number; locale: "en-GB" | "zh-CN";
  questionId?: string; courseware?: Partial<CoursewareQuestion>;
}, requestId: string, onDelta?: (delta: string) => void) {
  const { evaluationId, action, message, eventId, version, locale, questionId, courseware: experiment } = value;
  const { course, assessment, evaluation, effectiveLanguage, pin, ref, key, existing } = await tutorContext(userId, courseId, lessonId, evaluationId, locale, questionId);
  const { turns = [], seen = [], events = [] } = existing?.tutorSession ?? {};
  const { feedback, bindingId, yourAnswer: answer } = evaluation.result;
  const legacyOpening = turns.length === 1 && !turns[0].message && !turns[0].state &&
    !turns[0].completion && !turns[0].completed?.length && !turns[0].status;
  const unresolved = feedback.overallBand !== "strong" || feedback.needsReview;
  const recover = action === "start" && legacyOpening && !!unresolved;
  const hash = createHash("sha256").update(JSON.stringify([action, message, version, ...(experiment ? [experiment] : [])])).digest("hex");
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
  if (retry && (!last?.state?.retryable || !last.message || !turns.at(-2)?.state || completed || message || experiment))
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
    const resources = unified && completed && action === "send" && pin
      ? (await publishedCourseware(course.slug, lessonId, undefined, course).catch(() => [])).filter(ref => ref.releaseId === pin.courseVersionId && ref.recommend)
      : [];
    const card = experiment?.instanceId && turns.find(turn => turn.courseware?.instanceId === experiment.instanceId)?.courseware;
    const reference = card && resources.find(item => item.id === card.reference.id && item.id === experiment?.referenceId);
    const observed = reference && coursewareState(reference, experiment?.state);
    if (experiment && (!card || !reference || !observed)) throw new AssessmentError("ASSESSMENT_INVALID");
    const coursewareContext = tutorCoursewareContext(resources, card && reference && observed
      ? {reference, state: observed, instanceId: card.instanceId} : null);
    const reply: ApplicationTutorReply & {courseware?: CoursewareCard; suggestion?: CoursewareSuggestion} = await askApplicationTutor({
      ...(unified && {dialogueVersion: "socratic.v2"}),
      ...(coursewareContext && coursewareContext.length <= 16000 && {coursewareContext}),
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
    if (reply.text.includes("<courseware>")) {
      const raw = reply.text;
      let visible = "";
      const selected = card && reference && observed ? { instanceId: card.instanceId, reference } : undefined;
      for await (const item of parseCoursewareReply((async function* () { yield raw; })(), resources, selected)) {
        if ("suggestion" in item) reply.suggestion = item.suggestion;
        if ("delta" in item) visible += item.delta;
        if ("reference" in item) reply.courseware = { instanceId: randomUUID(), reference: item.reference, initialInputs: item.inputs };
      }
      reply.text = visible;
      if (reply.state?.session?.recap === raw) reply.state.session.recap = visible;
    }
    if (reply.status === "completed" && reply.completion && unified) {
      const learning = reply.completion === "explained" ? "explained" : reply.completed?.some(step => step.outcome === "prompted") ? "prompted" : "demonstrated";
      reply.status = "active";
      reply.state = { key:"discussion", view:reply.view, question:evaluation.questionParagraphs.join("\n\n"), prompted:false, returns:[],
        completed: reply.completed ?? [], session:{version:2, learning, recap:reply.text, anchor:state?.session?.anchor, asked:state?.session?.asked, generatedAsked:state?.session?.generatedAsked} };
    }
    const receivedAt = new Date().toISOString();
    if (action === "regenerate" && last) next[next.length - 1] = {
      ...last, id:eventId, text: reply.text, receivedAt, suggestion: reply.suggestion,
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
      next.push({ ...reply, id:eventId, message: text, sentAt, receivedAt });
    }
  }
  const record: SessionRecord = {
    lessonId: key, version: expected + 1, kind: "application", updatedAt: new Date().toISOString(), completedAt: null,
    attempt: { kind: "application", answer: "", phase: "submitted" },
    tutorSession: { opening: answer, recoveredAt: recover ? sentAt : existing?.tutorSession.recoveredAt, turns: next, seen: [...exposed], events: [...events, { id: eventId, hash }] },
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
