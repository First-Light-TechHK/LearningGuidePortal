import { createHmac, timingSafeEqual } from "node:crypto";
import { coursewareFilePath, coursewareState, parseCoursewareReference, type CoursewareQuestion, type CoursewareReference } from "@/contracts/courseware";
import type { ProductCourse } from "@/contracts/product";
import { getConversation, readEnrolledCourseAccess, type ProductConversation } from "@/services/productStore";

function settings() {
  // The learner Agent and the admin course projection can run on separate hosts.
  const origin = (process.env.TUTOR_FEEDBACK_BACKOFFICE_URL?.trim() || process.env.KS_TUTOR_BASE_URL?.trim())?.replace(/\/+$/, "");
  if (!origin) return null;
  const apiKey = process.env.KS_TUTOR_API_KEY?.trim();
  const secret = process.env.SESSION_SECRET?.trim() || apiKey;
  const local = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin);
  return secret && (apiKey || local) ? { origin, secret, apiKey } : null;
}

function encodePath(value: string) {
  return value.split("/").map(encodeURIComponent).join("/");
}

// Callers pass the server's authorised course projection, never an audience from the browser.
type EnrolledCourse = Pick<ProductCourse, "slug" | "origin" | "adminHidden" | "adminCourseId">;

async function backoffice(path: string, signal?: AbortSignal, course?: EnrolledCourse) {
  const config = settings();
  if (!config) return null;
  const headers: Record<string, string> = {};
  if (config.apiKey) headers["X-API-Key"] = config.apiKey;
  if (course?.adminHidden) {
    if (!config.apiKey || course.origin !== "admin" || !course.adminCourseId ||
        path.split("/", 1)[0] !== encodeURIComponent(course.slug)) return null;
    headers["X-Enrolled-Course-Id"] = course.adminCourseId;
  }
  const timeout = AbortSignal.timeout(3000);
  return fetch(`${config.origin}/api/portal/v1/courseware/${path}`, {
    headers,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    cache: "no-store",
    redirect: "error",
  });
}

export async function publishedCourseware(slug: string, lesson: string, signal?: AbortSignal, course?: EnrolledCourse) {
  const response = await backoffice(`${encodeURIComponent(slug)}/${encodeURIComponent(lesson)}`, signal, course);
  if (!response) return [];
  if (!response.ok) throw new Error("Unable to load published courseware.");
  const value = await response.json() as { success?: boolean; data?: unknown } | null;
  if (value?.success === false || !Array.isArray(value?.data)) throw new Error("Invalid published courseware response.");
  const references = value.data.map(parseCoursewareReference).filter(reference => reference !== null);
  // A broken row must not block a valid sibling. A wholly broken response is
  // different from an explicit empty list and must not be treated as a miss.
  if (value.data.length && !references.length) throw new Error("Invalid published courseware references.");
  return references;
}

export async function coursewareAvailability(slug: string, lesson: string, reference: CoursewareReference, signal?: AbortSignal, course?: EnrolledCourse) {
  const path = [slug, lesson, reference.releaseId, reference.id].map(encodeURIComponent).join("/");
  const response = await backoffice(`${path}/availability`, signal, course).catch(() => null);
  if (!response) return { status: 503 };
  if (response.ok) return { status: 200 };
  if (response.status === 410) {
    const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
    const code = body?.error?.code;
    if (code === "COURSEWARE_DELETED" || code === "COURSEWARE_WITHDRAWN") return { status: 410, code };
  }
  return { status: response.status === 404 ? 404 : 503 };
}

export async function coursewareAccess(userId: string, courseId: string, lessonId: string, signal?: AbortSignal) {
  const access = await readEnrolledCourseAccess(courseId, userId, signal).catch(() => null);
  if (!access || access.status === "unavailable") return { status: 503 } as const;
  if (access.status !== "available" || access.course.status !== "published" || !access.entitled ||
    !access.course.sections.some(section => section.lessons.some(lesson => lesson.id === lessonId))) {
    return { status: 403 } as const;
  }
  return { status: 200, course: access.course, verified: access.verified } as const;
}

export function findCoursewareCard(conversation: ProductConversation, instanceId: string) {
  return conversation.messages.find((item) => item.courseware?.instanceId === instanceId)?.courseware;
}

export async function getOwnedCoursewareCard(userId: string, courseId: string, lessonId: string, conversationId: string, instanceId: string) {
  if (!conversationId || !instanceId) return null;
  const conversation = await getConversation(userId, conversationId, courseId, lessonId, "lecture");
  if (conversation.id !== conversationId) return null;
  return findCoursewareCard(conversation, instanceId) ?? null;
}

export function validatedCoursewareQuestion(value: unknown, refs: CoursewareReference[], conversation: ProductConversation) {
  if (!value || typeof value !== "object") return null;
  const entry = value as Partial<CoursewareQuestion>;
  const card = typeof entry.instanceId === "string" ? findCoursewareCard(conversation, entry.instanceId) : undefined;
  const reference = entry.instanceId ? card?.reference : refs.find((row) => row.id === entry.referenceId);
  if (!reference || reference.id !== entry.referenceId) return null;
  const state = coursewareState(reference, entry.state);
  return state ? { reference, state, ...(card ? { instanceId: card.instanceId } : {}) } : null;
}

export function tutorCoursewareContext(candidates: CoursewareReference[], question: ReturnType<typeof validatedCoursewareQuestion>) {
  if (!candidates.length && !question) return undefined;
  const experiment = question && {
    instanceId: question.instanceId,
    title: question.reference.manifest.title,
    version: question.reference.label,
    teachingNotes: question.reference.manifest.teachingNotes,
    guide: question.reference.guide,
    inputFields: question.reference.manifest.inputs,
    outputFields: question.reference.manifest.outputs,
    actionDefinitions: question.reference.manifest.actions,
    observed: question.state,
  };
  const available = candidates.slice(0, 8).map((reference) => ({
    referenceId: reference.id,
    title: reference.manifest.title,
    teachingNotes: reference.manifest.teachingNotes.slice(0, 400),
    guide: reference.guide.slice(0, 300),
    inputs: reference.manifest.inputs,
  }));
  while (available.length && JSON.stringify({ candidates: available, experiment }).length > 24000) available.pop();
  const payload = JSON.stringify({ candidates: available, experiment });
  return payload.length <= 24000 ? payload : undefined;
}

type Ticket = { userId: string; courseId: string; lessonId: string; releaseId: string; referenceId: string; expires: number };

function signature(payload: string, secret: string) {
  return createHmac("sha256", secret).update(`portal-courseware-v1:${payload}`).digest("base64url");
}

export function coursewareFrameUrl(userId: string, courseId: string, lessonId: string, ref: CoursewareReference) {
  const config = settings();
  if (!config) return null;
  const ticket: Ticket = { userId, courseId, lessonId, releaseId: ref.releaseId, referenceId: ref.id, expires: Date.now() + 5 * 60_000 };
  const payload = Buffer.from(JSON.stringify(ticket)).toString("base64url");
  return `/api/courseware/files/${payload}.${signature(payload, config.secret)}/${encodePath(ref.manifest.entry)}`;
}

function verifyTicket(token: string): Ticket | null {
  const config = settings();
  if (!config || token.length > 1200) return null;
  const [payload, actual, extra] = token.split(".");
  if (!payload || !actual || extra !== undefined) return null;
  const expected = signature(payload, config.secret);
  if (actual.length !== expected.length || Buffer.byteLength(actual) !== expected.length ||
      !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) return null;
  try {
    const ticket = JSON.parse(Buffer.from(payload, "base64url").toString()) as Ticket;
    return ticket.expires > Date.now() ? ticket : null;
  } catch {
    return null;
  }
}

export async function loadCoursewareFile(token: string, path: string, signal?: AbortSignal) {
  const ticket = verifyTicket(token);
  if (!ticket || !coursewareFilePath(path)) return null;
  const access = await coursewareAccess(ticket.userId, ticket.courseId, ticket.lessonId, signal);
  if (access.status === 503) return new Response(null, { status: 503 });
  if (access.status !== 200) return null;
  return backoffice(
    [access.course.slug, ticket.lessonId, ticket.releaseId, ticket.referenceId].map(encodeURIComponent).join("/") + "/files/" + encodePath(path),
    signal,
    access.course,
  );
}
