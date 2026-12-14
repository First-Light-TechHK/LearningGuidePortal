import type { UnderstandingOverviewDisplay } from "@/contracts/understanding-overview";
import { listLessonAssessments } from "@/repositories/lessonAssessmentRepository";
import { assessmentContext, assessmentStorageLanguage, assessmentVariant, assessmentWasCompleted, summariseAssessment } from "./lessonAssessmentService";
import { lessonAssessmentAvailability } from "@/lib/lessonResources";
import { localizedTitle } from "@/lib/courseTitles";

export async function getUnderstandingOverview(userId: string, courseId: string, locale?: string): Promise<UnderstandingOverviewDisplay> {
  const { course } = await assessmentContext(userId, courseId);
  const records = await listLessonAssessments(userId, course.id);
  const courseLessons=course.sections.flatMap(section=>section.lessons);
  const variants = new Map(courseLessons.map(lesson => [lesson.id, assessmentVariant(course, lesson, locale)]));
  const currentRecords = records.filter(record => record.contentLanguage === assessmentStorageLanguage(
    course, record.lessonId, record.kind, variants.get(record.lessonId)?.contentLanguage, records
  ));
  const lessons = courseLessons.map((source, index) => {
    const { lesson } = variants.get(source.id)!;
    const knowledgeRecord = currentRecords.find(record => record.lessonId === lesson.id && record.kind === "knowledge");
    const applicationRecord = currentRecords.find(record => record.lessonId === lesson.id && record.kind === "application");
    const available = lessonAssessmentAvailability(lesson);
    const knowledge = summariseAssessment(knowledgeRecord, "knowledge", available.knowledge), application = summariseAssessment(applicationRecord, "application", Number(available.application), Boolean(lesson.assessments));
    const state = assessmentWasCompleted(knowledgeRecord) && assessmentWasCompleted(applicationRecord) ? "completed" : "current";
    return { id: lesson.id, number: String(index + 1).padStart(2, "0"), title: locale ? localizedTitle(lesson.title, lesson.titlesByLanguage, locale) : lesson.title, state, knowledge, application } as UnderstandingOverviewDisplay["lessons"][number];
  });
  const completed = lessons.reduce((count,lesson)=>count+( ["knowledge","application"] as const).filter(kind=>assessmentWasCompleted(currentRecords.find(record=>record.lessonId===lesson.id&&record.kind===kind))).length,0);
  const total=lessons.reduce((count,lesson)=>count+Number(lesson.knowledge.total>0)+Number(lesson.application.total>0),0);
  return { lessons, completed, total, percent: total ? Math.floor(completed / total * 100) : 0 };
}
