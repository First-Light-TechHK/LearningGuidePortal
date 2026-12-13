import type { ProductCourse, ProductStudyEvent, ProductStudyRecord } from "@/contracts/product";
import type { StudyProgressInput } from "@/contracts/knowledge-progress";
import { isCourseLearningMode } from "@/contracts/course-learning-mode";
import { lessonForLanguage } from "@/lib/adminCourseAdapter";
import { courseKnowledgePoints } from "@/lib/knowledgeProgress";
import { lessonPreviewLimit, previewVideoAllowed, videoSegmentRoots } from "@/lib/lessonVideoSegments";
import { textLessonPreviewPolicy } from "@/lib/textLessonPreview";

type EventInput = StudyProgressInput & { userId: string };

export function publicFirstLesson(course: ProductCourse) {
  if (course.adminHidden) return null;
  const firstLesson = course.sections.flatMap((section) => section.lessons)[0];
  return firstLesson?.isPublic ? firstLesson : null;
}

// Course identity and entitlement are checked in the caller's transaction.
// Resolve the actual language and the final point before deciding whether to persist.
export function validateStudyTarget(course: ProductCourse, input: EventInput, access: "paid" | "preview") {
  if (access === "preview" && (course.adminHidden || input.event === "complete")) throw new Error("Preview lessons cannot be completed.");
  const lesson = course.sections.flatMap((section) => section.lessons).find((item) => item.id === input.lessonId);
  if (!lesson) throw new Error("Lesson not found.");
  if (input.learningMode !== undefined && !isCourseLearningMode(input.learningMode)) throw new Error("Invalid learning mode.");
  if (input.completeLesson !== undefined && typeof input.completeLesson !== "boolean") throw new Error("Invalid lesson completion.");
  if (input.completeLesson) {
    if (input.event !== "complete" || !input.learningMode) throw new Error("A learning mode and complete event are required for lesson completion.");
    const finalPoint = courseKnowledgePoints(course, input.learningMode, input.contentLanguage).filter(point => point.lessonId === lesson.id).at(-1);
    if (!finalPoint) throw new Error("Knowledge point not found.");
    input = { ...input, contentId: finalPoint.contentId };
  }
  if (input.contentId !== undefined && input.contentId !== null && typeof input.contentId !== "string") throw new Error("Invalid content id.");
  if (input.contentId !== undefined && !input.learningMode) throw new Error("A learning mode is required for a knowledge point.");
  if (input.learningMode && !courseKnowledgePoints(course, input.learningMode, input.contentLanguage).some(point => point.lessonId === lesson.id && point.contentId === (input.contentId || null))) throw new Error("Knowledge point not found.");
  if (access === "preview" && publicFirstLesson(course)?.id !== lesson.id) throw new Error("This lesson is outside the preview range.");
  const localizedLesson = lessonForLanguage(lesson, input.contentLanguage || course.defaultContentLanguage || "", course.defaultContentLanguage);
  if (access === "preview" && input.learningMode === "text" && input.contentId && textLessonPreviewPolicy(localizedLesson.contents || [], localizedLesson.preview).points[input.contentId] === "locked") throw new Error("This point is outside the preview range.");
  const selected = localizedLesson.contents?.find(point => point.id === input.contentId && point.type === "video");
  if (access === "preview" && selected) {
    const cutoff = lessonPreviewLimit(localizedLesson.preview);
    if (!previewVideoAllowed(selected, cutoff)) throw new Error("This point is outside the preview range.");
  }
  const finalSegment = videoSegmentRoots(localizedLesson.contents ?? []).at(-1)?.videoSegment;
  if (!input.completeLesson && input.event === "complete" && input.learningMode !== "text" && finalSegment && selected?.videoSegment?.id !== finalSegment.id) {
    throw new Error("Only the final video segment can complete this lesson.");
  }
  if (access === "preview") return null;
  const duration = input.learningMode === "video" && localizedLesson.videoDurationSeconds != null
    ? localizedLesson.videoDurationSeconds : localizedLesson.durationMinutes * 60;
  return { input, duration };
}

type StudyChange = {
  input: EventInput;
  events: readonly ProductStudyEvent[];
  previous?: ProductStudyRecord;
  timestamp: string;
  eventId: string;
  recordId: string;
  lessonSeconds: number;
  courseSeconds: number;
};

// Deterministic from the authorised history. Replaying a command needs no clock,
// database or random ID generator, and never mutates a saved bookmark.
export function projectStudyEvent(change: StudyChange): { event: ProductStudyEvent; record: ProductStudyRecord } {
  const { input, events, previous, timestamp, recordId, eventId, lessonSeconds, courseSeconds } = change;
  let completed = false;
  let lastActivity: string | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.lessonId !== input.lessonId || event.event === "open") continue;
    lastActivity ??= event.createdAt;
    if (event.event === "complete") completed = true;
    if (input.event !== "complete" || completed) break;
  }
  const elapsed = lastActivity === undefined ? Infinity : (Date.parse(timestamp) - Date.parse(lastActivity)) / 1000;
  // An unparseable legacy clock must not turn a learner's accumulated time into NaN.
  const available = Number.isNaN(elapsed) ? 0 : Math.max(0, Math.floor(elapsed));
  const requested = Math.max(0, Math.round(input.seconds || 0));
  const seconds = input.event === "complete"
    ? completed ? 0 : Math.min(lessonSeconds, requested)
    : Math.min(300, requested, available);
  const event: ProductStudyEvent = { ...input, id: eventId, accessContext: "entitled", seconds, createdAt: timestamp };
  const record: ProductStudyRecord = {
    ...previous, id: recordId, userId: input.userId, courseId: input.courseId, accessContext: "entitled",
    startedAt: previous?.startedAt ?? timestamp, updatedAt: timestamp, currentLessonId: input.lessonId,
    totalSeconds: Math.min(courseSeconds, (previous?.totalSeconds ?? 0) + seconds),
    progress: 0, completedAt: null,
  };
  if (input.learningMode) {
    record.currentMode = input.learningMode;
    record.knowledgePositions = { ...record.knowledgePositions,
      [input.learningMode]: { lessonId: input.lessonId, contentId: input.contentId || null } };
  }
  delete record.highestProgress;
  return { event, record };
}
