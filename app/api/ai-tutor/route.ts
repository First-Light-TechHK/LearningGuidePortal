import { NextResponse } from "next/server";
import { matchesExpectedUser } from "@/lib/expectedUser";
import { createHash, randomUUID } from "node:crypto";
import { currentProductUserFromRequest } from "@/services/productAuth";
import {
  deleteConversation,
  getConversation,
  readEnrolledCourseAccess,
  resolveTutorSend,
  resetTutorConversation,
  saveTutorReplyIfUnchanged,
  trimLastTutorTurn,
  type ProductConversation,
  type TutorRunMetadata,
} from "@/services/productStore";
import { getTutorAvailability, getTutorWelcome, KsTutorError, streamTutorText, tutorCourseRef } from "@/services/ksTutorClient";
import type { Locale } from "@/lib/i18n/config";
import { requestOriginMatches } from "@/services/adminHost";
import { publishedCourseware, tutorCoursewareContext, validatedCoursewareQuestion } from "@/services/courseware";
import { parseCoursewareReply } from "@/modules/ai-tutor/courseware-reply";
import type { CoursewareCard, CoursewareSuggestion, TutorCoursewareEvent } from "@/contracts/courseware";

export const dynamic = "force-dynamic";

function jsonError(message: string, status: number, code?: string, retryAfterMs?: number) {
  const headers = retryAfterMs ? { "Retry-After": String(Math.ceil(retryAfterMs / 1000)) } : undefined;
  return NextResponse.json({ ok: false, code, error: message, retryAfterMs }, { status, headers });
}

async function tutorUser(request: Request) {
  const user = await currentProductUserFromRequest(request);
  if (!user) return jsonError("Sign in is required.", 401);
  if (!matchesExpectedUser(request, user.id)) return jsonError("The signed-in account has changed.", 403, "account_changed");
  return user;
}

async function tutorCourse(key: string, userId: string, lessonId?: string) {
  const access = await readEnrolledCourseAccess(key, userId);
  if (access.status === "unavailable") return jsonError("AI Tutor is currently unavailable.", 503, "AI_TUTOR_UNAVAILABLE");
  if (access.status !== "available" || access.course.status !== "published") return jsonError("Course not found.", 404);
  if (!access.entitled) return jsonError("Course access is required.", 403);
  const { course } = access;
  if (lessonId != null && lessonId !== "" && !course.sections.some(section =>
    section.lessons.some(lesson => lesson.id === lessonId),
  )) return jsonError("Lesson not found.", 404);
  return course;
}

async function tutorQuery(request: Request) {
  const user = await tutorUser(request);
  if (user instanceof Response) return user;
  const url = new URL(request.url);
  const lessonId = url.searchParams.get("lessonId") || undefined;
  const course = await tutorCourse(url.searchParams.get("courseId") || "", user.id, lessonId);
  if (course instanceof Response) return course;
  const mode = url.searchParams.get("mode") === "socratic" ? "socratic" : "lecture";
  return { user, course, lessonId, mode, url } as const;
}

export async function GET(request: Request) {
  const query = await tutorQuery(request);
  if (query instanceof Response) return query;
  const { user, course, lessonId, mode, url } = query;
  const ref = tutorCourseRef(course);
  const availability = await getTutorAvailability(ref, request.signal);
  if (availability.status === 409) {
    return jsonError("AI Tutor course mapping is ambiguous.", 409, "TUTOR_COURSE_MAPPING_CONFLICT");
  }
  if (!availability.reachable) {
    return jsonError("AI Tutor is currently unavailable.", 503, "AI_TUTOR_UNAVAILABLE");
  }
  if (!availability.online) {
    return jsonError("AI Tutor is not available for this course.", 403, "AI_TUTOR_OFFLINE");
  }

  const locale: Locale = url.searchParams.get("locale") === "zh-CN" ? "zh-CN" : "en-GB";
  const [conversation, welcome] = await Promise.all([
    getConversation(user.id, undefined, course.id, lessonId, mode),
    getTutorWelcome(ref, locale, request.signal),
  ]);
  return NextResponse.json({
    ok: true,
    conversation: { id: conversation.id, mode: conversation.mode, coursewareStates: conversation.coursewareStates, messages: conversation.messages.map(({ id, role, content, createdAt, courseware, coursewareSuggestion }) => ({ id, role, content, createdAt, courseware, coursewareSuggestion })) },
    welcome: welcome.welcome,
  });
}

/** New chat：删除当前用户在该课程/课时下的对话记录（2026-10-27：不再按模式隔离，幂等）。 */
export async function DELETE(request: Request) {
  if (!requestOriginMatches(request)) return jsonError("Invalid origin.", 403);
  const query = await tutorQuery(request);
  if (query instanceof Response) return query;
  const { user, course, lessonId, mode, url } = query;
  if (url.searchParams.get("reset") === "1") {
    const conversationId = await resetTutorConversation(user.id, course.id, lessonId, mode);
    return NextResponse.json({ ok: true, conversationId });
  }
  await deleteConversation(user.id, course.id, lessonId, mode);
  return NextResponse.json({ ok: true });
}

export async function PATCH(request: Request) {
  if (!requestOriginMatches(request)) return jsonError("Invalid origin.", 403);
  const user = await tutorUser(request);
  if (user instanceof Response) return user;
  const body = await request.json() as { courseId?: string; lessonId?: string; conversationId?: string; lastUserAt?: string };
  const course = await tutorCourse(body.courseId || "", user.id, body.lessonId);
  if (course instanceof Response) return course;
  const result = await trimLastTutorTurn(user.id, body.conversationId || "", course.id, body.lessonId || "", body.lastUserAt || "");
  if (!result) return jsonError("Conversation changed.", 409);
  return NextResponse.json({ ok: true, question: result.question });
}

export async function POST(request: Request) {
  // Unlike eventId, requestId is unique to this attempt, including retries.
  const requestId = randomUUID();
  const startedAt = Date.now();
  const logFailure = (stage: "request" | "stream", status: number, code: string) => {
    console.warn(JSON.stringify({
      type: "ai-tutor", event: "chat_failed", requestId, stage, status,
      code: /^[A-Z0-9_]{1,64}$/.test(code) ? code : "UNKNOWN", elapsedMs: Date.now() - startedAt,
    }));
  };
  const response = await sendTutorRequest(request, requestId, logFailure);
  response.headers.set("X-Tutor-Request-Id", requestId);
  return response;
}

async function sendTutorRequest(
  request: Request,
  requestId: string,
  logFailure: (stage: "request" | "stream", status: number, code: string) => void,
) {
  try {
    if (!requestOriginMatches(request)) return jsonError("Invalid origin.", 403);
    const user = await tutorUser(request);
    if (user instanceof Response) return user;
    const body = await request.json() as {
      courseId?: string;
      lessonId?: string;
      mode?: "lecture" | "socratic";
      message?: string;
      conversationId?: string;
      locale?: "en-GB" | "zh-CN";
      eventId?: string;
      action?: "retry";
      lastUserAt?: string;
      courseware?: unknown;
    };
    const course = await tutorCourse(body.courseId || "", user.id, body.lessonId);
    if (course instanceof Response) return course;

    const lessonId = body.lessonId || course.sections[0]?.lessons[0]?.id;
    if (!lessonId) return jsonError("Lesson not found.", 404);
    const requestedMode = body.mode === "socratic" || body.mode === "lecture" ? body.mode : undefined;
    if (body.eventId !== undefined && (typeof body.eventId !== "string" || !/^[a-f0-9-]{36}$/i.test(body.eventId))) {
      return jsonError("Invalid event.", 400);
    }
    if (body.conversationId != null && typeof body.conversationId !== "string") return jsonError("Invalid conversation.", 400);
    const target = await resolveTutorSend(user.id, course.id, lessonId, requestedMode ?? "lecture", body.conversationId, body.eventId);
    if (!target) return jsonError("Conversation changed.", 409, "AI_TUTOR_CONVERSATION_CHANGED");
    const { conversation, initialConversationHash } = target;
    const lastUser = conversation.messages.findLastIndex((item) => item.role === "user");
    if (body.action === "retry" && (conversation.id !== body.conversationId || lastUser < 0 || conversation.messages[lastUser].createdAt !== body.lastUserAt)) {
      return jsonError("Conversation changed.", 409, "AI_TUTOR_CONVERSATION_CHANGED");
    }
    const previousReply = body.action === "retry" ? conversation.messages[lastUser + 1] : undefined;
    const mode = body.action === "retry"
      ? (previousReply?.role === "assistant" ? previousReply.mode : undefined) ?? conversation.mode
      : requestedMode ?? conversation.mode;
    const message = (body.action === "retry" ? conversation.messages[lastUser].content : body.message)?.trim();
    if (!message || message.length > 4000) {
      return jsonError("Enter a message of up to 4,000 characters.", 400);
    }

    // Online 状态实时读取：KS 关闭开关后，即使页面未刷新也会阻止新消息。
    const ref = tutorCourseRef(course);
    const availability = await getTutorAvailability(ref, request.signal);
    if (availability.status === 409) {
      return jsonError("AI Tutor course mapping is ambiguous.", 409, "TUTOR_COURSE_MAPPING_CONFLICT");
    }
    if (!availability.reachable) {
      logFailure("request", 503, "AI_TUTOR_UNAVAILABLE");
      return jsonError("AI Tutor is currently unavailable.", 503, "AI_TUTOR_UNAVAILABLE");
    }
    if (!availability.online) {
      return jsonError("AI Tutor is not available for this course.", 403, "AI_TUTOR_OFFLINE");
    }

    const locale: Locale = body.locale === "zh-CN" ? "zh-CN" : "en-GB";
    const previousTurn = body.action === "retry" ? conversation.messages[lastUser] : undefined;
    // Keep the old turn until the replacement has streamed successfully.
    const history = previousTurn ? conversation.messages.slice(0, lastUser) : conversation.messages;
    // Number before the 40-message retention window is applied. Legacy histories
    // without a known starting point must not be renumbered from a truncated list.
    const priorNumber = history.at(-1)?.turnNumber;
    const turnNumber = previousReply?.turnNumber ?? (history.length === 0 ? 1 : priorNumber ? priorNumber + 1 : undefined);
    const structured = request.headers.get("Accept") === "application/x-ndjson";
    const refs = structured && body.lessonId === lessonId
      ? await publishedCourseware(course.slug, lessonId, request.signal, course).catch(() => [])
      : [];
    const candidates = refs.filter((item) => item.recommend).slice(0, 8);
    const question = body.action === "retry" ? previousTurn?.coursewareQuestion
      : structured && body.lessonId === lessonId ? validatedCoursewareQuestion(body.courseware, refs, conversation) : null;
    const coursewareContext = structured ? tutorCoursewareContext(candidates, question ?? null) : undefined;

    const operation = body.eventId ? { id: body.eventId, initialConversationHash, hash: createHash("sha256")
      .update(JSON.stringify([mode, message, locale, body.action, body.lastUserAt, body.courseware])).digest("hex") } : undefined;
    const replay = operation && conversation.messages.find(item => item.operation?.id === operation.id);
    if (replay && operation) {
      if (replay.operation?.hash !== operation.hash || replay !== conversation.messages.at(-1) || lastUser < 0) {
        return jsonError("Conversation changed.", 409, "AI_TUTOR_CONVERSATION_CHANGED");
      }
      const chunks: TutorCoursewareEvent[] = [{ delta: replay.content }];
      if (replay.courseware) chunks.push({ courseware: replay.courseware });
      if (replay.coursewareSuggestion) chunks.push({ coursewareSuggestion: replay.coursewareSuggestion });
      chunks.push({ done: true, userCreatedAt: conversation.messages[lastUser].createdAt });
      return new Response(structured ? chunks.map(chunk => JSON.stringify(chunk) + "\n").join("") : replay.content, {
        headers: replyHeaders(replay.id!),
      });
    }
    const answerId = randomUUID();
    let runtime: TutorRunMetadata | undefined;
    const cancellation = new AbortController();
    const signal = AbortSignal.any([request.signal, cancellation.signal]);
    const generator = streamTutorText({
      requestId,
      externalCourseId: course.slug,
      courseRef: ref,
      message,
      mode,
      locale,
      history: (structured ? history : history.slice(-10)).map((item) => ({
        role: item.role,
        content: item.content,
        ...(item.role === "assistant" && typeof item.runtime?.lectureTrace === "string"
          ? { lectureTrace: item.runtime.lectureTrace } : {}),
        ...(mode === "socratic" && item.role === "assistant" && item.mode === "socratic" && typeof item.runtime?.socraticTrace === "string"
          ? { socraticTrace: item.runtime.socraticTrace } : {}),
      })),
      signal,
      userId: user.id,
      regenerate: body.action === "retry",
      ...(mode === "socratic" ? { conversationId: conversation.id } : {}),
      requireCompletion: true,
      ...(coursewareContext ? { coursewareContext } : {}),
      onComplete: (metadata) => { runtime = metadata; },
    });
    const events = parseCoursewareReply(generator, candidates, question?.instanceId
      ? { instanceId: question.instanceId, reference: question.reference }
      : undefined);
    // 发送首段前保留 HTTP 状态码，发送后用 NDJSON 错误帧结束，不能把部分回答标为完成。
    const first = await events.next();

    const encoder = new TextEncoder();
    let answer = "";
    let courseware: CoursewareCard | undefined;
    let coursewareSuggestion: CoursewareSuggestion | undefined;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          const send = (event: TutorCoursewareEvent) => controller.enqueue(encoder.encode(
            structured ? JSON.stringify(event) + "\n" : "delta" in event ? event.delta : "",
          ));
          const consume = (event: Exclude<Awaited<ReturnType<typeof events.next>>, { done: true }>["value"]) => {
            if ("delta" in event) {
              answer += event.delta;
              send(event);
            } else if ("suggestion" in event) {
              coursewareSuggestion = event.suggestion;
            } else if (structured) {
              courseware = { instanceId: randomUUID(), reference: event.reference, initialInputs: event.inputs };
            }
          };
          if (!first.done) consume(first.value);
          for await (const event of events) consume(event);
          if (!answer.trim() && !courseware && !coursewareSuggestion) throw new KsTutorError("AI Tutor returned an empty reply.", 502, "KS_TUTOR_STREAM_ERROR");
          signal.throwIfAborted();
          const userMessage = {
            id: previousTurn?.id ?? randomUUID(),
            role: "user" as const,
            content: message,
            createdAt: previousTurn?.createdAt ?? new Date().toISOString(),
            ...(question ? { coursewareQuestion: question } : {}),
          };
          const messages: ProductConversation["messages"] = [
            ...history,
            userMessage,
            { id: answerId, turnNumber, ...(operation && { operation }), mode, runtime, role: "assistant", content: answer, createdAt: new Date().toISOString(), ...(courseware ? { courseware } : {}), ...(coursewareSuggestion ? { coursewareSuggestion } : {}) },
          ];
          const saved = await saveTutorReplyIfUnchanged({ ...conversation, mode, messages }, conversation.messages, conversation.messages.length > 0, signal);
          if (!saved) throw new Error("AI Tutor conversation changed.");
          if (structured) {
            if (courseware) send({ courseware });
            if (coursewareSuggestion) send({ coursewareSuggestion });
            send({ done: true, userCreatedAt: userMessage.createdAt });
          }
          controller.close();
        } catch (error) {
          if (cancellation.signal.aborted) return;
          const code = error instanceof KsTutorError && error.code === "AI_TUTOR_UPSTREAM_TIMEOUT"
            ? error.code : "KS_TUTOR_STREAM_ERROR";
          logFailure("stream", code === "AI_TUTOR_UPSTREAM_TIMEOUT" ? 504 : 502, code);
          if (!structured || request.signal.aborted) {
            controller.error(error);
            return;
          }
          controller.enqueue(encoder.encode(JSON.stringify({ error: { code } }) + "\n"));
          controller.close();
        }
      },
      cancel() {
        cancellation.abort();
        void events.return(undefined);
      },
    });

    function replyHeaders(answerId: string) {
      return {
        "Content-Type": structured ? "application/x-ndjson; charset=utf-8" : "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Conversation-Id": conversation.id,
        "X-Tutor-Answer-Id": answerId,
        "X-Tutor-Provider": "ks",
      };
    }
    return new Response(stream, { headers: replyHeaders(answerId) });
  } catch (error) {
    if (error instanceof KsTutorError) {
      const status = [403, 404, 409, 429, 503, 504].includes(error.status) ? error.status : 502;
      logFailure("request", status, error.code);
      return jsonError(status >= 500 ? "AI Tutor request failed." : error.message, status, error.code, error.retryAfterMs);
    }
    logFailure("request", 502, "AI_TUTOR_REQUEST_FAILED");
    return jsonError("AI Tutor request failed.", 502, "AI_TUTOR_REQUEST_FAILED");
  }
}
