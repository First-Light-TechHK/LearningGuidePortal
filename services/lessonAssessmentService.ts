import { normaliseApplicationResponseBand } from "@/contracts/application-assessment";
import { createHash } from "node:crypto";
import { APPLICATION_EVALUATION_LEASE_MS, AssessmentError, parseAssessmentWrite, type AssessmentKind, type AssessmentSummary, type SavedAssessment } from "@/contracts/lesson-assessment";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { checkEntitlement, getEnrolledCourse, type ProductCourse, type ProductLesson } from "@/services/productStore";
import { listLessonAssessments, saveLessonAssessment } from "@/repositories/lessonAssessmentRepository";
import { getKnowledgeTestSamples } from "@/lib/knowledgeTestSamples";
import { reviewKnowledgeResponses } from "@/lib/knowledgeTest";
import { lessonAssessmentAvailability } from "@/lib/lessonResources";

export async function assessmentContext(userId: string, courseId: string) {
  const course = await getEnrolledCourse(courseId, userId);
  if (!course || course.status !== "published") throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  if (!(await checkEntitlement(userId, course.id)).allowed) throw new AssessmentError("ASSESSMENT_FORBIDDEN", 403);
  return { course };
}
export function summariseAssessment(record: SavedAssessment | undefined, kind: AssessmentKind, total = kind === "knowledge" ? getKnowledgeTestSamples("en-GB").length : 1, authored = false): AssessmentSummary {
  if (!record) return { status: "not_started", answered: 0, total, percent: 0, score: null, latestResult: null };
  if (record.attempt.kind === "knowledge") {
    const result = reviewKnowledgeResponses(record.attempt.responses);
    const answered = record.attempt.responses.filter(response => response.rating !== null).length;
    return { status: result.complete ? "completed" : "in_progress", answered, total, percent: Math.floor(answered / total * 100), score: result.complete ? result.percent : null, latestResult: result.complete ? result.percent : record.latestResult?.score ?? null };
  }
  const submitted = record.attempt.phase === "submitted";
  const band = record.evaluation?.result?.feedback.overallBand || record.latestResult?.band;
  return { status: submitted ? "completed" : "in_progress", answered: submitted ? 1 : 0, total, percent: submitted ? 100 : 0, score: null, latestResult: band ? normaliseApplicationResponseBand(band) : null };
}

export function assessmentWasCompleted(record: SavedAssessment | undefined) {
  return Boolean(record && (record.latestResult || record.completedAt || (record.attempt.kind === "knowledge" ? reviewKnowledgeResponses(record.attempt.responses).complete : record.attempt.phase === "submitted")));
}

export function assessmentVariant(course: ProductCourse, lesson: ProductLesson, locale?: string) {
  const defaultLanguage = course.defaultContentLanguage || "en-GB";
  const language = locale && Object.prototype.hasOwnProperty.call(lesson.assessmentByLanguage ?? {}, locale) ? locale : defaultLanguage;
  return {
    lesson: lessonForLanguage(lesson, language, defaultLanguage),
    contentLanguage: language === defaultLanguage ? undefined : language
  };
}

function assessmentLesson(course: ProductCourse, lessonId: string, kind: AssessmentKind, locale?: string) {
  const lesson = course.sections.flatMap(section => section.lessons).find(item => item.id === lessonId);
  if (!lesson) throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  const variant = assessmentVariant(course, lesson, locale);
  if (!lessonAssessmentAvailability(variant.lesson)[kind]) throw new AssessmentError("ASSESSMENT_NOT_FOUND", 404);
  return variant;
}

export async function readAssessment(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, locale?: string) {
  return (await readAssessmentBundle(userId, courseId, lessonId, kind, locale)).data;
}

export async function readAssessmentBundle(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, locale?: string) {
  const { course } = await assessmentContext(userId, courseId);
  const { lesson, contentLanguage } = assessmentLesson(course, lessonId, kind, locale);
  const records = await listLessonAssessments(userId, course.id);
  const data = records.find(item => item.lessonId === lessonId && item.kind === kind && item.contentLanguage === contentLanguage) ?? null;
  return { data, ...(lesson.assessments ? { definition: lesson.assessments } : {}) };
}

export async function writeAssessment(userId: string, courseId: string, lessonId: string, kind: AssessmentKind, value: unknown, locale?: string) {
  const input = parseAssessmentWrite(value);
  if (kind !== input.attempt.kind) throw new AssessmentError("ASSESSMENT_INVALID");
  const { course } = await assessmentContext(userId, courseId);
  const { lesson, contentLanguage } = assessmentLesson(course, lessonId, kind, locale);
  const records = await listLessonAssessments(userId, course.id);
  const existing = records.find(item => item.lessonId === lessonId && item.kind === kind && item.contentLanguage === contentLanguage);
  const attempt = input.attempt;
  if (attempt.kind === "application") {
    if (attempt.phase !== "answer") throw new AssessmentError("ASSESSMENT_INVALID");
    if (existing?.evaluation?.status === "pending" && Date.now() - Date.parse(existing.evaluation.startedAt) < APPLICATION_EVALUATION_LEASE_MS) throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
  }
  if (attempt.kind === "knowledge") {
    const count = lessonAssessmentAvailability(lesson).knowledge;
    if (attempt.responses.length !== count || attempt.index < 0 || attempt.index >= count || (attempt.phase === "result" && !reviewKnowledgeResponses(attempt.responses).complete)) throw new AssessmentError("ASSESSMENT_INVALID");
  }
  const finished = attempt.kind === "knowledge" ? reviewKnowledgeResponses(attempt.responses).complete : attempt.phase === "submitted";
  const timestamp = new Date().toISOString();
  const latestResult = finished ? {completedAt:timestamp,score:attempt.kind==="knowledge"?reviewKnowledgeResponses(attempt.responses).percent:null}
    : existing?.latestResult || (existing?.completedAt ? {completedAt:existing.completedAt,score:summariseAssessment(existing,kind).score} : undefined);
  const record: SavedAssessment = { ...(contentLanguage ? { contentLanguage } : {}), ...((existing?.submissions || existing?.evaluation?.result) ? {submissions:existing?.submissions || [{id:existing!.evaluation!.id,answer:existing!.evaluation!.result!.yourAnswer,submittedAt:existing!.updatedAt,result:existing!.evaluation!.result}]} : {}), lessonId, kind, version: input.expectedVersion + 1, attempt, updatedAt: timestamp, completedAt: finished ? existing?.completedAt || timestamp : null, ...(latestResult ? {latestResult} : {}) };
  return saveLessonAssessment(userId, course.id, lessonId, kind, input.expectedVersion, input.clientEventId, createHash("sha256").update(JSON.stringify(input)).digest("hex"), record);
}
