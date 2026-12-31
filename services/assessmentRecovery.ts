import { createHash } from "node:crypto";
import type { InternalRecord } from "@/repositories/lessonAssessmentRepository";
import { observeProvider, readProviderObservation } from "@/repositories/assessmentAvailability";
import { validAssessmentProof, type AssessmentStep } from "./ksTutorClient";

export const MAX_CALLS = 4;
export const MAX_PREPARATIONS = 3;
type Job = NonNullable<InternalRecord["assessmentJob"]>;

export function answerHash(answer: string, locale: string) {
  return createHash("sha256").update(JSON.stringify([answer, locale])).digest("hex");
}

// A provider refusal is not an HTTP 403 from the Portal or KS access layer.
// Old workers only recorded an issue code. Require a complete checkpoint and
// a newer positive observation, never infer the reason from the status alone.
function legacyRefusal(job: Job) {
  return !job.providerFailure && job.issues.includes("provider_403") &&
    job.issues.every(issue => issue === "provider_403" || issue === "teaching_incomplete");
}

export async function waitingForProvider(record: InternalRecord) {
  const job = record.assessmentJob!;
  const failure = job.providerFailure;
  const gated = failure?.policy === "after_service_recovery" || legacyRefusal(job);
  if (!gated && !failure?.scope) return false;
  const failedAt = failure?.failedAt ?? Date.parse(record.updatedAt);
  try {
    const state = await readProviderObservation(record);
    if (!gated) return !!state && state.scope === failure?.scope && !state.available;
    if (state && failure?.scope && state.scope !== failure.scope) return true;
    if (state && state.at > failedAt && state.at <= Date.now()) return !state.available;
    // Only an explicit budget reset supplied by the upstream can reopen
    // without a successful request. A generic backoff is not proof of health.
    return !(failure?.category === "provider_budget" && failure.resetAt && failure.resetAt <= Date.now());
  } catch {
    console.warn(JSON.stringify({event:"assessment_health_read_failed", evaluationId:record.evaluation?.id}));
    return true;
  }
}

export async function observeStep(record: InternalRecord, step: AssessmentStep, dispatched: number, received: number) {
  if (!step.providerScope || (!step.providerSucceeded && step.recoveryPolicy !== "after_service_recovery")) return;
  try {
    await observeProvider(record, { scope: step.providerScope, available: !!step.providerSucceeded,
      at: step.providerSucceeded ? dispatched : received });
  } catch {
    // Never discard an earned result because the separate readiness hint failed.
    console.warn(JSON.stringify({event:"assessment_health_write_failed", evaluationId:record.evaluation?.id}));
  }
}

export async function assessmentRecovery(record: InternalRecord) {
  const job = record.assessmentJob, evaluation = record.evaluation, progress = evaluation?.progress;
  if (!job || job.resume || job.dueAt || job.leaseId || !evaluation || !progress || progress.stage !== "unavailable" ||
      evaluation.status !== "failed" || evaluation.result || record.attempt.kind !== "application" ||
      record.attempt.phase !== "answer" || !evaluation.locale || !evaluation.questionParagraphs?.length ||
      evaluation.requestHash !== answerHash(record.attempt.answer, evaluation.locale) ||
      record.submissions?.find(s => s.id === evaluation.id)?.answer !== record.attempt.answer ||
      !Number.isInteger(job.attempts) || job.attempts < 0 || job.attempts > MAX_CALLS ||
      !Number.isInteger(job.preparations) || job.preparations < 0 || job.preparations > MAX_PREPARATIONS ||
      !Array.isArray(job.issues) || !Array.isArray(job.accepted) || !Array.isArray(progress.rows) ||
      !Array.isArray(progress.dimensions) || job.accepted.length !== progress.rows.length ||
      new Set(job.accepted.map(row => row?.key)).size !== job.accepted.length ||
      new Set(progress.rows.map(row => row?.key)).size !== progress.rows.length ||
      progress.rows.some(row => !row || !progress.dimensions.some(d => d && d.key === row.key && d.name === row.name) ||
        !job.accepted.some(prior => prior && prior.key === row.key && prior.name === row.name &&
          prior.result === row.result && prior.process === row.process && prior.reason === row.reason &&
          typeof prior.evidence === "string" && prior.evidence.trim() && validAssessmentProof(prior))) ||
      (progress.dimensions.length && (evaluation.releaseId === undefined || (evaluation.courseSource && !progress.bindingId))))
    return;
  const legacy = legacyRefusal(job);
  const gated = job.providerFailure?.policy === "after_service_recovery";
  const retryAt = gated ? job.providerFailure?.retryAt : job.recovery?.retryAt;
  if (job.providerFailure?.policy === "never" || (!job.recovery && !legacy && !gated) ||
      (gated && (evaluation.failureReason !== "serviceUnavailable" || !Number.isFinite(job.providerFailure?.failedAt))) ||
      (legacy && (evaluation.failureReason !== "serviceUnavailable" || !progress.dimensions.length ||
        !progress.bindingId || !Number.isFinite(Date.parse(record.updatedAt)))) ||
      (retryAt && !Number.isFinite(Date.parse(retryAt)))) return;
  return {
    ...(retryAt && { retryAt }),
    ...(await waitingForProvider(record) && { waitingForService: true as const }),
  };
}
