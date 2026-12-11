import { createHash, randomUUID } from "node:crypto";
import { APPLICATION_TEST_LEGACY_EVALUATION_LIMIT } from "@/contracts/application-test";
import { APPLICATION_EVALUATION_LEASE_MS, AssessmentError, parseAssessmentWrite, type AssessmentFailureReason, type SavedAssessment } from "@/contracts/lesson-assessment";
import { assessmentContext, assessmentVariant, readAssessment, writeAssessment } from "./lessonAssessmentService";
import { listLessonAssessments, saveLessonAssessment } from "@/repositories/lessonAssessmentRepository";
import { evaluateApplication, KsTutorError, resolveApplicationRelease, tutorCourseRef } from "./ksTutorClient";
import { getApplicationTestSample } from "./applicationTestSample";

const EVALUATION_REQUEST_MS = 70_000;
type EvaluationStage = "resolve_release" | "bind_release" | "evaluate" | "save_result";

function assessmentFailureReason(stage: EvaluationStage, error: unknown): AssessmentFailureReason {
  if (stage === "save_result") return "resultSaveFailed";
  if (stage === "bind_release") return "serviceUnavailable";
  if (error instanceof Error && error.name === "TimeoutError") return "timedOut";
  if (!(error instanceof KsTutorError)) return stage === "evaluate" ? "invalidFeedback" : "serviceUnavailable";
  switch (error.code) {
    case "TUTOR_COURSE_MAPPING_CONFLICT": return "courseMappingUnavailable";
    case "ASSESSMENT_RELEASE_UNAVAILABLE": return "releaseUnavailable";
    case "ASSESSMENT_MODEL_TIMEOUT": return "timedOut";
    case "ASSESSMENT_MODEL_CONNECTION_FAILED": return "modelConnectionFailed";
    case "ASSESSMENT_MODEL_UNAVAILABLE": return "modelUnavailable";
    case "ASSESSMENT_FEEDBACK_INVALID": return "invalidFeedback";
    case "ASSESSMENT_KNOWLEDGE_UNAVAILABLE": return "knowledgeUnavailable";
    case "ASSESSMENT_MODEL_RATE_LIMITED": return "rateLimited";
  }
  if (error.status === 429) return "rateLimited";
  if (error.status === 401) return "serviceAccessDenied";
  if (error.status === 403) return "tutorOffline";
  if (error.status === 404 && !error.message.startsWith("Cannot POST ")) return "courseMappingUnavailable";
  if (error.status === 409) return "releaseUnavailable";
  return "serviceUnavailable";
}

export async function submitApplicationAssessment(userId: string, courseId: string, lessonId: string, value: unknown, requestId = randomUUID()) {
  const input = parseAssessmentWrite(value);
  if (input.attempt.kind !== "application" || input.attempt.phase !== "answer" || !input.attempt.answer.trim()) throw new AssessmentError("ASSESSMENT_INVALID");
  const locale = (value as { locale?: unknown }).locale;
  if (locale !== "en-GB" && locale !== "zh-CN") throw new AssessmentError("ASSESSMENT_INVALID");
  const startedAt = Date.now();
  const { course } = await assessmentContext(userId, courseId);
  const requestHash = createHash("sha256").update(JSON.stringify([input.attempt.answer, locale])).digest("hex");
  const existing = await readAssessment(userId, course.id, lessonId, "application", locale);
  const previous = existing?.evaluation?.eventId === input.clientEventId ? existing.evaluation : undefined;
  const evaluationId = previous?.id ?? randomUUID();
  const trace = (event: string, detail: Record<string, unknown> = {}, failure = false) => {
    const message = JSON.stringify({ event, requestId, evaluationId, courseId: course.slug, lessonId, elapsedMs: Date.now() - startedAt, ...detail });
    if (failure) console.warn(message);
    else console.info(message);
  };
  if (previous && existing) {
    if (previous.requestHash !== requestHash || existing?.attempt.kind !== "application" || existing.attempt.answer !== input.attempt.answer) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
    if (previous.status === "done") {
      trace("assessment_replayed", { status: "done" });
      return existing;
    }
  }
  if (existing?.evaluation?.status === "pending" && Date.now() - Date.parse(existing.evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const signal = AbortSignal.timeout(EVALUATION_REQUEST_MS);
  const courseRef = tutorCourseRef(course);
  const resolveRelease = () => resolveApplicationRelease(course.slug, requestId, AbortSignal.any([signal, AbortSignal.timeout(5_000)]), courseRef);
  let releaseId = previous?.releaseId;
  if (input.attempt.answer.length > APPLICATION_TEST_LEGACY_EVALUATION_LIMIT && !releaseId) {
    try {
      releaseId = await resolveRelease();
    } catch (error) {
      const reason = assessmentFailureReason("resolve_release", error);
      trace("assessment_failed", { stage: "resolve_release", reason, upstreamStatus: error instanceof KsTutorError ? error.status : undefined }, true);
      throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503, reason);
    }
    if (!releaseId) {
      await writeAssessment(userId, course.id, lessonId, "application", input, locale);
      throw new AssessmentError("ASSESSMENT_EVALUATION_LIMIT", 422);
    }
  }
  const sourceLesson = course.sections.flatMap(section => section.lessons).find(item => item.id === lessonId)!;
  const { lesson, contentLanguage } = assessmentVariant(course, sourceLesson, locale);
  const questionParagraphs = previous?.questionParagraphs ?? lesson.assessments?.application?.paragraphs ?? getApplicationTestSample(locale).paragraphs;
  const timestamp = new Date().toISOString();
  const submissions = existing?.submissions ?? (existing?.evaluation?.result ? [{ id: existing.evaluation.id, answer: existing.evaluation.result.yourAnswer, submittedAt: existing.updatedAt, result: existing.evaluation.result }] : []);
  const claim: NonNullable<SavedAssessment["evaluation"]> = {
    id: evaluationId, eventId: input.clientEventId, locale, requestHash, status: "pending",
    startedAt: timestamp, questionParagraphs, releaseId: previous?.releaseId,
  };
  const pending: SavedAssessment = {
    ...existing, ...(contentLanguage ? { contentLanguage } : {}), lessonId, kind: "application", version: input.expectedVersion + 1,
    submissions: submissions.some(item => item.id === evaluationId) ? submissions : [...submissions, { id: evaluationId, answer: input.attempt.answer, submittedAt: timestamp }],
    attempt: { ...input.attempt, phase: "evaluating" }, updatedAt: timestamp,
    completedAt: existing?.completedAt ?? null, evaluation: claim,
  };
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const save = (version: number, record: SavedAssessment, eventId = randomUUID()) =>
    saveLessonAssessment(userId, course.id, lessonId, "application", version, eventId, hash, record);
  const readCurrent = async () => {
    const records = await listLessonAssessments(userId, course.id);
    return records.find(item => item.lessonId === lessonId && item.kind === "application" && item.contentLanguage === contentLanguage);
  };

  let stored: SavedAssessment;
  try {
    stored = await save(input.expectedVersion, pending);
  } catch (error) {
    trace("assessment_claim_failed", { code: error instanceof AssessmentError ? error.code : "ASSESSMENT_UNAVAILABLE" }, true);
    throw error;
  }
  trace("assessment_saved", { status: "pending", retry: Boolean(previous) });
  let stage: EvaluationStage = "resolve_release";
  let finished: SavedAssessment | undefined;
  const resultEventId = randomUUID();
  try {
    releaseId ??= await resolveRelease();
    if (releaseId && !claim.releaseId) {
      stage = "bind_release";
      stored = await save(stored.version, {
        ...stored, version: stored.version + 1, evaluation: { ...claim, releaseId },
      });
      trace("assessment_release_bound", { releaseId, status: "pending" });
    }
    stage = "evaluate";
    const result = await evaluateApplication({
      externalCourseId: course.slug, question: questionParagraphs.join("\n\n"), answer: input.attempt.answer,
      locale, userId, evaluationId, releaseId,
    }, requestId, signal, courseRef);
    stage = "save_result";
    const completedAt = new Date().toISOString();
    finished = {
      ...stored, version: stored.version + 1,
      submissions: stored.submissions?.map(item => item.id === evaluationId ? { ...item, result } : item),
      attempt: { ...input.attempt, phase: "submitted" },
      updatedAt: completedAt, completedAt: stored.completedAt ?? completedAt,
      latestResult: { completedAt, score: null, band: result.feedback.overallBand },
      evaluation: { ...claim, releaseId: result.releaseId, status: "done", result },
    };
    const saved = await save(stored.version, finished, resultEventId);
    trace("assessment_result_saved", { status: "done", releaseId });
    return saved;
  } catch (error) {
    const reason = assessmentFailureReason(stage, error);
    trace("assessment_failed", {
      stage, reason, upstreamStatus: error instanceof KsTutorError ? error.status : undefined,
      code: error instanceof KsTutorError && /^[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : undefined,
      timeout: signal.aborted || (error instanceof Error && error.name === "TimeoutError"),
    }, true);
    let finalStatus = "unknown";
    try {
      const current = await readCurrent();
      finalStatus = current?.evaluation?.status ?? "missing";
      if (current?.evaluation?.id === evaluationId && current.evaluation.status === "done") {
        trace("assessment_reconciled", { status: "done" });
        return current;
      }
      if (current?.version === stored.version && current.evaluation?.id === evaluationId) {
        if (finished) {
          const saved = await save(stored.version, finished, resultEventId);
          trace("assessment_reconciled", { status: "done" });
          return saved;
        }
        const updatedAt = new Date().toISOString();
        const failed = await save(stored.version, {
          ...current, version: stored.version + 1, updatedAt, attempt: input.attempt,
          evaluation: { ...current.evaluation, status: "failed", failureReason: reason },
        });
        finalStatus = failed.evaluation?.status ?? "unknown";
      }
    } catch {
      trace("assessment_reconciliation_failed", { status: finalStatus }, true);
    }
    trace("assessment_reconciled", { status: finalStatus }, true);
    throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503, reason);
  }
}
