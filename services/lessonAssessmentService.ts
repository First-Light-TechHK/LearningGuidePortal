import type { Locale } from "@/lib/i18n/config";
import { lessonSlots } from "@/lib/courseSyllabus";
import { normaliseApplicationResponseBand } from "@/contracts/application-assessment";
import { createHash } from "node:crypto";
import { AssessmentError, parseAssessmentWrite, type AssessmentKind, type AssessmentStatus, type AssessmentSummary, type SavedAssessment } from "@/contracts/lesson-assessment";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { readAssessmentCourseAccess, type ProductCourse, type ProductLesson } from "@/services/productStore";
import { listLessonAssessments, publicAssessment, readTutorSession, saveLessonAssessment } from "@/repositories/lessonAssessmentRepository";
import { getKnowledgeTestSamples } from "@/lib/knowledgeTestSamples";
import { reviewKnowledgeResponses } from "@/lib/knowledgeTest";
import { lessonAssessmentAvailability } from "@/lib/lessonResources";
import { lessonEffectiveLanguage } from "@/lib/effectiveLanguage";
import { assessmentRecovery } from "./assessmentRecovery";

// Bind a mounted editor to its original learner without storing account or session credentials.
export function assessmentOwner(userId: string, expected: string | null) {
  const owner = createHash("sha256").update("assessment:" + userId).digest("hex");
  if (expected !== null && expected !== owner) throw new AssessmentError("ASSESSMENT_UNAUTHORISED", 401);
  return owner;
}

export async function assessmentContext(userId: string, courseId: string) {
  const access = await readAssessmentCourseAccess(courseId, userId);
  if (access === undefined) throw new AssessmentError("ASSESSMENT_UNAVAILABLE", 503);
  if (!access || access.course.status !== "published") throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  if (!access.entitled) throw new AssessmentError("ASSESSMENT_FORBIDDEN", 403);
  return { course: access.course };
}
export function summariseAssessment(record: SavedAssessment | undefined, kind: AssessmentKind, total = kind === "knowledge" ? getKnowledgeTestSamples("en-GB").length : 1, authored = false): AssessmentSummary {
  if (!record) return { status: "not_started", answered: 0, total, percent: 0, score: null, latestResult: null };
  if (record.attempt.kind === "knowledge") {
    const result = reviewKnowledgeResponses(record.attempt.responses);
    const answered = record.attempt.responses.filter(response => response.rating !== null).length;
    return { status: result.complete ? "completed" : "in_progress", answered, total, percent: Math.floor(answered / total * 100), score: result.complete ? result.percent : null, latestResult: result.complete ? result.percent : record.latestResult?.score ?? null };
  }
  const submitted = record.attempt.phase === "submitted";
  const band = record.evaluation?.progress ? undefined : record.evaluation?.result?.feedback.overallBand || record.latestResult?.band;
  return { status: submitted ? "completed" : "in_progress", answered: submitted ? 1 : 0, total, percent: submitted ? 100 : 0, score: null, latestResult: band ? normaliseApplicationResponseBand(band) : null };
}

export function assessmentWasCompleted(record: SavedAssessment | undefined) {
  return Boolean(record && (record.latestResult || record.completedAt || (record.attempt.kind === "knowledge" ? reviewKnowledgeResponses(record.attempt.responses).complete : record.attempt.phase === "submitted")));
}

export function assessmentVariant(course: ProductCourse, lesson: ProductLesson, locale?: string) {
  const defaultLanguage = course.defaultContentLanguage || "en-GB";
  const language = lessonEffectiveLanguage(course, lesson, locale ?? defaultLanguage);
  return {
    lesson: lessonForLanguage(lesson, language, defaultLanguage),
    contentLanguage: language === defaultLanguage ? undefined : language,
    effectiveLanguage: language,
  };
}

// Legacy default-language records use an unqualified key. New course applications always
// keep the actual language so a later default-language switch cannot move an attempt.
export function assessmentStorageLanguage(course: ProductCourse, lessonId: string, kind: AssessmentKind, selected: string | undefined, records: SavedAssessment[], questionId?: string) {
  if (kind !== "application" || course.origin !== "admin") return selected;
  const language = selected ?? course.defaultContentLanguage ?? "en-GB";
  // Language migration is independent for each question. A new question must
  // never hide the unqualified historical record of the legacy question.
  const storedQuestionId = questionId === "legacy" ? undefined : questionId;
  const attempts = records.filter(item => item.lessonId === lessonId && item.kind === kind &&
    item.applicationQuestionId === storedQuestionId);
  if (attempts.some(item => item.contentLanguage === language)) return language;
  const old = attempts.find(item => item.contentLanguage === undefined);
  if (storedQuestionId === undefined && old && (old.evaluation?.courseSource ? old.evaluation.courseSource.contentLanguage === language : !selected)) return undefined;
  return language;
}

export function knowledgeAssessmentRevision(lesson: ProductLesson, language: Locale) {
  const questions = lesson.assessments?.knowledge ?? getKnowledgeTestSamples(language);
  return createHash("sha256").update(JSON.stringify(questions.map(({ id, prompt, referenceAnswer }) =>
    [id, prompt, referenceAnswer]))).digest("hex");
}

function assessmentLesson(course: ProductCourse, lessonId: string, kind: AssessmentKind, locale?: string) {
  const lesson = lessonSlots(course).find(item => item?.id === lessonId);
  if (!lesson) throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  const variant = assessmentVariant(course, lesson, locale);
  if (!lessonAssessmentAvailability(variant.lesson)[kind]) throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  return variant;
}

async function selectAssessment(userId: string, course: ProductCourse, lessonId: string, kind: AssessmentKind, locale?: string, questionId?: string, requireQuestion = false) {
  const { lesson, contentLanguage: selected, effectiveLanguage } = assessmentLesson(course, lessonId, kind, locale);
  const selectedQuestion = kind === "application" && (questionId || requireQuestion)
    ? validateApplicationQuestion(lesson, questionId) : undefined;
  const records = await listLessonAssessments(userId, course.id, {
    lessonId, kind, questionId,
    contentLanguage: assessmentStorageLanguage(course, lessonId, kind, selected, [], questionId),
    includeLegacy: kind === "application" && course.origin === "admin",
  });
  const contentLanguage = assessmentStorageLanguage(course, lessonId, kind, selected, records, questionId);
  const data = records.find(record => record.contentLanguage === contentLanguage) ?? null;
  return { lesson, effectiveLanguage, contentLanguage, selectedQuestion, data };
}

export async function readApplicationAttempt(userId: string, courseId: string, lessonId: string, locale: string, questionId: unknown, action: "submit" | "tutor") {
  const { course } = await assessmentContext(userId, courseId);
  if (questionId !== undefined && (typeof questionId !== "string" || !questionId)) throw new AssessmentError("ASSESSMENT_INVALID");
  const attempt = await selectAssessment(userId, course, lessonId, "application", locale, questionId, action === "submit");
  return { course, questionId, ...attempt };
}

export async function readAssessment(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, locale?: string, questionId?: string) {
  return (await readAssessmentBundle(userId, courseId, lessonId, kind, locale, questionId)).data;
}

// The worker also increments version on claims and retries. Only publish a
// snapshot when the learner-visible data changes, even if row count is stable.
export async function readApplicationStatus(userId: string, courseId: string, lessonId: string, locale: string | undefined, params: URLSearchParams, questionId?: string): Promise<AssessmentStatus> {
  const id = params.get("evaluationId");
  if (!id || id.length > 100) throw new AssessmentError("ASSESSMENT_INVALID");
  const { course } = await assessmentContext(userId, courseId);
  const { data: record } = await selectAssessment(userId, course, lessonId, "application", locale, questionId);
  const evaluation = record?.evaluation;
  if (!record || !evaluation || evaluation.id !== id) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  const result: AssessmentStatus = { evaluationId: id, status: evaluation.status, version: record.version };
  const progress = evaluation.progress;
  if (evaluation.status !== "pending" || !progress) return result;
  const { dimensions, rows, referenceAnswer, bindingId, stage } = progress;
  const progressToken = createHash("sha256").update(JSON.stringify([dimensions, rows, referenceAnswer, bindingId])).digest("hex");
  const unchanged = params.get("knownVersion") === String(record.version) || params.get("progressToken") === progressToken;
  return { ...result, stage, progressToken, ...(evaluation.delayed && { delayed: true }),
    ...(evaluation.teachingPending && { teachingPending: true }),
    ...(!unchanged && { progress: { dimensions, rows, referenceAnswer, bindingId, stage } }) };
}

export function validateApplicationQuestion(lesson: ProductLesson, questionId?: string) {
  const questions = lesson.assessments?.application?.questions;
  if (questionId ? !questions?.some(q => q.id === questionId) : (questions?.length ?? 0) > 0)
    throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  return questions?.find(q => q.id === questionId);
}
export async function readAssessmentBundle(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, locale?: string, questionId?: string) {
  const { course } = await assessmentContext(userId, courseId);
  const { lesson, contentLanguage, data: initial, effectiveLanguage } = await selectAssessment(userId, course, lessonId, kind, locale, questionId);
  let data = initial;
  // Recheck only the requested failed attempt. Keep the overview and status poll cheap.
  if (kind === "application" && data?.evaluation?.status === "failed" && data.evaluation.progress) {
    const stored = await readTutorSession(userId, course.id, lessonId, contentLanguage, questionId);
    data = stored ? publicAssessment(stored) : null;
    if (stored && data?.evaluation?.status === "failed") {
      delete data.evaluation.recovery;
      if (stored.assessmentJob?.userId === userId && stored.assessmentJob.courseId === course.id &&
          stored.assessmentJob.contentLanguage === effectiveLanguage) {
        const recovery = await assessmentRecovery(stored);
        if (recovery) data.evaluation.recovery = recovery;
      }
    }
  }
  const definition = lesson.assessments;
  const result = {
    data,
    learningLanguage: effectiveLanguage,
    ...(kind === "knowledge" && { knowledgeRevision: knowledgeAssessmentRevision(lesson, effectiveLanguage) }),
  };
  return {
    ...result,
    ...(definition && { definition: {
      ...definition,
      application: definition.application ? { ...definition.application, reference: [],
        ...(definition.application.questions ? { questions: definition.application.questions.map(q => ({ ...q, reference: [] })) } : {}),
        ...(course.origin === "admin" ? { revision: definition.application.revision ?? course.adminPublishedVersionId } : {}) } : null,
    } }),
  };
}

export async function writeAssessment(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, value: unknown, locale?: string, questionId?: string) {
  const input = parseAssessmentWrite(value);
  if (kind !== input.attempt.kind) throw new AssessmentError("ASSESSMENT_INVALID");
  const { course } = await assessmentContext(userId, courseId);
  const { lesson, contentLanguage, effectiveLanguage, data: existing } = await selectAssessment(userId, course, lessonId, kind, locale, questionId, true);
  const attempt = input.attempt;
  const replacing = (value as { replacing?: unknown }).replacing;
  if (attempt.kind === "application" &&
      (attempt.phase !== "answer" || (replacing !== undefined && (typeof replacing !== "string" || !replacing)))) {
    throw new AssessmentError("ASSESSMENT_INVALID");
  }
  const review = attempt.kind === "knowledge" ? reviewKnowledgeResponses(attempt.responses) : undefined;
  let knowledgeRevision: string | undefined;
  const displayedRevision = attempt.kind === "knowledge" ? (value as { knowledgeRevision?: unknown }).knowledgeRevision : undefined;
  if (attempt.kind === "knowledge") {
    knowledgeRevision = knowledgeAssessmentRevision(lesson, effectiveLanguage);
    if (displayedRevision !== undefined && displayedRevision !== knowledgeRevision) {
      throw new AssessmentError("ASSESSMENT_SOURCE_CHANGED", 409);
    }
    const count = lessonAssessmentAvailability(lesson).knowledge;
    if (attempt.responses.length !== count || attempt.index < 0 || attempt.index >= count || (attempt.phase === "result" && !review?.complete)) throw new AssessmentError("ASSESSMENT_INVALID");
  }
  const finished = review?.complete ?? (attempt.phase === "submitted");
  const timestamp = new Date().toISOString();
  const latestResult = finished ? {completedAt:timestamp,score:review?.percent ?? null}
    : existing?.latestResult || (existing?.completedAt ? {completedAt:existing.completedAt,score:summariseAssessment(existing,kind).score} : undefined);
  const record: SavedAssessment = { ...(knowledgeRevision && { knowledgeRevision }), ...(questionId && questionId !== "legacy" ? { applicationQuestionId: questionId } : {}), ...(contentLanguage ? { contentLanguage } : {}), ...((existing?.submissions || existing?.evaluation?.result) ? {submissions:existing?.submissions || [{id:existing!.evaluation!.id,answer:existing!.evaluation!.result!.yourAnswer,submittedAt:existing!.updatedAt,result:existing!.evaluation!.result}]} : {}), lessonId, kind, version: input.expectedVersion + 1, attempt, updatedAt: timestamp, completedAt: finished ? existing?.completedAt || timestamp : null, ...(latestResult ? {latestResult} : {}) };
  const draft = attempt.kind === "application" ? { replacing: typeof replacing === "string" ? replacing : undefined } : undefined;
  const hash = createHash("sha256").update(JSON.stringify({ ...input, knowledgeRevision: displayedRevision, replacing: draft?.replacing })).digest("hex");
  return saveLessonAssessment(userId, course.id, lessonId, kind, input.expectedVersion, input.clientEventId, hash, record, draft);
}
