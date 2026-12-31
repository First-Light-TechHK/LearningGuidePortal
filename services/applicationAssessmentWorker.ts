import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { InvalidApplicationFeedbackError } from "@/contracts/application-assessment";
import { APPLICATION_EVALUATION_LEASE_MS, AssessmentError, type AssessmentFailureReason } from "@/contracts/lesson-assessment";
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

import { assessmentRecovery, MAX_CALLS, MAX_PREPARATIONS, observeStep, waitingForProvider } from "./assessmentRecovery";
export const ASSESSMENT_BUDGET_MS = 6 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

export async function resumeAssessmentJob(record: InternalRecord, eventId: string, requestId: string): Promise<JobRecord> {
  const recovery = await assessmentRecovery(record);
  if (!recovery || recovery.waitingForService || record.attempt.kind !== "application")
    throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const job = record.assessmentJob!;
  const evaluation = record.evaluation!;
  const progress = evaluation.progress!;
  const now = Date.now();
  const wait = recovery.retryAt ? Date.parse(recovery.retryAt) - now : 0;
  if (!Number.isFinite(wait)) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  if (wait > 0) throw new AssessmentError("ASSESSMENT_RATE_LIMITED", 429, "rateLimited", wait);
  return {
    ...record,
    updatedAt: iso(now),
    version: record.version + 1,
    attempt: { ...record.attempt, phase: "evaluating" },
    evaluation: {
      ...evaluation, status: "pending", failureReason: undefined,
      progress: { ...progress, stage: job.accepted.length ? "repairing" : "queued" },
    },
    assessmentJob: {
      ...job, requestId, dueAt: iso(now), expiresAt: iso(now + ASSESSMENT_BUDGET_MS), recovery: undefined,
      ...(job.issues.includes("provider_403") && !job.providerFailure && {
        providerFailure: {category:"provider_forbidden" as const, policy:"after_service_recovery" as const, failedAt:Date.parse(record.updatedAt)},
      }),
      // Reserve only the final compact slot, even for workers running the previous version.
      // The original counters are retained separately from the wire slot.
      resume: { eventId, expectedVersion: record.version, attempts: job.attempts, preparations: job.preparations },
      attempts: MAX_CALLS - 1,
      preparations: progress.dimensions.length ? job.preparations : MAX_PREPARATIONS - 1,
    },
  };
}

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

function stop(record: JobRecord, reason: AssessmentFailureReason, recoverable: boolean, retryAt?: string) {
  const evaluation = record.evaluation!;
  const job = record.assessmentJob;
  if (record.attempt.kind !== "application") throw new AssessmentError("ASSESSMENT_INVALID");
  return commit(record, {
    ...publicAssessment(record),
    assessmentJob: {
      ...job, dueAt: undefined, leaseId: undefined,
      // Older workers do not understand provider readiness. Never give them
      // an unconditional retry token for a gated failure.
      recovery: recoverable && !job.resume && job.providerFailure?.policy !== "after_service_recovery"
        ? { retryAt } : undefined,
    },
    attempt: { ...record.attempt, phase: "answer" },
    evaluation: {
      ...evaluation,
      status: "failed",
      failureReason: reason,
      progress: { ...evaluation.progress!, stage: "unavailable" },
    },
  });
}

type WakeReason = "queued" | "resumed" | "released";
type ScanContext = {
  scanReason: WakeReason | "timer";
  scanNumber: number;
  scanStartedAt: string;
  workerRunning: number;
};

// Only a successful state transition warrants an immediate scan for more work.
export function runAssessmentJob(initial: JobRecord) {
  return runScannedJob(initial);
}

async function runScannedJob(initial: JobRecord, scan?: ScanContext, retiring?: AbortSignal) {
  const now = Date.now();
  const current = initial.evaluation;
  const pending = initial.assessmentJob;
  if (
    !current?.progress ||
    current.status !== "pending" ||
    initial.attempt.kind !== "application" ||
    pending.dueAt > iso(now)
  )
    return false;
  const prepare = !current.progress.dimensions.length;
  const trace = { requestId: pending.requestId, evaluationId: current.id, attemptId: randomUUID() };
  // Refund an undispatched reservation only. An expired lease can mean a paid
  // request was already made, so never refund it on a worker takeover.
  if (pending.resume && !pending.leaseId &&
      (pending.expiresAt <= iso(now) || await waitingForProvider(initial))) {
    const { resume, ...rest } = pending;
    await stop({ ...initial, assessmentJob: { ...rest, attempts: resume.attempts,
      preparations: resume.preparations } }, "serviceUnavailable", true);
    console.warn(JSON.stringify({ ...trace, event: "assessment_resume_deferred" }));
    return true;
  }
  if (
    pending.expiresAt <= iso(now) ||
    pending.attempts >= MAX_CALLS ||
    (prepare && pending.preparations >= MAX_PREPARATIONS)
  ) {
    await stop(initial, "timedOut", true);
    console.warn(JSON.stringify({ ...trace, event: "assessment_budget_exhausted" }));
    return true;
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
  // Snapshot the lease write before a release binding can change updatedAt.
  const claimedAt = owned.updatedAt;
  const claimCommittedAt = iso(Date.now());
  if (pending.leaseId) console.warn(JSON.stringify({ ...trace, event: "assessment_lease_reclaimed" }));
  const job = owned.assessmentJob;
  let evaluation = owned.evaluation!;
  let releaseId = evaluation.releaseId;
  let reply: AssessmentStep | undefined;
  let stopped = false;
  let issues: string[] = [];
  let retryAfterMs = 0;
  const timeLeft = () => Date.parse(job.expiresAt) - Date.now();
  const timeout = AbortSignal.timeout(Math.max(1, Math.min(prepare ? 22000 : 68000, timeLeft())));
  const signal = retiring ? AbortSignal.any([timeout, retiring]) : timeout;
  const locale = current.locale!;
  let saving = false;
  let dispatched: number | undefined;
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
    dispatched = Date.now();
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
    stopped = !!reply.stop || reply.errors.includes("provider_403");
    issues = reply.errors;
  } catch (error) {
    if (saving) throw error;
    // Shutdown is not an assessment failure. Leave the fenced attempt in
    // place for recovery after lease expiry, just as for a lost process.
    if (retiring?.aborted) return false;
    if (error instanceof KsTutorError) retryAfterMs = error.retryAfterMs ?? 0;
    stopped =
      (error instanceof Error && ["PLAN_CHANGED", "INVALID_STEP_HISTORY", "NO_RELEASE", "INVALID_PROVIDER_DECISION"].includes(error.message)) ||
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
  const received = Date.now();
  if (reply && dispatched !== undefined) await observeStep(owned, reply, dispatched, received);
  const detail = {
    ...scan, queuedAt: current.startedAt, dueForClaimAt: pending.dueAt, claimedAt, claimCommittedAt,
    ...(dispatched !== undefined && { stepDispatchedAt: iso(dispatched), stepReceivedAt: iso(received) }),
    ...trace, attempt, issues, accepted: progress.rows.length, elapsedMs: Date.now() - now,
    remaining: progress.dimensions.length - progress.rows.length, releaseId,
    courseVersionId: evaluation.courseSource?.courseVersionId, stage: current.progress.stage,
    teachingOnly: !!current.teachingPending, failureCategory: reply?.failureCategory,
    ...(job.resume && { manual: true, totalAttempts: job.resume.attempts + Number(!prepare) }),
  };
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
      ...(job.resume && { assessmentJob: { ...job, dueAt: undefined, leaseId: undefined, accepted: [], issues: [], reviewReason: undefined } }),
      teaching: reply.teaching,
      attempt: { ...initial.attempt, phase: "submitted" },
      evaluation: { ...evaluation, status: "done", teachingPending: undefined, progress: undefined, result },
      submissions: owned.submissions?.map((s) => (s.id === evaluation.id ? { ...s, result } : s)),
      completedAt: owned.completedAt ?? completedAt,
      latestResult: { completedAt, score: null, band: reply.feedback.overallBand },
    });
    console.info(JSON.stringify({ ...detail, event: "assessment_completed", resultSavedAt: iso(Date.now()) }));
    return true;
  }
  const prepared = prepare && !!reply?.dimensions?.length;
  // A transport error during teaching repair does not invalidate the verified rows.
  if (progress.dimensions.length && progress.rows.length === progress.dimensions.length &&
      (evaluation.teachingPending || issues.includes("teaching_incomplete") || job.issues.includes("teaching_incomplete"))) {
    evaluation = { ...evaluation, teachingPending: true };
    if (!issues.includes("teaching_incomplete")) issues.push("teaching_incomplete");
  }
  const delay = prepared
    ? 0
    : Math.max(
        reply?.retryAfterMs ?? 0,
        retryAfterMs,
        (issues.length === 0 ? 0 : ([1000, 300, 2400, 9000][attempt] ?? 9000)) + Math.floor(Math.random() * 250)
      );
  const scheduledAt = Date.now();
  const dueAt = iso(Math.min(scheduledAt + Math.ceil(delay), Date.UTC(9999, 11, 31)));
  const providerFailure = reply?.failureCategory && reply.recoveryPolicy ? {
    category: reply.failureCategory, policy: reply.recoveryPolicy, scope: reply.providerScope, failedAt: received,
    ...(delay && {retryAt: dueAt}),
    ...(reply.retryAfterMs && {resetAt: Date.parse(dueAt)}),
  } : undefined;
  const scheduled: JobRecord = {
    ...owned,
    assessmentJob: {
      ...job,
      leaseId: undefined,
      dueAt,
      issues,
      accepted: reply?.accepted ?? job.accepted,
      providerFailure,
      reviewReason: reply?.reviewReason ?? job.reviewReason,
    },
    evaluation: {
      ...evaluation,
      progress: { ...progress, stage: prepared ? "evaluating" : progress.rows.length ? "repairing" : "retrying" },
    },
  };
  if (stopped || Date.parse(job.expiresAt) - scheduledAt <= Math.ceil(delay) || job.attempts >= MAX_CALLS ||
      (prepare && !prepared && job.preparations >= MAX_PREPARATIONS)) {
    const reason = issues.some(i => /^(http|provider)_429$/.test(i)) ? "rateLimited"
      : issues.includes("timeout") ? "timedOut"
      : issues.some(i => /^(http|provider)_|^step_failed$|^PLAN_CHANGED$|^NO_RELEASE$/.test(i)) ? "serviceUnavailable"
      : "invalidFeedback";
    const recoverable = !job.resume && (!stopped || providerFailure?.policy === "after_service_recovery");
    await stop(scheduled, reason, recoverable, delay ? dueAt : undefined);
    console.warn(JSON.stringify({ ...detail, event: "assessment_unavailable", reason, recoverable,
      autoRetry: false, recoveryPolicy: providerFailure?.policy, retryAt: recoverable && delay ? dueAt : undefined }));
    return true;
  }
  await commit(owned, scheduled);
  console.info(
    JSON.stringify({ ...detail, event: prepared ? "assessment_prepared" : "assessment_retry_scheduled", autoRetry: !prepared, dueAt,
      ...(prepared && { preparedAt: iso(Date.now()), scoringDueAt: dueAt }) })
  );
  return true;
}

const MAX_RUNNING = 3;
const COALESCE_MS = 50;

export function createAssessmentScheduler(
  readDue: typeof dueAssessments,
  run: (job: JobRecord, scan: ScanContext) => Promise<boolean>,
) {
  const running = new Set<string>();
  let scanning = false;
  let draining: Promise<void> | undefined;
  let drained: (() => void) | undefined;
  function checkDrain() {
    if (!scanning && !running.size) drained?.();
  }
  function drain() {
    if (!draining) {
      draining = new Promise<void>(resolve => { drained = resolve; });
      if (scheduled) clearTimeout(scheduled);
      scheduled = undefined;
      requested = undefined;
      checkDrain();
    }
    return draining;
  }
  let requested: WakeReason | undefined;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let scanNumber = 0;
  let lastScan = 0;
  let lastHeartbeat = 0;
  let scanFailures = 0;

  // Keep one pending wake-up while a scan is running or all slots are busy.
  function schedule() {
    if (draining || !requested || scheduled || scanning || running.size >= MAX_RUNNING) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      void tick();
    }, COALESCE_MS);
    scheduled.unref?.();
  }
  function wake(reason: WakeReason) {
    if (draining) return;
    requested ??= reason;
    schedule();
  }
  async function dispatch(job: JobRecord, id: string, scan: ScanContext) {
    let changed = false;
    try {
      changed = await run(job, scan);
    } catch (error) {
      if (!(error instanceof AssessmentError && error.status === 409))
        console.warn(JSON.stringify({
          event: "assessment_worker_interrupted", requestId: job.assessmentJob.requestId, evaluationId: id,
        }));
    } finally {
      // A prepared job may immediately become eligible with the same ID.
      running.delete(id);
      checkDrain();
      if (changed) wake("released");
      else schedule();
    }
  }
  async function tick() {
    if (draining) return;
    const now = Date.now();
    if (now - lastHeartbeat >= APPLICATION_EVALUATION_LEASE_MS) {
      console.info(JSON.stringify({
        event: "assessment_worker_health", running: running.size, scanning, scanFailures, scanNumber,
        lastScanAt: lastScan ? iso(lastScan) : null,
      }));
      lastHeartbeat = now;
    }
    if (scanning || running.size >= MAX_RUNNING) return;
    if (scheduled) clearTimeout(scheduled);
    scheduled = undefined;
    const scanReason = requested ?? "timer";
    requested = undefined;
    scanning = true;
    try {
      const scanStartedAt = iso(now);
      scanNumber++;
      const due = await readDue(scanStartedAt);
      if (draining) return;
      lastScan = Date.now();
      if (scanFailures) console.info(JSON.stringify({ event: "assessment_scan_recovered", scanFailures }));
      scanFailures = 0;
      for (const job of due) {
        const id = job.evaluation!.id;
        if (running.has(id)) continue;
        running.add(id);
        void dispatch(job, id, { scanReason, scanNumber, scanStartedAt, workerRunning: running.size });
        if (running.size >= MAX_RUNNING) break;
      }
    } catch {
      console.warn(JSON.stringify({ event: "assessment_scan_failed", scanFailures: ++scanFailures }));
    } finally {
      scanning = false;
      checkDrain();
      schedule();
    }
  }
  return { tick, wake, drain };
}

type StopAssessmentWorker = (deadline?: number) => Promise<void>;
type WorkerHost = typeof globalThis & {
  __lgAssessmentStop?: StopAssessmentWorker;
  __lgAssessmentShutdown?: { draining: boolean; drain?: StopAssessmentWorker };
  __lgAssessmentTimer?: ReturnType<typeof setInterval>;
  __lgAssessmentWake?: (reason: WakeReason) => void;
};

// Route handlers and instrumentation can be bundled separately by Next.js.
// The timer remains authoritative across restarts, other instances and missed notifications.
export function notifyAssessmentWorker(reason: "queued" | "resumed") {
  (globalThis as WorkerHost).__lgAssessmentWake?.(reason);
}

export function startAssessmentWorker(): StopAssessmentWorker | undefined {
  const host = globalThis as WorkerHost;
  if (
    host.__lgAssessmentShutdown?.draining ||
    process.env.NODE_ENV === "test" ||
    (!persistenceEnabled() &&
      !["local", "fs", "filesystem"].includes((process.env.STORAGE_BACKEND || "").toLowerCase()))
  )
    return;
  if (host.__lgAssessmentStop) return host.__lgAssessmentStop;
  const retiring = new AbortController();
  const scheduler = createAssessmentScheduler(dueAssessments, (job, scan) => runScannedJob(job, scan, retiring.signal));
  // Do not carry a submitting request's async context into other learners' jobs.
  host.__lgAssessmentWake = AsyncLocalStorage.bind(scheduler.wake);
  host.__lgAssessmentTimer = setInterval(() => void scheduler.tick(), 2000);
  host.__lgAssessmentTimer.unref?.();
  let draining: Promise<void> | undefined;
  const stop: StopAssessmentWorker = deadline => {
    if (!draining) {
      clearInterval(host.__lgAssessmentTimer);
      delete host.__lgAssessmentWake;
      const abort = deadline === undefined ? undefined : setTimeout(
        () => retiring.abort(),
        Math.max(0, deadline - Number(process.hrtime.bigint()) / 1e6 - 1000)
      ).unref();
      draining = scheduler.drain().finally(() => clearTimeout(abort));
    }
    return draining;
  };
  host.__lgAssessmentStop = stop;
  if (host.__lgAssessmentShutdown) host.__lgAssessmentShutdown.drain = stop;
  return stop;
}
