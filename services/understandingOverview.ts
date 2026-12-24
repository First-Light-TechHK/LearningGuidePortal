import type { UnderstandingOverviewDisplay } from "@/contracts/understanding-overview";
import { listLessonAssessments } from "@/repositories/lessonAssessmentRepository";
import { assessmentContext, assessmentStorageLanguage, assessmentVariant, assessmentWasCompleted, summariseAssessment } from "./lessonAssessmentService";
import { lessonAssessmentAvailability } from "@/lib/lessonResources";
import { localizedTitle } from "@/lib/courseTitles";
import { lessonOrdinal } from "@/lib/courseSyllabus";

export async function getUnderstandingOverview(userId: string, courseId: string, locale?: string): Promise<UnderstandingOverviewDisplay> {
  const { course } = await assessmentContext(userId, courseId);
  const records = await listLessonAssessments(userId, course.id);
  const sourceLessons = course.sections.flatMap(section => section.lessons);
  let completed = 0, total = 0;
  const lessons = sourceLessons.map((source, index) => {
    const { lesson, contentLanguage } = assessmentVariant(course, source, locale);
    const available = lessonAssessmentAvailability(lesson);
    const current = records.filter(record =>
      record.lessonId === lesson.id &&
      record.contentLanguage === assessmentStorageLanguage(
        course, lesson.id, record.kind, contentLanguage, records, record.applicationQuestionId
      )
    );
    const knowledgeRecord = available.knowledge > 0
      ? current.find(record => record.kind === "knowledge") : undefined;
    const knowledge = summariseAssessment(knowledgeRecord, "knowledge", available.knowledge);
    const questions = lesson.assessments?.application?.questions;
    const applicationRecords = available.application ? current.filter(record => record.kind === "application" &&
      (questions?.length
        ? questions.some(question => record.applicationQuestionId === (question.id === "legacy" ? undefined : question.id))
        : !record.applicationQuestionId)) : [];
    const applicationRecord = applicationRecords.find(record => !record.applicationQuestionId);
    let application = summariseAssessment(applicationRecord, "application", Number(available.application), Boolean(lesson.assessments));
    let applicationCompleted = assessmentWasCompleted(applicationRecord);
    if (available.application && questions?.length) {
      const forQuestion = (id: string) => applicationRecords.find(record =>
        record.applicationQuestionId === (id === "legacy" ? undefined : id));
      applicationCompleted = questions.every(question => assessmentWasCompleted(forQuestion(question.id)));
      const answered = questions.filter(question => forQuestion(question.id)?.attempt.phase === "submitted").length;
      application = {
        ...application, total: questions.length, answered,
        percent: Math.floor(answered / questions.length * 100),
        status: answered === questions.length ? "completed" : applicationRecords.length ? "in_progress" : "not_started"
      };
    }
    const knowledgeCompleted = assessmentWasCompleted(knowledgeRecord);
    if (available.knowledge > 0) { total++; if (knowledgeCompleted) completed++; }
    if (available.application) { total++; if (applicationCompleted) completed++; }
    const state = (available.knowledge > 0 || available.application) &&
      (!available.knowledge || knowledgeCompleted) && (!available.application || applicationCompleted) ? "completed" : "current";
    const ordinal = lessonOrdinal(source, index);
    return {
      id: lesson.id, number: typeof ordinal === "number" ? String(ordinal).padStart(2, "0") : ordinal,
      title: locale ? localizedTitle(lesson.title, lesson.titlesByLanguage, locale) : lesson.title,
      state, knowledge, application
    } as UnderstandingOverviewDisplay["lessons"][number];
  });
  return { lessons, completed, total, percent: total ? Math.floor(completed / total * 100) : 0 };
}
