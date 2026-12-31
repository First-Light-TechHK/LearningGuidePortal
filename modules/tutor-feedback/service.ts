import { checkEntitlement, getConversation, getProductCourse } from "@/services/productStore";
import type { TutorRunMetadata } from "@/contracts/product";
import { tutorCourseRef } from "@/services/ksTutorClient";
import { feedbackReasons, maxFeedbackTurns, selectedFeedbackTurns, selectFeedbackTurns } from "./feedback";

type FeedbackMessage = {
  role: "user" | "assistant"; id?: string; content: string; mode?: string;
  runtime?: TutorRunMetadata; turnNumber?: number; createdAt?: string;
};

export class FeedbackProblem extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function connection() {
  const token = process.env.TUTOR_FEEDBACK_SERVICE_TOKEN?.trim();
  if (process.env.TUTOR_FEEDBACK_ENABLED !== "true" || !token) return null;
  let base = process.env.TUTOR_FEEDBACK_BACKOFFICE_URL?.trim();
  if (!base && process.env.APP_ENV?.trim().toUpperCase() === "DEV") {
    const tutorBase = process.env.KS_TUTOR_BASE_URL?.trim();
    if (tutorBase && URL.canParse(tutorBase)) {
      const url = new URL(tutorBase);
      if (["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) base = tutorBase;
    }
  }
  if (!base) return null;
  return { base: base.replace(/\/+$/, ""), token };
}

export function tutorFeedbackAvailable() {
  return connection() !== null;
}

export async function submitTutorFeedback(userId: string, raw: unknown) {
  const config = connection();
  if (!config) throw new FeedbackProblem(403, "FEEDBACK_DISABLED");
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new FeedbackProblem(400, "INVALID_FEEDBACK");
  const { courseId, lessonId, conversationId, startId, endId, scope: legacyScope, answerIds, reason, note } = raw as Record<string, unknown>;
  const identifier = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,100}$/.test(value);
  if (!identifier(courseId) || !identifier(lessonId) || !identifier(conversationId) ||
    !feedbackReasons.some((value) => value === reason) || typeof note !== "string" || note.length > 2000) {
    throw new FeedbackProblem(400, "INVALID_FEEDBACK");
  }
  const selected = answerIds !== undefined;
  const scope = selected ? "selection" : legacyScope;
  if (selected) {
    if (conversationId.startsWith("assessment-") || startId !== undefined || endId !== undefined || legacyScope !== undefined ||
        !Array.isArray(answerIds) || !answerIds.length || answerIds.length > maxFeedbackTurns ||
        !answerIds.every(identifier) || new Set(answerIds).size !== answerIds.length) {
      throw new FeedbackProblem(400, "INVALID_FEEDBACK");
    }
  } else if (!identifier(startId) || !identifier(endId) || (scope !== "answer" && scope !== "range")) {
    throw new FeedbackProblem(400, "INVALID_FEEDBACK");
  }

  const course = await getProductCourse(courseId);
  const lesson = course?.sections.flatMap((section) => section.lessons).find((item) => item.id === lessonId);
  if (!course || !lesson || !(await checkEntitlement(userId, course.id)).allowed) throw new FeedbackProblem(403, "FEEDBACK_FORBIDDEN");
  const evaluationId = conversationId.startsWith("assessment-") ? conversationId.slice(11) : undefined;
  const conversation = evaluationId
    ? { id: conversationId, messages: await (await import("@/services/applicationTutorService")).assessmentFeedbackTurns(userId, course.id, lessonId, evaluationId) }
    : await getConversation(userId, conversationId, course.id, lessonId, "lecture");
  if (!conversation.messages || conversation.id !== conversationId) throw new FeedbackProblem(404, "FEEDBACK_CONVERSATION_MISSING");
  const selection = selected
    ? selectedFeedbackTurns<FeedbackMessage>(conversation.messages, answerIds as string[])
    : selectFeedbackTurns<FeedbackMessage>(conversation.messages, startId as string, endId as string);
  if (!selection) throw new FeedbackProblem(409, "FEEDBACK_RANGE_CHANGED");
  const content = selection.map(({ question, answer }) => ({
    id: answer.id, question: question.content, answer: answer.content,
    mode: answer.mode === "socratic" ? "SOCRATIC" : "LECTURE",
  }));
  if (content.some(turn => turn.question.length > 4000 || turn.answer.length > 60000) ||
      JSON.stringify(content).length > 100000) throw new FeedbackProblem(413, "FEEDBACK_RANGE_TOO_LARGE");
  const turns = content.map((turn, index) => {
    const { answer } = selection[index];
    // Keep the signed teaching state in Portal, including when an older client submits a range.
    const { releaseId, requestId, model, promptHash, trace } = answer.runtime ?? {};
    const linked = selected && requestId && trace?.run?.requestId === requestId &&
      trace.run.mode === turn.mode && (trace.run.releaseId ?? "") === (releaseId ?? "");
    return {
      ...turn,
      ...(selected && { turnNumber: answer.turnNumber, answeredAt: answer.createdAt }),
      runtime: answer.runtime && { releaseId, requestId, model, promptHash, ...(linked && { trace }) },
    };
  });
  if (!selected && JSON.stringify(turns).length > 100000) throw new FeedbackProblem(413, "FEEDBACK_RANGE_TOO_LARGE");
  try {
    const response = await fetch(`${config.base}/api/integration/ai-tutor/feedback`, {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
      body: JSON.stringify({ reporterId: userId, ...(evaluationId && {evaluationId}), externalId: course.slug,
        ...(selected && { courseRef: tutorCourseRef(course) }), lesson: lesson.title, conversationId, scope, reason, note: note.trim(), turns }),
    });
    if (!response.ok) throw new Error("Feedback was not saved.");
    const result = await response.json() as { success?: boolean; data?: { id?: string; reason?: string; note?: string } };
    if (result.success !== true || typeof result.data?.id !== "string") throw new Error("Missing feedback receipt.");
    if (selected && feedbackReasons.some(value => value === result.data?.reason) && typeof result.data.note === "string")
      return { id: result.data.id, reason: result.data.reason, note: result.data.note };
    return { id: result.data.id };
  } catch {
    throw new FeedbackProblem(503, "FEEDBACK_UNAVAILABLE");
  }
}
