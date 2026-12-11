import { checkEntitlement, getConversation, getProductCourse } from "@/services/productStore";
import { feedbackReasons, selectFeedbackTurns } from "./feedback";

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
  const { courseId, lessonId, conversationId, startId, endId, scope, reason, note } = raw as Record<string, unknown>;
  const identifier = (value: unknown): value is string => typeof value === "string" && /^[\w-]{1,100}$/.test(value);
  if (!identifier(courseId) || !identifier(lessonId) || !identifier(conversationId) || !identifier(startId) || !identifier(endId) ||
    (scope !== "answer" && scope !== "range") || !feedbackReasons.some((value) => value === reason) || typeof note !== "string" || note.length > 2000) {
    throw new FeedbackProblem(400, "INVALID_FEEDBACK");
  }

  const course = await getProductCourse(courseId);
  const lesson = course?.sections.flatMap((section) => section.lessons).find((item) => item.id === lessonId);
  if (!course || !lesson || !(await checkEntitlement(userId, course.id)).allowed) throw new FeedbackProblem(403, "FEEDBACK_FORBIDDEN");
  const conversation = await getConversation(userId, conversationId, course.id, lessonId, "lecture");
  if (conversation.id !== conversationId) throw new FeedbackProblem(404, "FEEDBACK_CONVERSATION_MISSING");
  const selection = selectFeedbackTurns(conversation.messages, startId, endId);
  if (!selection) throw new FeedbackProblem(409, "FEEDBACK_RANGE_CHANGED");
  const turns = selection.map(({ question, answer }) => ({
    id: answer.id, question: question.content, answer: answer.content,
    mode: answer.mode === "socratic" ? "SOCRATIC" : "LECTURE", runtime: answer.runtime,
  }));
  if (JSON.stringify(turns).length > 100000) throw new FeedbackProblem(413, "FEEDBACK_RANGE_TOO_LARGE");
  try {
    const response = await fetch(`${config.base}/api/integration/ai-tutor/feedback`, {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
      body: JSON.stringify({ reporterId: userId, externalId: course.slug, lesson: lesson.title, conversationId, scope, reason, note: note.trim(), turns }),
    });
    if (!response.ok) throw new Error("Feedback was not saved.");
    const result = await response.json() as { success?: boolean; data?: { id?: string } };
    if (result.success !== true || typeof result.data?.id !== "string") throw new Error("Missing feedback receipt.");
    return { id: result.data.id };
  } catch {
    throw new FeedbackProblem(503, "FEEDBACK_UNAVAILABLE");
  }
}
