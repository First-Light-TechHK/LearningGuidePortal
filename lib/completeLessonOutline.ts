import { expectedUserJsonHeaders } from "@/lib/expectedUser";
import type { CourseLearningMode } from "@/contracts/course-learning-mode";

export async function completeLessonOutline(endpoint: string, courseId: string, lessonId: string, learningMode: CourseLearningMode, clientEventId: string, contentLanguage?: "en-GB" | "zh-CN", ownerId?: string) {
  const response = await fetch(endpoint, { method: "POST", headers: expectedUserJsonHeaders(ownerId), body: JSON.stringify({
    courseId, lessonId, learningMode, ...(contentLanguage ? { contentLanguage } : {}), completeLesson: true, event: "complete", seconds: 0, clientEventId,
  }) });
  if (!response.ok) throw new Error("Lesson completion could not be saved.");
}
