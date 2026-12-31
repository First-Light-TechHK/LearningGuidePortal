import { createHash, randomUUID } from "node:crypto";
import { APPLICATION_TEST_LEGACY_EVALUATION_LIMIT } from "@/contracts/application-test";
import { APPLICATION_EVALUATION_LEASE_MS, AssessmentError, parseAssessmentResume, parseAssessmentWrite, type AssessmentFailureReason, type SavedAssessment } from "@/contracts/lesson-assessment";
import { assessmentContext, assessmentVariant, readApplicationAttempt, readAssessment, writeAssessment, validateApplicationQuestion } from "./lessonAssessmentService";
import { lessonSlots } from "@/lib/courseSyllabus";
import { listLessonAssessments, publicAssessment, readTutorSession, saveLessonAssessment, type InternalRecord, type JobRecord } from "@/repositories/lessonAssessmentRepository";
import { evaluateApplication, evaluateStep, KsTutorError, resolveApplicationRelease, tutorCourseRef } from "./ksTutorClient";
import { getApplicationTestSample } from "./applicationTestSample";
import { ASSESSMENT_BUDGET_MS, notifyAssessmentWorker, resumeAssessmentJob } from "./applicationAssessmentWorker";
import { answerHash } from "./assessmentRecovery";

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

async function resumeApplicationAssessment(userId: string, courseId: string, lessonId: string,
  input: ReturnType<typeof parseAssessmentResume>, requestId: string) {
  const { course } = await assessmentContext(userId, courseId);
  const lesson = lessonSlots(course).find(item => item?.id === lessonId);
  if (!lesson) throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  const variant = assessmentVariant(course, lesson, input.locale);
  validateApplicationQuestion(variant.lesson, input.questionId);
  const current = await readAssessment(userId, course.id, lessonId, "application", variant.effectiveLanguage, input.questionId);
  if (current?.evaluation?.id !== input.evaluationId) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const read = () => readTutorSession(userId, course.id, lessonId, current.contentLanguage, input.questionId);
  const record = await read();
  const evaluation = record?.evaluation;
  const job = record?.assessmentJob;
  if (!record || !job || job.userId !== userId || job.courseId !== course.id ||
      record.lessonId !== lessonId || record.kind !== "application" || record.attempt.kind !== "application" ||
      evaluation?.id !== input.evaluationId || evaluation.eventId === input.clientEventId || !evaluation.locale ||
      !evaluation.questionParagraphs?.length || evaluation.requestHash !== answerHash(record.attempt.answer, evaluation.locale) ||
      record.submissions?.find(item => item.id === evaluation.id)?.answer !== record.attempt.answer)
    throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const source = evaluation.courseSource;
  const ref = tutorCourseRef(course);
  if (job.contentLanguage !== variant.effectiveLanguage ||
      (source && (ref.source !== "commerce" || source.courseId !== ref.key || source.lessonId !== lessonId ||
        source.contentLanguage !== job.contentLanguage || (source.applicationQuestionId ?? "legacy") !== (input.questionId ?? "legacy"))))
    throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
  const replayed = (saved?: InternalRecord) => saved?.evaluation?.id === input.evaluationId &&
    saved.assessmentJob?.resume?.eventId === input.clientEventId &&
    saved.assessmentJob.resume.expectedVersion === input.expectedVersion;
  if (replayed(record)) return publicAssessment(record);
  if (record.version !== input.expectedVersion) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const next = await resumeAssessmentJob(record, input.clientEventId, requestId);
  const hash = createHash("sha256").update(JSON.stringify(["resume", evaluation.id, record.version])).digest("hex");
  try {
    const saved = await saveLessonAssessment(userId, course.id, lessonId, "application", record.version, input.clientEventId, hash, next);
    // A concurrent replay can return the original writer's job.
    if ((saved as InternalRecord).assessmentJob?.requestId === requestId) notifyAssessmentWorker("resumed");
    console.info(JSON.stringify({ event: "assessment_resumed", requestId, evaluationId: evaluation.id, priorAttempts: job.attempts }));
    return publicAssessment(saved);
  } catch (error) {
    const latest = await read();
    if (latest && replayed(latest)) return publicAssessment(latest);
    throw error;
  }
}

export async function submitApplicationAssessment(userId: string, courseId: string, lessonId: string, value: unknown, requestId = randomUUID()) {
  if (value && typeof value === "object" && "action" in value)
    return resumeApplicationAssessment(userId, courseId, lessonId, parseAssessmentResume(value as Record<string, unknown>), requestId);
  const input = parseAssessmentWrite(value);
  if (input.attempt.kind !== "application" || input.attempt.phase !== "answer" || !input.attempt.answer.trim()) throw new AssessmentError("ASSESSMENT_INVALID");
  const locale = (value as { locale?: unknown }).locale;
  if (locale !== "en-GB" && locale !== "zh-CN") throw new AssessmentError("ASSESSMENT_INVALID");
  const startedAt = Date.now();
  const { course, lesson, questionId, selectedQuestion, effectiveLanguage, contentLanguage, data: existing } =
    await readApplicationAttempt(userId, courseId, lessonId, locale, (value as { questionId?: unknown }).questionId, "submit");
  const requestHash = answerHash(input.attempt.answer, effectiveLanguage);
  const deferred = (value as {background?:unknown}).background === true;
  const previous = existing?.evaluation?.eventId === input.clientEventId ? existing.evaluation : undefined;
  const evaluationId = previous?.id ?? randomUUID();
  const trace = (event: string, detail: Record<string, unknown> = {}, failure = false) => {
    const message = JSON.stringify({ event, requestId, evaluationId, courseId: course.slug, lessonId, elapsedMs: Date.now() - startedAt, ...detail });
    if (failure) console.warn(message);
    else console.info(message);
  };
  if (previous && existing) {
    if (previous.requestHash !== requestHash || existing?.attempt.kind !== "application" || existing.attempt.answer !== input.attempt.answer) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
    // A replay always returns saved progress. Only an explicit resume may retry a failed job.
    if (previous.progress)
      return existing;
    if (previous.status === "done") {
      trace("assessment_replayed", { status: "done" });
      return existing;
    }
  }
  if (existing?.evaluation?.status === "pending" && (existing.evaluation.progress || Date.now() - Date.parse(existing.evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS)) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const signal = AbortSignal.timeout(EVALUATION_REQUEST_MS);
  const courseRef = tutorCourseRef(course);
  const language = effectiveLanguage;
  const application = lesson.assessments?.application;
  const discipline = course.category === "Society" ? undefined : course.category;
  // Events created before course snapshots were supported must retain their original KS source.
  let courseSource = previous?.courseSource;
  if (!previous && course.origin === "admin") {
    if (!course.adminPublishedVersionId || !course.adminCourseId || !application?.paragraphs.join("").trim())
      throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
    const revision = (value as { displayedRevision?: unknown }).displayedRevision;
    if ((selectedQuestion && revision === undefined) ||
        (revision !== undefined && revision !== (application.revision ?? course.adminPublishedVersionId)))
      throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
    courseSource = { courseId: course.adminCourseId, courseVersionId: course.adminPublishedVersionId,
      lessonId, assessmentId: "default", contentLanguage: language, discipline, ...(questionId ? { applicationQuestionId: questionId } : {}) };
  }
  // A retry can straddle conversion of the unnamed first question to "legacy".
  // Keep the original source ID on the request to the pinned course version.
  if (courseSource && (courseRef.source !== "commerce" || courseSource.courseId !== courseRef.key || courseSource.lessonId !== lessonId ||
      (courseSource.applicationQuestionId ?? "legacy") !== (questionId ?? "legacy")))
    throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
  const resolveRelease = () => resolveApplicationRelease(course.slug, requestId, AbortSignal.any([signal, AbortSignal.timeout(5_000)]), courseRef);
  let releaseId = previous?.releaseId;
  if (!courseSource && !deferred && input.attempt.answer.length > APPLICATION_TEST_LEGACY_EVALUATION_LIMIT && !releaseId) {
    try {
      releaseId = await resolveRelease();
    } catch (error) {
      const reason = assessmentFailureReason("resolve_release", error);
      trace("assessment_failed", { stage: "resolve_release", reason, upstreamStatus: error instanceof KsTutorError ? error.status : undefined }, true);
      throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503, reason);
    }
    if (!releaseId) {
      await writeAssessment(userId, course.id, lessonId, "application", input, effectiveLanguage, questionId);
      throw new AssessmentError("ASSESSMENT_EVALUATION_LIMIT", 422);
    }
  }
  const questionParagraphs = previous?.questionParagraphs ?? selectedQuestion?.paragraphs ?? lesson.assessments?.application?.paragraphs ?? getApplicationTestSample(effectiveLanguage).paragraphs;
  const displayed = (value as { displayedQuestion?: unknown }).displayedQuestion;
  if ((!previous && courseSource && selectedQuestion && displayed === undefined) ||
      (displayed !== undefined && JSON.stringify(displayed) !== JSON.stringify(questionParagraphs)))
    throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const timestamp = new Date().toISOString();
  const submissions = existing?.submissions ?? (existing?.evaluation?.result ? [{ id: existing.evaluation.id, answer: existing.evaluation.result.yourAnswer, submittedAt: existing.updatedAt, result: existing.evaluation.result }] : []);
  const claim: NonNullable<SavedAssessment["evaluation"]> = {
    id: evaluationId, eventId: input.clientEventId, locale: effectiveLanguage, requestHash, status: "pending",
    startedAt: timestamp, questionParagraphs, ...(courseSource ? { courseSource } : {}), ...(previous?.releaseId !== undefined ? {releaseId:previous.releaseId} : {}),
  };
  const pending: SavedAssessment = {
    ...existing, ...(questionId && questionId !== "legacy" ? { applicationQuestionId: questionId } : {}), ...(contentLanguage ? { contentLanguage } : {}), lessonId, kind: "application", version: input.expectedVersion + 1,
    submissions: submissions.some(item => item.id === evaluationId) ? submissions : [...submissions, { id: evaluationId, answer: input.attempt.answer, submittedAt: timestamp }],
    attempt: { ...input.attempt, phase: "evaluating" }, updatedAt: timestamp,
    completedAt: existing?.completedAt ?? null, evaluation: claim,
  };
  const hash = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const save = (version: number, record: SavedAssessment, eventId = randomUUID()) =>
    saveLessonAssessment(userId, course.id, lessonId, "application", version, eventId, hash, record);
  const readCurrent = async () => (await listLessonAssessments(userId, course.id, {
    lessonId, kind: "application", contentLanguage, questionId,
  }))[0];

  if (deferred) {
    const publishedReference = (selectedQuestion ?? application)?.reference.join("\n\n");
    const referenceAnswer = previous?.progress?.referenceAnswer ??
      (courseSource && !previous && publishedReference?.trim()
        ? { status: "available" as const, sourceTitle: "Application Test", contentMarkdown: publishedReference }
        : undefined);
    const job: JobRecord = {
      ...pending,
      evaluation: { ...claim, progress: { stage: "queued", dimensions: [], rows: [],
        ...(referenceAnswer && { referenceAnswer }) } },
      assessmentJob:{userId,courseId:course.id,requestId,dueAt:timestamp,
        contentLanguage:courseSource?.contentLanguage ?? language,
        discipline:courseSource ? courseSource.discipline : discipline,
        expiresAt:new Date(Date.now()+ASSESSMENT_BUDGET_MS).toISOString(),attempts:0,preparations:0,accepted:[],issues:[]},
    };
    try {
      const saved=await save(input.expectedVersion,job);
      if ((saved as InternalRecord).assessmentJob?.requestId === requestId) notifyAssessmentWorker("queued");
      trace("assessment_queued",{status:"pending",recovered:!!previous});
      return publicAssessment(saved);
    } catch(error) {
      const current=await readCurrent();
      if (current && current.version > input.expectedVersion &&
          current.evaluation?.eventId === input.clientEventId && current.evaluation.requestHash === requestHash) return current;
      throw error;
    }
  }

  let stored: SavedAssessment;
  try {
    stored = await save(input.expectedVersion, pending);
  } catch (error) {
    trace("assessment_claim_failed", { code: error instanceof AssessmentError ? error.code : "ASSESSMENT_UNAVAILABLE" }, true);
    throw error;
  }
  trace("assessment_saved", { status: "pending", retry: Boolean(previous) });
  let stage: EvaluationStage = "resolve_release";
  let finished: InternalRecord | undefined;
  const resultEventId = randomUUID();
  try {
    const request = {
      teachingVersion: "teaching.v1" as const, contentLanguage: courseSource?.contentLanguage ?? language,
      ...(courseSource && {courseVersionId: courseSource.courseVersionId, lessonId, assessmentId: courseSource.assessmentId, applicationQuestionId: courseSource.applicationQuestionId }),
      externalCourseId: course.slug, question: questionParagraphs.join("\n\n"), answer: input.attempt.answer,
      locale: effectiveLanguage, userId, evaluationId, feedbackVersion: "application_feedback.v4" as const,
      discipline: courseSource ? courseSource.discipline : discipline,
    } satisfies import("@/contracts/application-assessment").ApplicationAssessmentRequest;
    let prepared: Awaited<ReturnType<typeof evaluateStep>> | undefined;
    if (courseSource) {
      prepared = await evaluateStep({
        ...request, releaseId, attempt: 0, attemptId: randomUUID(), accepted: [], issues: [],
      }, requestId, signal, courseRef);
      if (!prepared.bindingId || !prepared.dimensions?.length) throw new Error("INVALID_STEP");
      releaseId = prepared.releaseId;
    }
    if (!courseSource) releaseId ??= await resolveRelease();
    if (releaseId !== undefined && claim.releaseId === undefined) {
      stage = "bind_release";
      stored = await save(stored.version, {
        ...stored, version: stored.version + 1, evaluation: { ...claim, releaseId },
      });
      trace("assessment_release_bound", { releaseId, status: "pending" });
    }
    stage = "evaluate";
    const { teaching, ...result } = await evaluateApplication({ ...request, releaseId, bindingId: prepared?.bindingId }, requestId, signal, courseRef);
    if (prepared && (result.bindingId !== prepared.bindingId ||
        result.referenceAnswer.contentMarkdown !== prepared.referenceAnswer?.contentMarkdown ||
        result.feedback.dimensions?.length !== prepared.dimensions?.length ||
        prepared.dimensions?.some((d, i) => result.feedback.dimensions?.[i].key !== d.key)))
      throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
    stage = "save_result";
    const completedAt = new Date().toISOString();
    finished = {
      teaching,
      ...stored, version: stored.version + 1,
      submissions: stored.submissions?.map(item => item.id === evaluationId ? { ...item, result } : item),
      attempt: { ...input.attempt, phase: "submitted" },
      updatedAt: completedAt, completedAt: stored.completedAt ?? completedAt,
      latestResult: { completedAt, score: null, band: result.feedback.overallBand },
      evaluation: { ...claim, releaseId: result.releaseId, status: "done", result },
    };
    const saved = await save(stored.version, finished, resultEventId);
    trace("assessment_result_saved", { status: "done", releaseId });
    return publicAssessment(saved);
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
          return publicAssessment(saved);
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
    if ((error instanceof KsTutorError && error.status === 409 &&
          (error.code === "ASSESSMENT_SOURCE_CHANGED" || error.message === "ASSESSMENT_SOURCE_CHANGED")) ||
        (error instanceof AssessmentError && error.code === "ASSESSMENT_SOURCE_CHANGED"))
      throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
    throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503, reason);
  }
}
