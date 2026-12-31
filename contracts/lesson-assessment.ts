import type { ApplicationFeedback, ApplicationReferenceAnswer, ApplicationAssessmentResult, ApplicationResponseBand, LegacyApplicationResponseBand } from "./application-assessment";
import { APPLICATION_TEST_ANSWER_LIMIT } from "./application-test";
import type { KnowledgeResponse } from "./knowledge-test";

export const APPLICATION_EVALUATION_LEASE_MS = 90_000;

export type AssessmentKind = "knowledge" | "application";
export type KnowledgeAttempt = { kind: "knowledge"; responses: KnowledgeResponse[]; index: number; phase: "question" | "answer" | "result" };
export type ApplicationAttempt = { kind: "application"; answer: string; phase: "answer" | "evaluating" | "submitted" };
export type AssessmentAttempt = KnowledgeAttempt | ApplicationAttempt;
export type AssessmentFailureReason = "courseMappingUnavailable" | "releaseUnavailable" | "tutorOffline" | "serviceUnavailable" | "serviceAccessDenied" | "timedOut" | "rateLimited" | "knowledgeUnavailable" | "modelConnectionFailed" | "modelUnavailable" | "invalidFeedback" | "resultSaveFailed";
export type AssessmentProgress = {
  stage: "queued" | "evaluating" | "repairing" | "retrying" | "unavailable";
  dimensions: { key: string; name: string }[];
  rows: NonNullable<ApplicationFeedback["dimensions"]>;
  referenceAnswer?: ApplicationReferenceAnswer;
  bindingId?: string;
};
export type AssessmentCourseSource = {
  assessmentId?: string;
  applicationQuestionId?: string;
  courseId: string;
  courseVersionId: string;
  lessonId: string;
  contentLanguage: string;
  discipline?: import("./application-assessment").ApplicationAssessmentRequest["discipline"];
};
type EvaluationState = {
  recovery?: { retryAt?: string; waitingForService?: true };
  delayed?: boolean;
  teachingPending?: boolean;
  progress?: AssessmentProgress;
  id: string;
  eventId: string;
  locale?: "en-GB" | "zh-CN";
  requestHash: string;
  status: "pending" | "failed" | "done";
  startedAt: string;
  questionParagraphs?: string[];
  courseSource?: AssessmentCourseSource;
  releaseId?: string | null;
  result?: ApplicationAssessmentResult;
  failureReason?: AssessmentFailureReason;
};
export type SavedAssessment = { knowledgeRevision?: string; applicationQuestionId?: string; contentLanguage?: string; submissions?: { id: string; answer: string; submittedAt: string; result?: ApplicationAssessmentResult }[]; evaluation?: EvaluationState; lessonId: string; kind: AssessmentKind; version: number; attempt: AssessmentAttempt; completedAt: string | null; updatedAt: string; evaluationStartedAt?: string | null; latestResult?: { completedAt: string; score: number | null; band?: ApplicationResponseBand | LegacyApplicationResponseBand } };
export type AssessmentStatus = {
  evaluationId: string;
  version: number;
  status: "pending" | "failed" | "done";
  stage?: AssessmentProgress["stage"];
  delayed?: boolean;
  teachingPending?: boolean;
  progressToken?: string;
  progress?: AssessmentProgress;
};
export type AssessmentWrite = { clientEventId: string; expectedVersion: number; attempt: AssessmentAttempt };
export type AssessmentSummary = { status: "not_started" | "in_progress" | "completed" | "submitted"; answered: number; total: number; percent: number; score: number | null; latestResult: number | ApplicationResponseBand | null };
export class AssessmentError extends Error {
  constructor(public code: "account_changed" | "ASSESSMENT_INVALID" | "ASSESSMENT_UNAUTHORISED" | "ASSESSMENT_FORBIDDEN" | "ASSESSMENT_NOT_FOUND" | "ASSESSMENT_SOURCE_CHANGED" | "ASSESSMENT_CONFLICT" | "ASSESSMENT_UNAVAILABLE" | "ASSESSMENT_EVALUATION_LIMIT" | "ASSESSMENT_RATE_LIMITED", public status = 400, public reason?: AssessmentFailureReason, public retryAfterMs?: number) { super(code); }
}

function isEventId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function assessmentEvent(input: Record<string, unknown>) {
  if (!isEventId(input.clientEventId) || !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 0)
    throw new AssessmentError("ASSESSMENT_INVALID");
  return { clientEventId: input.clientEventId, expectedVersion: Number(input.expectedVersion) };
}

export function parseAssessmentResume(input: Record<string, unknown>) {
  const { evaluationId, locale, questionId } = input;
  if (input.action !== "resume" || !isEventId(evaluationId) || (locale !== "zh-CN" && locale !== "en-GB") ||
      (questionId !== undefined && (typeof questionId !== "string" || !questionId || questionId.length > 100)) ||
      Object.keys(input).some(key => !["action", "evaluationId", "clientEventId", "expectedVersion", "locale", "questionId"].includes(key)))
    throw new AssessmentError("ASSESSMENT_INVALID");
  return { ...assessmentEvent(input), evaluationId, locale, questionId };
}

export function parseAssessmentWrite(value: unknown): AssessmentWrite {
  if (!value || typeof value !== "object") throw new AssessmentError("ASSESSMENT_INVALID");
  const input = value as Record<string, unknown>, attempt = input.attempt as Record<string, unknown> | undefined;
  const event = assessmentEvent(input);
  if (!attempt) throw new AssessmentError("ASSESSMENT_INVALID");
  let parsed: AssessmentAttempt;
  if (attempt.kind === "knowledge") {
    if (!Array.isArray(attempt.responses) || attempt.responses.length > 100 || !Number.isInteger(attempt.index) || !["question", "answer", "result"].includes(String(attempt.phase))) throw new AssessmentError("ASSESSMENT_INVALID");
    const responses = attempt.responses.map(response => {
      if (!response || typeof response.answer !== "string" || response.answer.length > 2000 || ![null, "right", "wrong"].includes(response.rating)) throw new AssessmentError("ASSESSMENT_INVALID");
      return { answer: response.answer, rating: response.rating } as KnowledgeResponse;
    });
    parsed = { kind: "knowledge", responses, index: Number(attempt.index), phase: attempt.phase as KnowledgeAttempt["phase"] };
  } else if (attempt.kind === "application") {
    if (typeof attempt.answer !== "string" || attempt.answer.length > APPLICATION_TEST_ANSWER_LIMIT || !["answer", "evaluating", "submitted"].includes(String(attempt.phase)) || (attempt.phase !== "answer" && !attempt.answer.trim())) throw new AssessmentError("ASSESSMENT_INVALID");
    parsed = { kind: "application", answer: attempt.answer, phase: attempt.phase as ApplicationAttempt["phase"] };
  } else throw new AssessmentError("ASSESSMENT_INVALID");
  return { ...event, attempt: parsed };
}
