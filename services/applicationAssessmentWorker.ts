import { randomUUID } from "node:crypto";
import { InvalidApplicationFeedbackError } from "@/contracts/application-assessment";
import { APPLICATION_EVALUATION_LEASE_MS, AssessmentError } from "@/contracts/lesson-assessment";
import {
  dueAssessments,
  saveLessonAssessment,
  publicAssessment,
  type InternalRecord,
  type JobRecord,
} from "@/repositories/lessonAssessmentRepository";
import { assessmentContext } from "./lessonAssessmentService";
import {
  evaluateStep,
  KsTutorError,
  resolveApplicationRelease,
  tutorCourseRef,
  type AssessmentStep,
} from "./ksTutorClient";
import { persistenceEnabled } from "./persistence/config";

const MAX_CALLS = 4;
const MAX_PREPARATIONS = 3;
const iso = (ms: number) => new Date(ms).toISOString();

async function commit(previous: JobRecord, next: InternalRecord, event = randomUUID()) {
  const { userId, courseId } = previous.assessmentJob;
  const updated = { ...next, version: previous.version + 1, updatedAt: iso(Date.now()) };
  // Reuse the same write ID after an ambiguous commit. Do not repeat the model request.
  const save = () =>
    saveLessonAssessment(
      userId,
      courseId,
      previous.lessonId,
      "application",
      previous.version,
      event,
      previous.evaluation!.requestHash,
      updated
    );
  for (let retry = 0; ; retry++) {
    try {
      return await save();
    } catch (error) {
      if (error instanceof AssessmentError && error.status === 409) throw error;
      console.warn(
        JSON.stringify({
          event: "assessment_write_failed",
          requestId: previous.assessmentJob.requestId,
          evaluationId: previous.evaluation!.id,
          attemptId: previous.assessmentJob.leaseId ?? event,
          retry,
        })
      );
      if (retry >= 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * (retry + 1)));
    }
  }
}

function stop(record: JobRecord) {
  const evaluation = record.evaluation!;
  if (record.attempt.kind !== "application") throw new AssessmentError("ASSESSMENT_INVALID");
  return commit(record, {
    ...publicAssessment(record),
    attempt: { ...record.attempt, phase: "answer" },
    evaluation: {
      ...evaluation,
      status: "failed",
      failureReason: "serviceUnavailable",
      progress: { ...evaluation.progress!, stage: "unavailable" },
    },
  });
}

export function runAssessmentJob(initial: JobRecord) {
  return executeAssessment(initial);
}

async function executeAssessment(initial: JobRecord, retiring?: AbortSignal) {
  const now = Date.now();
  const current = initial.evaluation;
  const pending = initial.assessmentJob;
  if (
    !current?.progress ||
    current.status !== "pending" ||
    initial.attempt.kind !== "application" ||
    pending.dueAt > iso(now)
  )
    return;
  const prepare = !current.progress.dimensions.length;
  const trace = { requestId: pending.requestId, evaluationId: current.id, attemptId: randomUUID() };
  if (
    pending.expiresAt <= iso(now) ||
    pending.attempts >= MAX_CALLS ||
    (prepare && pending.preparations >= MAX_PREPARATIONS)
  ) {
    await stop(initial);
    console.warn(JSON.stringify({ ...trace, event: "assessment_budget_exhausted" }));
    return;
  }
  const attempt = prepare ? 0 : pending.attempts + 1;
  const claim: JobRecord = {
    ...initial,
    assessmentJob: {
      ...pending,
      leaseId: trace.attemptId,
      dueAt: iso(now + APPLICATION_EVALUATION_LEASE_MS),
      attempts: prepare ? pending.attempts : attempt,
      preparations: pending.preparations + Number(prepare),
    },
    evaluation: {
      ...current,
      progress: { ...current.progress, stage: pending.accepted.length ? "repairing" : "evaluating" },
    },
  };
  // The version check is also a fencing token: a stale worker cannot publish after a takeover.
  let owned = (await commit(initial, claim, trace.attemptId)) as JobRecord;
  const job = owned.assessmentJob;
  let evaluation = owned.evaluation!;
  let releaseId = evaluation.releaseId;
  let reply: AssessmentStep | undefined;
  let stopped = false;
  let issues: string[] = [];
  let errorRetryAfterMs = 0;
  const timeLeft = () => Date.parse(job.expiresAt) - Date.now();
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(prepare ? 22000 : 68000, timeLeft())));
  const signal = retiring ? AbortSignal.any([timeout, retiring]) : timeout;
  const locale = current.locale!;
  let saving = false;
  try {
    const { course } = await assessmentContext(job.userId, job.courseId);
    retiring?.throwIfAborted();
    const ref = tutorCourseRef(course);
    const source = evaluation.courseSource;
    if (source && (ref.source !== "commerce" || ref.key !== source.courseId || source.lessonId !== initial.lessonId ||
        source.contentLanguage !== job.contentLanguage ||
        (source.applicationQuestionId === "legacy" ? undefined : source.applicationQuestionId) !== initial.applicationQuestionId ||
        (!prepare && (releaseId === undefined || !current.progress.bindingId))))
      throw new Error("PLAN_CHANGED");
    if (!source && !releaseId) {
      releaseId = await resolveApplicationRelease(course.slug, job.requestId, signal, ref);
      if (!releaseId) throw new Error("NO_RELEASE");
      saving = true;
      evaluation = { ...evaluation, releaseId };
      owned = (await commit(owned, { ...owned, evaluation })) as JobRecord;
      saving = false;
    }
    signal.throwIfAborted();
    reply = await evaluateStep(
      {
        externalCourseId: course.slug,
        ...(source && { courseVersionId: source.courseVersionId, lessonId: source.lessonId,
          assessmentId: source.assessmentId, applicationQuestionId: source.applicationQuestionId,
          bindingId: prepare ? undefined : current.progress.bindingId }),
        locale,
        releaseId,
        userId: job.userId,
        evaluationId: evaluation.id,
        teachingVersion: "teaching.v1",
        contentLanguage: job.contentLanguage,
        question: evaluation.questionParagraphs!.join("\n\n"),
        answer: initial.attempt.answer,
        discipline: job.discipline,
        feedbackVersion: "application_feedback.v4",
        attemptId: trace.attemptId,
        attempt,
        accepted: job.accepted,
        issues: job.issues,
        reviewReason: job.reviewReason,
      },
      job.requestId,
      signal,
      ref
    );
    // A retry with only errors has no result to merge. Any supplied binding must still match.
    if (!prepare && source && reply.bindingId !== undefined && reply.bindingId !== current.progress.bindingId) {
      reply = undefined;
      throw new Error("PLAN_CHANGED");
    }
    if (
      !prepare &&
      reply.dimensions &&
      (reply.bindingId !== current.progress.bindingId ||
        (source && reply.referenceAnswer?.contentMarkdown !== current.progress.referenceAnswer?.contentMarkdown) ||
        reply.dimensions.length !== current.progress.dimensions.length ||
        reply.dimensions.some(
          (d, i) => d.key !== current.progress!.dimensions[i].key || d.name !== current.progress!.dimensions[i].name
        ))
    ) {
      reply = undefined;
      throw new Error("PLAN_CHANGED");
    }
    if (prepare && source && reply.dimensions) {
      releaseId = reply.releaseId;
      evaluation = { ...evaluation, releaseId };
    }
    stopped = !!reply.stop;
    issues = reply.errors;
  } catch (error) {
    if (saving) throw error;
    // Shutdown is not an assessment failure. Leave the fenced attempt in
    // place for recovery after lease expiry, just as for a lost process.
    if (retiring?.aborted) return;
    if (error instanceof KsTutorError) errorRetryAfterMs = error.retryAfterMs ?? 0;
    stopped =
      (error instanceof Error && error.message === "PLAN_CHANGED") ||
      (error instanceof AssessmentError && [401, 403, 404].includes(error.status)) ||
      (error instanceof KsTutorError &&
        (error.code === "KS_TUTOR_NOT_CONFIGURED" ||
          [400, 401, 403, 404, 422].includes(error.status) ||
          (error.status === 409 && (releaseId !== undefined || !!evaluation.courseSource))));
    issues = [
      signal.aborted
        ? "timeout"
        : error instanceof KsTutorError
          ? "http_" + error.status
          : error instanceof InvalidApplicationFeedbackError
            ? "invalid_feedback"
            : error instanceof SyntaxError
              ? "invalid_json"
              : error instanceof Error &&
                  ["INVALID_STEP", "INVALID_FINAL_STEP", "INVALID_STEP_HISTORY", "PLAN_CHANGED", "NO_RELEASE"].includes(
                    error.message
                  )
                ? error.message
                : "step_failed",
    ];
  }
  const progress = { ...evaluation.progress! };
  if (reply?.dimensions && reply.accepted) {
    progress.dimensions = reply.dimensions.map(({ key, name }) => ({ key, name }));
    progress.bindingId = reply.bindingId;
    progress.referenceAnswer = reply.referenceAnswer;
    progress.rows = reply.accepted.map(({ key, name, result, process, reason }) => ({
      key,
      name,
      result,
      process,
      reason,
      evidence: "",
    }));
  }
  const detail = { ...trace, attempt, issues, accepted: progress.rows.length, elapsedMs: Date.now() - now };
  if (reply?.feedback && releaseId !== undefined && reply.referenceAnswer) {
    const completedAt = iso(Date.now());
    const result = {
      evaluationId: evaluation.id,
      releaseId,
      bindingId: reply.bindingId,
      feedback: reply.feedback,
      status: reply.feedback.needsReview ? ("needs_review" as const) : ("evaluated" as const),
      referenceAnswer: reply.referenceAnswer,
      yourAnswer: initial.attempt.answer,
    };
    await commit(owned, {
      ...publicAssessment(owned),
      teaching: reply.teaching,
      attempt: { ...initial.attempt, phase: "submitted" },
      evaluation: { ...evaluation, status: "done", progress: undefined, result },
      submissions: owned.submissions?.map((s) => (s.id === evaluation.id ? { ...s, result } : s)),
      completedAt: owned.completedAt ?? completedAt,
      latestResult: { completedAt, score: null, band: reply.feedback.overallBand },
    });
    console.info(JSON.stringify({ ...detail, event: "assessment_completed" }));
    return;
  }
  const prepared = prepare && !!reply?.dimensions?.length;
  const delay = prepared
    ? 0
    : Math.max(
        reply?.retryAfterMs ?? errorRetryAfterMs,
        (issues.length === 0 ? 0 : ([1000, 300, 2400, 9000][attempt] ?? 9000)) + Math.floor(Math.random() * 250)
      );
  const scheduledAt = Date.now();
  if (
    stopped ||
    Date.parse(job.expiresAt) - scheduledAt <= delay ||
    job.attempts >= MAX_CALLS ||
    (prepare && !prepared && job.preparations >= MAX_PREPARATIONS)
  ) {
    await stop({ ...owned, evaluation: { ...evaluation, progress } });
    console.warn(JSON.stringify({ ...detail, event: "assessment_unavailable" }));
    return;
  }
  const dueAt = iso(scheduledAt + delay);
  const scheduled: JobRecord = {
    ...owned,
    assessmentJob: {
      ...job,
      leaseId: undefined,
      dueAt,
      issues,
      accepted: reply?.accepted ?? job.accepted,
      reviewReason: reply?.reviewReason ?? job.reviewReason,
    },
    evaluation: {
      ...evaluation,
      progress: { ...progress, stage: prepared ? "evaluating" : progress.rows.length ? "repairing" : "retrying" },
    },
  };
  await commit(owned, scheduled);
  console.info(
    JSON.stringify({ ...detail, event: prepared ? "assessment_prepared" : "assessment_retry_scheduled", dueAt })
  );
}

type StopAssessmentWorker = (deadline?: number) => Promise<void>;
type WorkerHost = typeof globalThis & {
  __lgAssessmentStop?: StopAssessmentWorker;
  __lgAssessmentShutdown?: { draining: boolean; drain?: StopAssessmentWorker };
};

export function startAssessmentWorker(): StopAssessmentWorker | undefined {
  const host = globalThis as WorkerHost;
  const shutdown = host.__lgAssessmentShutdown;
  if (
    shutdown?.draining ||
    process.env.NODE_ENV === "test" ||
    (!persistenceEnabled() &&
      !["local", "fs", "filesystem"].includes((process.env.STORAGE_BACKEND || "").toLowerCase()))
  )
    return;
  if (host.__lgAssessmentStop) return host.__lgAssessmentStop;

  const retiring = new AbortController();
  const running = new Map<string, Promise<void>>();
  let scan: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  const scanDue = async () => {
    try {
      const jobs = await dueAssessments(iso(Date.now()));
      if (draining) return;
      for (const job of jobs) {
        const id = job.evaluation!.id;
        if (running.has(id)) continue;
        const work = executeAssessment(job, retiring.signal)
          .catch((error) => {
            if (!(error instanceof AssessmentError && error.status === 409))
              console.warn(
                JSON.stringify({
                  event: "assessment_worker_interrupted",
                  requestId: job.assessmentJob.requestId,
                  evaluationId: id,
                })
              );
          })
          .finally(() => { running.delete(id); });
        running.set(id, work);
        if (running.size >= 3) break;
      }
    } catch {
      console.warn(JSON.stringify({ event: "assessment_scan_failed" }));
    }
  };
  const timer = setInterval(() => {
    if (draining || scan || running.size >= 3) return;
    scan = scanDue().finally(() => { scan = undefined; });
  }, 2000);
  timer.unref?.();

  const stop = (deadline?: number) => {
    if (!draining) {
      clearInterval(timer);
      const abort = deadline === undefined ? undefined : setTimeout(
        () => retiring.abort(),
        Math.max(0, deadline - Number(process.hrtime.bigint()) / 1e6 - 1000)
      ).unref();
      draining = Promise.all([scan, ...running.values()]).then(() => clearTimeout(abort));
    }
    return draining;
  };
  host.__lgAssessmentStop = stop;
  if (shutdown) shutdown.drain = stop;
  return stop;
}
