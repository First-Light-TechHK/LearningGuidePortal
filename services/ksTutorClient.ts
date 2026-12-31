import type { Locale } from "@/lib/i18n/config";
import { readTutorResponse } from "@/lib/applicationTutorStream";
import type { ProductCourse, TutorRunMetadata } from "./productStore";
import { parseApplicationFeedback, type ApplicationAssessmentRequest, type ApplicationAssessmentResult } from "@/contracts/application-assessment";

export async function resolveApplicationRelease(externalCourseId: string, requestId: string, signal: AbortSignal, courseRef?: TutorCourseRef): Promise<string | undefined> {
  const lookup = `/release/${encodeURIComponent(externalCourseId)}`;
  const route = applicationPath(lookup);
  const path = applicationPath(lookup, courseRef);
  const response = await applicationRequest(path, requestId, signal).catch((error: unknown) => {
    // A missing route identifies the legacy API. A missing course must still fail.
    if (error instanceof KsTutorError && error.status === 404 &&
        (error.message === `Cannot GET ${path}` || error.message === `Cannot GET ${route}`)) return undefined;
    throw error;
  });
  if (!response) return undefined;
  const body = await response.json();
  const releaseId: unknown = body?.data?.releaseId;
  if (typeof releaseId !== "string" || !releaseId || releaseId.length > 100) {
    throw new KsTutorError("Invalid Assessment Release.", 502, "INVALID_APPLICATION_RELEASE");
  }
  return releaseId;
}

function applicationPath(path: string, courseRef?: TutorCourseRef) {
  const route = `/api/user/ai/application-assessment${path}`;
  if (!courseRef) return route;
  const params = tutorScopeParams(courseRef);
  params.set("courseKey", courseRef.key);
  return `${route}?${params}`;
}

async function applicationRequest(path: string, requestId: string, signal: AbortSignal, input?: ApplicationAssessmentRequest) {
  const { baseUrl, apiKey } = config();
  if (!baseUrl) throw new KsTutorError("AI Tutor is not configured.", 503, "KS_TUTOR_NOT_CONFIGURED");
  const response = await fetch(`${baseUrl}${path}`, {
    method: input ? "POST" : "GET",
    headers: { "X-Request-Id": requestId, ...(input ? { "Content-Type": "application/json" } : {}), ...(apiKey ? { "X-API-Key": apiKey } : {}) },
    ...(input ? { body: JSON.stringify(input) } : {}),
    cache: "no-store",
    signal,
  }).catch(() => {
    signal.throwIfAborted();
    throw new KsTutorError("AI Tutor could not be reached.", 503, "KS_TUTOR_UNAVAILABLE");
  });
  if (!response.ok) {
    const error = await readError(response);
    throw new KsTutorError(error.message, response.status, error.code, error.retryAfterMs);
  }
  return response;
}

export type TutorStep = { key: string; outcome: "independent" | "prompted" | "explained" };
export type ApplicationTutorState = {
  guidanceVersion?: 1; retryable?: boolean;
  view?: {locale: Locale; locked?: boolean; shown?: [number, number, number, string][]};
  session?: {version: 2; learning?: "demonstrated" | "prompted" | "explained"; paused?: boolean; support?: 'explained' | 'prompted'; recap?: string; anchor?: string; asked?: string[]; generatedAsked?: string[]};
  question: string; key: string; prompted: boolean; completed: TutorStep[]; returns: string[];
  firstAttempt?: string; hint?: string; asked?: string[];
  route?: string[]; depth?: "low" | "medium" | "high";
  followUpId?: string; usedFollowUps?: string[];
  progress?: { key: string; question: string; contribution: string }[];
};
export type ApplicationTutorReply = {
  view?: ApplicationTutorState["view"]; presentationOnly?: boolean;
  text: string; state?: ApplicationTutorState; completed?: TutorStep[];
  status?: "active" | "completed"; completion?: "demonstrated" | "explained";
};
export async function askApplicationTutor(input: ApplicationAssessmentRequest & {
  uiLocale?: Locale;
  teaching?: Record<string, unknown>;
  assessment?: ApplicationAssessmentResult["feedback"];
  dialogueVersion?: "socratic.v2"; coursewareContext?: string;
  message: string; state?: ApplicationTutorState; regenerate?: string; previousDifficulty?: string; seen: string[]; bindingId?: string;
}, requestId: string, courseRef: TutorCourseRef, onDelta?: (delta: string) => void): Promise<ApplicationTutorReply> {
  const path = applicationPath(onDelta ? "/tutor/stream" : "/tutor", courseRef);
  const response = await applicationRequest(path, requestId, AbortSignal.timeout(65000), input);
  let prefix = "";
  const reply = await readTutorResponse<ApplicationTutorReply>(response, delta => {
    prefix += delta;
    onDelta?.(delta);
  });
  if (!reply || typeof reply.text !== "string" || !reply.text.trim() || reply.text.length > 16000 ||
    (reply.state && (typeof reply.state.question !== "string" || !reply.state.question.trim() ||
      typeof reply.state.key !== "string" || typeof reply.state.prompted !== "boolean" ||
      !Array.isArray(reply.state.completed) || !Array.isArray(reply.state.returns)))) throw new Error("INVALID_TUTOR_REPLY");
  if (reply.state?.session && (reply.state.session.version !== 2 ||
    (reply.state.session.learning && !["demonstrated","prompted","explained"].includes(reply.state.session.learning)))) throw new Error("INVALID_TUTOR_SESSION");
  if (reply.state?.retryable !== undefined &&
    (reply.state.guidanceVersion !== 1 || typeof reply.state.retryable !== "boolean" ||
    (reply.state.retryable && (reply.status !== "active" || reply.state.session?.learning))))
    throw new Error("INVALID_TUTOR_RECOVERY");
  if (reply.status === "completed") {
    if (reply.state || (!input.regenerate && !["explained","demonstrated"].includes(reply.completion ?? "")))
      throw new Error("INVALID_TUTOR_COMPLETION");
  } else if (!reply.state || (reply.status && reply.status !== "active")) throw new Error("MISSING_TUTOR_QUESTION");
  if (!reply.text.startsWith(prefix)) throw new Error("INVALID_TUTOR_STREAM");
  if (reply.text.length > prefix.length) onDelta?.(reply.text.slice(prefix.length).split("<courseware>")[0]);
  return reply;
}

type AssessmentProof = { scope: string; result: string[]; process: string[] };
export type EvaluationRow = NonNullable<ApplicationAssessmentResult["feedback"]["dimensions"]>[number] & {key:string; proof?: AssessmentProof};
export function validAssessmentProof({ proof, result, process }: EvaluationRow) {
  if (proof === undefined) return true;
  if (!proof || typeof proof.scope !== "string" || !/^[a-f0-9]{64}$/.test(proof.scope)) return false;
  return [proof.result, proof.process].every((refs, index) =>
    Array.isArray(refs) && refs.length <= 8 &&
    (refs.length === 0) === ([result, process][index] === "unknown") &&
    new Set(refs).size === refs.length && refs.every(ref => {
      const span = typeof ref === "string" && /^S[1-9]\d{0,2}@\d{1,6}\+([1-9]\d{0,2})$/.exec(ref);
      return span && Number(span[1]) <= 400;
    })
  );
}
function matchesRelease(input: ApplicationAssessmentRequest, actual: unknown) {
  const valid = actual === null ? !!input.courseVersionId : typeof actual === "string" && actual.length > 0 && actual.length <= 100;
  return valid && (input.releaseId === undefined || actual === input.releaseId);
}

const providerPolicies = {
  provider_region_unavailable: "after_service_recovery",
  provider_budget: "after_service_recovery",
  provider_auth: "after_service_recovery",
  provider_forbidden: "after_service_recovery",
  provider_policy: "never",
  provider_other: "never",
  provider_transient: "transient",
  provider_rate_limit: "transient",
} as const;
export type AssessmentStep = {
  failureCategory?: keyof typeof providerPolicies;
  recoveryPolicy?: (typeof providerPolicies)[keyof typeof providerPolicies];
  providerScope?: string;
  providerSucceeded?: true;
  teaching?: Record<string, unknown>;
  evaluationId: string; releaseId: string | null; attemptId: string;
  dimensions?: {key: string; name: string}[]; accepted?: EvaluationRow[]; errors: string[];
  referenceAnswer?: ApplicationAssessmentResult["referenceAnswer"]; bindingId?: string;
  reviewReason?: string | null; feedback?: ApplicationAssessmentResult["feedback"]; retryAfterMs?: number; stop?: boolean;
};

export async function evaluateStep(input: ApplicationAssessmentRequest & {
  attempt: number; attemptId: string; accepted: EvaluationRow[]; issues: string[]; reviewReason?: string;
}, requestId: string, signal: AbortSignal, courseRef: TutorCourseRef) {
  const response = await applicationRequest(applicationPath("/step", courseRef),requestId,signal,input);
  const step = (await response.json()).data as AssessmentStep;
  if (step?.evaluationId === input.evaluationId && step.attemptId === input.attemptId &&
      input.releaseId !== undefined && step.releaseId !== undefined && step.releaseId !== input.releaseId)
    throw new Error("PLAN_CHANGED");
  if (!step || step.evaluationId!==input.evaluationId || !matchesRelease(input, step.releaseId) || step.attemptId!==input.attemptId
    || !Array.isArray(step.errors) || step.errors.length>110 || step.errors.some(code=>typeof code!=="string" || !/^[a-zA-Z0-9._-]{1,80}$/.test(code))
    || (step.retryAfterMs!==undefined && (!Number.isFinite(step.retryAfterMs) || step.retryAfterMs<0))
    || (step.stop!==undefined && typeof step.stop!=="boolean")) throw new Error("INVALID_STEP");
  // Old services omit the entire extension. Partial or contradictory decisions must
  // never be interpreted as permission to replay an upstream refusal.
  if ((step.providerScope !== undefined && (typeof step.providerScope !== "string" || !/^[a-f0-9]{64}$/.test(step.providerScope))) ||
      (step.providerSucceeded !== undefined && (step.providerSucceeded !== true || !input.attempt || !step.dimensions || !step.providerScope || step.stop ||
        step.errors.some(code => code.startsWith("provider_")) ||
        (!step.feedback && (!Array.isArray(step.accepted) || step.accepted.length <= input.accepted.length)))) ||
      (step.failureCategory !== undefined || step.recoveryPolicy !== undefined) &&
        (!step.failureCategory || !Object.hasOwn(providerPolicies,step.failureCategory) ||
          step.recoveryPolicy !== providerPolicies[step.failureCategory] || !!step.providerSucceeded ||
          !step.errors.length || !!step.feedback || (!!step.stop !== (step.recoveryPolicy !== "transient"))))
    throw new Error("INVALID_PROVIDER_DECISION");
  if (!step.dimensions && step.errors.length && !step.feedback && !step.accepted) return step;
  const keys = step.dimensions?.map(d=>d.key);
  if (!step.dimensions || !step.referenceAnswer || (input.courseVersionId && (!step.bindingId || step.referenceAnswer.status !== "available")) || step.accepted?.length===keys?.length && !step.feedback && !(input.teachingVersion==="teaching.v1" && !!step.bindingId && step.errors.includes("teaching_incomplete"))
    || (step.bindingId!==undefined && !/^[a-f0-9]{64}$/.test(step.bindingId))) throw new Error("INVALID_STEP");
  if (!keys?.length || keys.length>100 || new Set(keys).size!==keys.length || keys.some(k=>!/^[cd][1-9]\d{0,2}$/.test(k))
    || step.dimensions?.some(d=>typeof d.name!=="string" || !d.name.trim())
    || !step.referenceAnswer || (step.referenceAnswer.status==="available" ? !step.referenceAnswer.contentMarkdown?.trim() :
       step.referenceAnswer.status!=="unavailable" || step.referenceAnswer.contentMarkdown!==null)
    || !Array.isArray(step.accepted) || new Set(step.accepted.map(d=>d.key)).size!==step.accepted.length ||
    step.accepted.some(d=>!d || !validAssessmentProof(d) || !keys.includes(d.key) || d.name!==step.dimensions![keys.indexOf(d.key)].name || !d.reason?.trim() || !d.evidence?.trim() ||
      [d.process,d.result].some(v=>!["partial","correct","incorrect","unknown"].includes(v)))) throw new Error("INVALID_STEP");
  if (input.accepted.some(prior=>!step.accepted!.some(row=>row.key===prior.key && row.result===prior.result &&
    row.process===prior.process && row.evidence===prior.evidence && row.reason===prior.reason &&
    (!prior.proof || (row.proof?.scope===prior.proof.scope && row.proof.result.join(",")===prior.proof.result.join(",")
      && row.proof.process.join(",")===prior.proof.process.join(",")))))) throw new Error("INVALID_STEP_HISTORY");
  if (step.feedback) {
    step.feedback=parseApplicationFeedback(step.feedback);
    if (input.issues.includes("teaching_incomplete") && !step.feedback.needsReview &&
        (step.teaching?.version !== "teaching.v1" || typeof step.teaching.scope !== "string" || !step.teaching.scope.trim()))
      throw new Error("INVALID_FINAL_STEP");
    if (step.feedback.schemaVersion!=="application_feedback.v4" || step.errors.length || !step.feedback.dimensions || step.feedback.dimensions.length!==keys.length
      || step.feedback.dimensions.some((row,i)=>row.key!==keys[i]) || step.accepted.length!==keys.length)
      throw new Error("INVALID_FINAL_STEP");
  }
  return step;
}

export async function evaluateApplication(input: ApplicationAssessmentRequest, requestId: string, signal: AbortSignal, courseRef?: TutorCourseRef) {
  const response = await applicationRequest(applicationPath("", courseRef), requestId, signal, input);
  const body = await response.json();
  const result = body.data as ApplicationAssessmentResult & { teaching?: Record<string, unknown> };
  if (!result || result.evaluationId !== input.evaluationId || result.yourAnswer !== input.answer || !matchesRelease(input, result.releaseId) || (input.courseVersionId && (!result.bindingId || result.referenceAnswer?.status !== "available"))
    || !result.referenceAnswer || !["available", "unavailable"].includes(result.referenceAnswer.status)
    || result.referenceAnswer.status === "available" && (typeof result.referenceAnswer.contentMarkdown !== "string" || !result.referenceAnswer.contentMarkdown.trim() || typeof result.referenceAnswer.sourceTitle !== "string")
    || result.referenceAnswer.status === "unavailable" && (result.referenceAnswer.contentMarkdown !== null || result.referenceAnswer.sourceTitle !== null)) throw new Error("INVALID_APPLICATION_RESULT");
  if (result.bindingId !== undefined && (typeof result.bindingId !== "string" || !/^[a-f0-9]{64}$/.test(result.bindingId))) throw new Error("INVALID_APPLICATION_BINDING");
  const feedback = parseApplicationFeedback(result.feedback);
  if (result.status !== (feedback.needsReview ? "needs_review" : "evaluated")) throw new Error("INVALID_APPLICATION_STATUS");
  const { evaluationId, status, releaseId, bindingId, yourAnswer, referenceAnswer, teaching } = result;
  return { evaluationId, status, releaseId, ...(bindingId ? {bindingId} : {}), yourAnswer, referenceAnswer, feedback, teaching };
}

/** KS 学员侧可见的 AI Tutor 状态（无缓存，保证 Online 开关立即生效） */
export type TutorCourseRef = { source: "commerce" | "legacy"; key: string; knowledgeCourseId?: string };

export function tutorCourseRef(course: Pick<ProductCourse, "origin" | "adminCourseId" | "slug" | "tutorKnowledgeCourseId">): TutorCourseRef {
  return course.origin === "admin"
    ? { source: "commerce", key: course.adminCourseId ?? "" }
    : {
        source: "legacy",
        key: course.slug,
        ...(course.tutorKnowledgeCourseId ? { knowledgeCourseId: course.tutorKnowledgeCourseId } : {}),
      };
}

function tutorScopeParams(course: string | TutorCourseRef): URLSearchParams {
  const params = new URLSearchParams();
  if (typeof course === "string") return params;
  params.set("source", course.source);
  if (course.knowledgeCourseId) params.set("knowledgeCourseId", course.knowledgeCourseId);
  return params;
}

export type TutorAvailability = {
  /** 有效可用性：KS 返回 available = online && 有上线 Release */
  online: boolean;
  /** false = KS 未配置 / 不可达；Portal 按 offline 处理并隐藏入口 */
  reachable: boolean;
  /**
   * 为什么不可用。线上的按钮只在 `online === true` 时渲染，
   * 而"没有按钮"曾同时对应配置缺失、鉴权失败、课程未同步等多种原因，
   * 无法从界面区分（2026-10-28 复盘 A2）。此字段让原因可观测。
   */
  reason?: TutorUnavailableReason;
  /** KS 的 HTTP 状态码，便于区分 401（密钥不一致）与 5xx（服务异常） */
  status?: number;
};

export type TutorUnavailableReason =
  | "not-configured"
  | "http-error"
  | "timeout"
  | "network"
  | "not-in-ks"
  | "not-online";

/** 结构化日志：与 email 的 `{type:"mail"}` 同一约定，便于 CloudWatch 过滤。 */
function logTutor(event: string, detail: Record<string, unknown>) {
  console.info(JSON.stringify({ type: "ai-tutor", event, ...detail }));
}

/**
 * 供 /api/health/config 暴露的 KS 客户端诊断信息。
 * 只暴露"是否配置"，**不返回主机名或密钥**：`study-group-readiness` 既有测试
 * 明确要求健康接口不回显 KS 内部地址（2026-10-22）。
 */
export function tutorClientDiagnostics() {
  const { baseUrl, apiKey, timeoutMs } = config();
  return {
    configured: Boolean(baseUrl && apiKey),
    baseUrlConfigured: Boolean(baseUrl),
    apiKeyConfigured: Boolean(apiKey),
    timeoutMs,
  };
}


/**
 * 读取某 Portal 课程（slug）的 AI Tutor 状态。
 * KS 不可达或未配置时返回 reachable=false，调用方应按 offline 隐藏入口。
 *
 * 2026-10-28 复盘 A2：以前所有失败都返回同一个 `{online:false,reachable:false}`，
 * 于是"没有 AI Tutor 按钮"同时对应未配置、Key 不一致、课程未同步、未开 Online
 * 四种完全不同的原因，界面上无法区分。现在返回 `reason` 并写结构化日志。
 */
export async function getTutorAvailability(
  course: string | TutorCourseRef,
  signal?: AbortSignal,
): Promise<TutorAvailability> {
  const externalCourseId = typeof course === "string" ? course : course.key;
  if (!externalCourseId) return { online: false, reachable: true, reason: "not-in-ks" };
  const { baseUrl, apiKey } = config();
  if (!baseUrl) {
    logTutor("unavailable", { course: externalCourseId, reason: "not-configured", missing: "KS_TUTOR_BASE_URL" });
    return { online: false, reachable: false, reason: "not-configured" };
  }

  const timeout = signalWithTimeout(signal, STATUS_TIMEOUT_MS);
  try {
    const params = tutorScopeParams(course);
    if (typeof course !== "string") params.set("courseKey", course.key);
    const query = params.size ? `?${params}` : "";
    const response = await fetch(`${baseUrl}/api/user/ai-tutors${query}`, {
      headers: apiKey ? { "X-API-Key": apiKey } : undefined,
      cache: "no-store",
      signal: timeout.signal,
    });
    if (!response.ok) {
      // 401 几乎总是 Portal 的 KS_TUTOR_API_KEY 与 KS 侧 AUTH_TOKEN 不一致。
      logTutor("unavailable", {
        course: externalCourseId,
        reason: "http-error",
        status: response.status,
        ...(response.status === 401 ? { hint: "KS_TUTOR_API_KEY mismatch" } : {})
      });
      return { online: false, reachable: false, reason: "http-error", status: response.status };
    }
    const payload = (await response.json()) as {
      data?: Array<{ externalId?: string; available?: boolean; online?: boolean; courseRef?: TutorCourseRef }>;
    };
    const tutor = payload.data?.find((item) => {
      if (item.externalId !== externalCourseId) return false;
      if (typeof course === "string") return true;
      return item.courseRef?.source === course.source && item.courseRef.key === course.key &&
        item.courseRef.knowledgeCourseId === course.knowledgeCourseId;
    });
    if (!tutor) {
      // Portal 有这门课、KS 没有：需在 Admin 的 Knowledge 里从 Portal 同步该课程。
      logTutor("unavailable", { course: externalCourseId, reason: "not-in-ks" });
      return { online: false, reachable: true, reason: "not-in-ks" };
    }
    if (!tutor.available) {
      // KS 有课程，但 AI Tutor 未开启，或没有 Live Release。
      logTutor("unavailable", {
        course: externalCourseId,
        reason: "not-online",
        online: Boolean(tutor.online),
        ...(tutor.online ? { hint: "no live release" } : { hint: "AI Tutor not switched Online" })
      });
      return { online: false, reachable: true, reason: "not-online" };
    }
    return { online: true, reachable: true };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    logTutor("unavailable", { course: externalCourseId, reason: timedOut ? "timeout" : "network" });
    return { online: false, reachable: false, reason: timedOut ? "timeout" : "network" };
  } finally {
    timeout.dispose();
  }
}

export type TutorHistoryMessage = { role: "user" | "assistant"; content: string; lectureTrace?: string; socraticTrace?: string };

/** Read only a KS learner image; the caller checks the Portal user's entitlement. */
export async function getTutorImage(course: string | TutorCourseRef, assetId: string): Promise<Response> {
  const { baseUrl, apiKey } = config();
  if (!baseUrl) throw new KsTutorError("AI Tutor service is not configured.", 503, "KS_TUTOR_NOT_CONFIGURED");
  const key = typeof course === "string" ? course : course.key;
  const params = tutorScopeParams(course);
  const query = params.size ? `?${params}` : "";
  return fetch(`${baseUrl}/api/user/courses/${encodeURIComponent(key)}/images/${assetId}${query}`, {
    headers: apiKey ? { "X-API-Key": apiKey } : undefined, cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
}

/** KS 课程 AI Tutor 欢迎语（2026-10-27：课程级统一，不再按模式区分；空字符串表示未配置） */
export type TutorWelcome = { welcome: string };

export class KsTutorError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "KsTutorError";
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;
const PERSONAL_CHAT_TIMEOUT_MS = 100_000;
const STATUS_TIMEOUT_MS = 2_500;

function config(defaultTimeoutMs = DEFAULT_TIMEOUT_MS) {
  const baseUrl = process.env.KS_TUTOR_BASE_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.KS_TUTOR_API_KEY?.trim();
  const timeoutMs = Number(process.env.KS_TUTOR_TIMEOUT_MS || defaultTimeoutMs);
  return {
    baseUrl,
    apiKey,
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : defaultTimeoutMs,
  };
}

function signalWithTimeout(parent: AbortSignal | undefined, timeoutMs: number) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (parent?.aborted) controller.abort();
  else parent?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      parent?.removeEventListener("abort", abort);
    },
  };
}

function ksMode(mode: "lecture" | "socratic") {
  return mode === "socratic" ? "SOCRATIC" : "LECTURE";
}


/**
 * 读取某 Portal 课程（slug）的欢迎语（2026-10-27：课程级统一，不再按模式区分）。
 * KS 不可达/未配置时返回空字符串，前端据此不展示欢迎气泡（不编造本地文案）。
 */
export async function getTutorWelcome(
  course: string | TutorCourseRef,
  locale: Locale,
  signal?: AbortSignal,
): Promise<TutorWelcome> {
  const empty: TutorWelcome = { welcome: "" };
  const { baseUrl, apiKey } = config();
  if (!baseUrl) return empty;

  const timeout = signalWithTimeout(signal, STATUS_TIMEOUT_MS);
  try {
    const query = new URLSearchParams({ locale });
    for (const [name, value] of tutorScopeParams(course)) query.set(name, value);
    const key = typeof course === "string" ? course : course.key;
    const response = await fetch(`${baseUrl}/api/user/ai-tutors/${encodeURIComponent(key)}/welcome?${query}`, {
      headers: apiKey ? { "X-API-Key": apiKey } : undefined,
      cache: "no-store",
      signal: timeout.signal,
    });
    if (!response.ok) return empty;
    const payload = (await response.json()) as {
      data?: { welcome?: unknown };
    };
    return {
      welcome: typeof payload.data?.welcome === "string" ? payload.data.welcome : "",
    };
  } catch {
    return empty;
  } finally {
    timeout.dispose();
  }
}

/**
 * 调用 KS 学员端 SSE 接口，并把 `{delta}` 帧还原成纯文本增量。
 * Portal 前端保持现有 text/plain 协议，不感知 KS 的 SSE 格式。
 */
export async function* streamTutorText(input: {
  requestId?: string;
  externalCourseId: string;
  courseRef?: TutorCourseRef;
  message: string;
  mode: "lecture" | "socratic";
  locale: Locale;
  history: TutorHistoryMessage[];
  coursewareContext?: string;
  signal?: AbortSignal;
  // KS quota bucket: the learning page's 1:1 Tutor ("portal", the default)
  // and the Live Session room ("study-group") never spend each other's budget.
  channel?: "portal" | "study-group";
  groupSessionId?: string;
  regenerate?: boolean;
  requireCompletion?: boolean;
  // Portal 学员 userId：用于 KS 侧日志审计和用户级限流分桶（2026-10-28）
  userId?: string;
  conversationId?: string;
  onComplete?: (runtime?: TutorRunMetadata) => void;
}): AsyncGenerator<string> {
  const personal = input.channel !== "study-group";
  const { baseUrl, apiKey, timeoutMs } = config(personal ? PERSONAL_CHAT_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  if (!baseUrl) {
    throw new KsTutorError("AI Tutor service is not configured.", 503, "KS_TUTOR_NOT_CONFIGURED");
  }

  const timeout = signalWithTimeout(input.signal, timeoutMs);
  const timedOut = () => personal && timeout.signal.aborted && !input.signal?.aborted;
  const timeoutError = () => new KsTutorError("AI Tutor timed out.", 504, "AI_TUTOR_UPSTREAM_TIMEOUT");
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/user/ai/chat-stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(personal && input.requestId ? { "X-Tutor-Request-Id": input.requestId } : {}),
        ...(apiKey ? { "X-API-Key": apiKey } : {}),
      },
      cache: "no-store",
      signal: timeout.signal,
      body: JSON.stringify({
        externalCourseId: input.externalCourseId,
        ...(input.courseRef ? { courseRef: input.courseRef } : {}),
        message: input.message,
        mode: ksMode(input.mode),
        locale: input.locale,
        history: input.history.slice(-20).map((item) => item.role === "assistant"
          ? { ...item, content: item.content.slice(0, 48000) }
          : item),
        ...(input.coursewareContext ? { coursewareContext: input.coursewareContext } : {}),
        channel: input.channel ?? "portal",
        ...(input.groupSessionId ? { groupSessionId: input.groupSessionId } : {}),
        ...(input.regenerate ? { regenerate: true } : {}),
        ...(input.userId ? { userId: input.userId } : {}),
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      }),
    });
  } catch (error) {
    timeout.dispose();
    if (timedOut()) throw timeoutError();
    throw new KsTutorError(
      !personal && error instanceof Error ? error.message : "AI Tutor service is unavailable.",
      503,
      "KS_TUTOR_UNAVAILABLE",
    );
  }

  if (!response.ok) {
    const { code, message, retryAfterMs } = await readError(response);
    timeout.dispose();
    if (timedOut()) throw timeoutError();
    if (personal && (response.status === 504 || (response.status >= 500 && code === "AI_TUTOR_UPSTREAM_TIMEOUT"))) throw timeoutError();
    if (personal && response.status === 503) throw new KsTutorError("AI Tutor service is unavailable.", 503, "KS_TUTOR_UNAVAILABLE", retryAfterMs);
    if (personal && response.status >= 500) {
      throw new KsTutorError("AI Tutor service is unavailable.", 502, "AI_TUTOR_UPSTREAM_UNAVAILABLE");
    }
    throw new KsTutorError(message, response.status, code, retryAfterMs);
  }
  if (!response.body) {
    timeout.dispose();
    throw new KsTutorError("AI Tutor returned no response stream.", 502, "KS_TUTOR_EMPTY_STREAM");
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  try {
    while (!done) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of frame.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          const event = JSON.parse(raw) as { delta?: unknown; done?: unknown; error?: unknown; code?: unknown; runtime?: TutorRunMetadata };
          if (typeof event.error === "string" && event.error) {
            if (personal && event.code === "AI_TUTOR_UPSTREAM_TIMEOUT") throw timeoutError();
            throw new KsTutorError(personal ? "AI Tutor stream was interrupted." : event.error, 502, "KS_TUTOR_STREAM_ERROR");
          }
          if (typeof event.delta === "string" && event.delta) yield event.delta;
          if (event.done === true) {
            const runtime = event.runtime;
            const trace = runtime?.trace;
            if (runtime?.requestId && input.requestId && runtime.requestId !== input.requestId) {
              delete runtime.requestId;
            }
            if (runtime && trace && (!personal || trace.version !== 1 || !input.requestId ||
              runtime.requestId !== input.requestId || trace.run?.requestId !== input.requestId ||
              trace.run.mode !== ksMode(input.mode) || (trace.run.releaseId ?? "") !== (runtime.releaseId ?? "") ||
              !Array.isArray(trace.progress) || Buffer.byteLength(JSON.stringify(trace)) > 16 * 1024)) {
              // An optional snapshot must never disrupt delivery or be linked to a different attempt.
              delete runtime.trace;
            }
            input.onComplete?.(runtime);
            done = true;
            break;
          }
        }
        if (done) break;
        boundary = buffer.indexOf("\n\n");
      }
    }
    if (timedOut()) throw timeoutError();
    if (!done && (input.requireCompletion || input.onComplete)) throw new KsTutorError("AI Tutor stream ended early.", 502, "KS_TUTOR_STREAM_ERROR");
  } catch (error) {
    if (timedOut()) throw timeoutError();
    if (!personal || input.signal?.aborted || error instanceof KsTutorError) throw error;
    throw new KsTutorError("AI Tutor stream was interrupted.", 502, "KS_TUTOR_STREAM_ERROR");
  } finally {
    timeout.dispose();
    await reader.cancel().catch(() => undefined);
  }
}

async function readError(response: Response): Promise<{ code: string; message: string; retryAfterMs?: number }> {
  const header = response.headers.get("Retry-After")?.trim() ?? "";
  const headerMs = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
  const headerWait = Number.isFinite(headerMs) && headerMs > 0 ? headerMs : undefined;
  try {
    const payload = (await response.json()) as {
      code?: string;
      message?: string;
      retryAfterMs?: number;
      error?: { code?: string; message?: string; details?: { retryAfterMs?: number } };
    };
    const wait = payload.error?.details?.retryAfterMs ?? payload.retryAfterMs;
    // Backoffice rounds the same delay up to whole seconds. A longer gateway delay takes precedence.
    const bodyWait = typeof wait === "number" && Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : undefined;
    return {
      retryAfterMs: bodyWait && (!headerWait || headerWait <= Math.ceil(bodyWait / 1000) * 1000) ? bodyWait : headerWait,
      code: payload.error?.code || payload.code || `KS_HTTP_${response.status}`,
      message: payload.error?.message || payload.message || `AI Tutor returned HTTP ${response.status}.`,
    };
  } catch {
    return {
      retryAfterMs: headerWait,
      code: `KS_HTTP_${response.status}`,
      message: `AI Tutor returned HTTP ${response.status}.`,
    };
  }
}
