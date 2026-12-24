import { getMessages } from "@/lib/i18n/messages";

export type TutorErrorKey = keyof ReturnType<typeof getMessages>["learning"]["tutorErrors"];

/**
 * REQ-0140: what the learner reads when an AI Tutor request fails. The API
 * answers with `{ ok:false, code, error }` JSON (or plain text from the KS
 * proxy); that body is for logs, never for the learner, so the chat only ever
 * shows one of these fixed, localised lines. `status` is null when no HTTP
 * answer arrived (network error, or the stream broke after it started).
 */
export function tutorErrorKey(status: number | null, body: string): TutorErrorKey {
  let code = "";
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    if (parsed && typeof parsed.code === "string") code = parsed.code;
  } catch {
    // Not JSON: decide by status alone.
  }
  if (code === "AI_TUTOR_OFFLINE") return "offline";
  if (code === "AI_TUTOR_CONVERSATION_CHANGED") return "changed";
  if (code === "KS_TUTOR_IN_PROGRESS" || code === "CONVERSATION_BUSY") return "busy";
  if (code === "AI_TUTOR_UPSTREAM_TIMEOUT" || code === "KS_HTTP_504") return "timeout";
  if (code === "KS_TUTOR_STREAM_ERROR" || code === "KS_TUTOR_EMPTY_STREAM") return "interrupted";
  if (code === "AI_TUTOR_UNAVAILABLE" || code === "TUTOR_COURSE_MAPPING_CONFLICT" || code === "KS_TUTOR_NOT_CONFIGURED" ||
      code === "AI_TUTOR_UPSTREAM_UNAVAILABLE" || code === "KS_TUTOR_UNAVAILABLE") return "unavailable";
  switch (status) {
    case 400: return "tooLong";
    case 401: return "signIn";
    case 403: return "noAccess";
    case 404: return "notFound";
    case 429: return "rateLimited";
    case 503: return "unavailable";
    case 504: return "timeout";
    default: return "generic";
  }
}

export function tutorErrorMessage(locale: "en-GB" | "zh-CN", status: number | null, body: string): string {
  if (status === 429) {
    try {
      const wait = JSON.parse(body)?.retryAfterMs;
      if (typeof wait === "number" && Number.isFinite(wait) && wait > 0) {
        const seconds = Math.ceil(wait / 1000);
        return locale === "zh-CN" ? `请等待约 ${seconds} 秒后重试。` : `Please try again in about ${seconds} ${seconds === 1 ? "second" : "seconds"}.`;
      }
    } catch { /* Older endpoints may return plain text. */ }
  }
  return getMessages(locale).learning.tutorErrors[tutorErrorKey(status, body)];
}

/** Thrown inside TutorChat for a non-OK answer, so the catch knows the status and body. */
export class TutorRequestError extends Error {
  constructor(readonly status: number | null, readonly body: string) {
    super("AI Tutor request failed.");
    this.name = "TutorRequestError";
  }
}
