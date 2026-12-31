import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import {
  getTutorAvailability,
  getTutorImage,
  getTutorWelcome,
  KsTutorError,
  streamTutorText,
  tutorCourseRef,
} from "../../services/ksTutorClient";

const originalFetch = globalThis.fetch;
const originalBaseUrl = process.env.KS_TUTOR_BASE_URL;
const originalApiKey = process.env.KS_TUTOR_API_KEY;
const originalTimeout = process.env.KS_TUTOR_TIMEOUT_MS;

before(() => {
  process.env.KS_TUTOR_BASE_URL = "http://ks.test";
  process.env.KS_TUTOR_API_KEY = "service-token";
  process.env.KS_TUTOR_TIMEOUT_MS = "5000";
});

after(() => {
  globalThis.fetch = originalFetch;
  restore("KS_TUTOR_BASE_URL", originalBaseUrl);
  restore("KS_TUTOR_API_KEY", originalApiKey);
  restore("KS_TUTOR_TIMEOUT_MS", originalTimeout);
});

function restore(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(frames: string[], chunkSize = 7) {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(frames.join(""));
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          controller.enqueue(bytes.slice(offset, offset + chunkSize));
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

async function collect(gen: AsyncGenerator<string>) {
  let text = "";
  for await (const delta of gen) text += delta;
  return text;
}

test("Tutor requests keep same-slug Commerce and legacy courses separate", async (t) => {
  const slug = "modeling-life";
  const commerceId = "a6fd0ad8-3a52-4b58-a31f-65dd9dc169fc";
  const knowledgeCourseId = "cd41c40b-b3cd-4aac-8549-ed690b562d87";
  const legacy = tutorCourseRef({ slug });
  const pinnedLegacy = tutorCourseRef({ slug, tutorKnowledgeCourseId: knowledgeCourseId });
  const managed = tutorCourseRef({ slug, origin: "admin", adminCourseId: commerceId });
  assert.deepEqual(legacy, { source: "legacy", key: slug });
  assert.deepEqual(managed, { source: "commerce", key: commerceId });
  const requests: Array<{ url: URL; body?: string }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    requests.push({ url, body: typeof init?.body === "string" ? init.body : undefined });
    if (url.pathname.endsWith("/chat-stream")) return sseResponse(['data: {"delta":"Answer"}\n\n', 'data: {"done":true}\n\n']);
    if (url.pathname.endsWith("/welcome")) return jsonResponse({ data: { welcome: url.searchParams.get("source") } });
    if (url.pathname.includes("/images/")) return new Response("fixture");
    const key = url.searchParams.get("courseKey");
    const scope = url.searchParams.get("source");
    const pin = url.searchParams.get("knowledgeCourseId");
    return jsonResponse({ data: [{
      externalId: key,
      available: true,
      courseRef: { source: scope, key, ...(pin ? { knowledgeCourseId: pin } : {}) },
    }] });
  });

  for (const ref of [legacy, managed, pinnedLegacy]) {
    assert.equal((await getTutorAvailability(ref)).online, true);
    assert.deepEqual(await getTutorWelcome(ref, "en-GB"), { welcome: ref.source });
    assert.equal(await collect(streamTutorText({
      externalCourseId: slug, courseRef: ref, message: "State spaces?", mode: "lecture", locale: "en-GB", history: [],
    })), "Answer");
    assert.equal((await getTutorImage(ref, "image.png")).status, 200);
    const [availability, welcome, chat, image] = requests.slice(-4);
    assert.equal(availability.url.searchParams.get("source"), ref.source);
    assert.equal(availability.url.searchParams.get("courseKey"), ref.key);
    assert.equal(availability.url.searchParams.get("knowledgeCourseId"), ref.knowledgeCourseId ?? null);
    assert.equal(welcome.url.pathname, `/api/user/ai-tutors/${ref.key}/welcome`);
    assert.equal(welcome.url.searchParams.get("source"), ref.source);
    assert.equal(welcome.url.searchParams.get("knowledgeCourseId"), ref.knowledgeCourseId ?? null);
    assert.deepEqual(JSON.parse(chat.body ?? "{}").courseRef, ref);
    assert.equal(image.url.pathname, `/api/user/courses/${ref.key}/images/image.png`);
    assert.equal(image.url.searchParams.get("source"), ref.source);
    assert.equal(image.url.searchParams.get("knowledgeCourseId"), ref.knowledgeCourseId ?? null);
  }
  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => jsonResponse({ data: [{ externalId: slug, available: true }] }));
  assert.equal((await getTutorAvailability(legacy)).online, false);
});

test("getTutorAvailability 只认 KS 的 available 字段", async () => {
  globalThis.fetch = (async () =>
    jsonResponse({
      success: true,
      data: [
        { externalId: "epicureanism", online: true, available: true },
        { externalId: "stoicism", online: true, available: false },
        { externalId: "calculus", online: false, available: false },
      ],
    })) as typeof fetch;

  assert.deepEqual(await getTutorAvailability("epicureanism"), {
    online: true,
    reachable: true,
  });
  // 2026-10-28 复盘 A2：不可用原因必须可区分，否则"没有按钮"无法定位。
  assert.deepEqual(await getTutorAvailability("stoicism"), {
    online: false,
    reachable: true,
    reason: "not-online",
  });
  assert.deepEqual(await getTutorAvailability("missing"), {
    online: false,
    reachable: true,
    reason: "not-in-ks",
  });
});

test("getTutorImage uses the service key when configured and permits local KS without it", async () => {
  const requests: Array<{ url: string; key: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input), key: new Headers(init?.headers).get("X-API-Key") });
    return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "Content-Type": "image/png" } });
  }) as typeof fetch;
  const asset = "54105f2f-6fb2-458d-b077-2936aaa12a58.png";
  assert.equal((await getTutorImage("modeling-life", asset)).status, 200);
  delete process.env.KS_TUTOR_API_KEY;
  try {
    assert.equal((await getTutorImage("modeling-life", asset)).status, 200);
  } finally {
    process.env.KS_TUTOR_API_KEY = "service-token";
  }
  assert.deepEqual(requests, [
    { url: `http://ks.test/api/user/courses/modeling-life/images/${asset}`, key: "service-token" },
    { url: `http://ks.test/api/user/courses/modeling-life/images/${asset}`, key: null },
  ]);
});

test("getTutorAvailability 在 KS 不可达时按 offline 处理", async () => {
  globalThis.fetch = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as typeof fetch;

  assert.deepEqual(await getTutorAvailability("epicureanism"), {
    online: false,
    reachable: false,
    reason: "network",
  });
});

test("getTutorAvailability 区分 KS 鉴权失败与未配置", async () => {
  globalThis.fetch = (async () => new Response("nope", { status: 401 })) as typeof fetch;
  assert.deepEqual(await getTutorAvailability("epicureanism"), {
    online: false,
    reachable: false,
    reason: "http-error",
    status: 401,
  });

  delete process.env.KS_TUTOR_BASE_URL;
  try {
    assert.deepEqual(await getTutorAvailability("epicureanism"), {
      online: false,
      reachable: false,
      reason: "not-configured",
    });
  } finally {
    process.env.KS_TUTOR_BASE_URL = "http://ks.test";
  }
});

test("tutorClientDiagnostics 不泄露地址与密钥且反映配置状态", async () => {
  const { tutorClientDiagnostics } = await import("../../services/ksTutorClient");
  const configured = tutorClientDiagnostics();
  assert.equal(configured.configured, true);
  assert.equal(configured.baseUrlConfigured, true);
  assert.equal(configured.apiKeyConfigured, true);
  // 健康接口不得回显 KS 主机名（既有安全约束），也不得回显令牌。
  const serialised = JSON.stringify(configured);
  assert.equal(serialised.includes("ks.test"), false);
  assert.equal(serialised.includes("service-token"), false);

  delete process.env.KS_TUTOR_API_KEY;
  try {
    assert.equal(tutorClientDiagnostics().configured, false);
    assert.equal(tutorClientDiagnostics().apiKeyConfigured, false);
  } finally {
    process.env.KS_TUTOR_API_KEY = "service-token";
  }
});

test("getTutorWelcome 读取并规范化 KS 课程级统一欢迎语", async () => {
  let requestedUrl = "";
  let requestedKey = "";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requestedUrl = String(url);
    requestedKey = String((init?.headers as Record<string, string> | undefined)?.["X-API-Key"] || "");
    return jsonResponse({ success: true, data: { welcome: "Welcome from KS." } });
  }) as typeof fetch;

  assert.deepEqual(await getTutorWelcome("epicureanism", "zh-CN"), {
    welcome: "Welcome from KS.",
  });
  assert.ok(requestedUrl.endsWith("/api/user/ai-tutors/epicureanism/welcome?locale=zh-CN"));
  assert.equal(requestedKey, "service-token");
});

test("getTutorWelcome 在 KS 不可达或返回非字符串时回退为空字符串", async () => {
  globalThis.fetch = (async () => new Response("down", { status: 503 })) as typeof fetch;
  assert.deepEqual(await getTutorWelcome("epicureanism", "en-GB"), { welcome: "" });

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { welcome: 1 } })) as typeof fetch;
  assert.deepEqual(await getTutorWelcome("epicureanism", "en-GB"), { welcome: "" });

  globalThis.fetch = (async () => {
    throw new Error("connect ECONNREFUSED");
  }) as typeof fetch;
  assert.deepEqual(await getTutorWelcome("epicureanism", "en-GB"), { welcome: "" });
});

test("streamTutorText 解析被任意切分的 SSE 帧并拼接纯文本", async () => {
  let requestBody: Record<string, unknown> = {};
  const runtime = { requestId: "run-1", releaseId: "release-1", model: "tutor-model", promptHash: "prompt-1" };
  const completed: unknown[] = [];
  const frames = [
    'data: {"delta":"Hel"}\n\n',
    'data: {"delta":"lo"}\n\n',
    `data: ${JSON.stringify({ done: true, runtime })}\n\n`,
  ];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return sseResponse(frames, 5);
  }) as typeof fetch;

  const text = await collect(
    streamTutorText({
      externalCourseId: "epicureanism",
      message: "What is pleasure?",
      mode: "socratic",
      locale: "en-GB",
      history: [{ role: "user", content: "Earlier" }],
      onComplete: (metadata) => completed.push(metadata),
    }),
  );

  assert.equal(text, "Hello");
  assert.deepEqual(completed, [runtime]);
  assert.equal(requestBody.externalCourseId, "epicureanism");
  assert.equal(requestBody.mode, "SOCRATIC");
  assert.equal(requestBody.locale, "en-GB");
  assert.deepEqual(requestBody.history, [{ role: "user", content: "Earlier" }]);
});

test("a mismatched optional runtime never attaches another request's log to the answer", async () => {
  const runtime = { requestId: "old", socraticTrace: "signed", trace: { version: 1,
    run: { requestId: "old", mode: "SOCRATIC" }, progress: [] } };
  globalThis.fetch = async () => sseResponse(['data: {"delta":"answer"}\n\n', `data: ${JSON.stringify({ done: true, runtime })}\n\n`], 10);
  let completed: unknown;
  assert.equal(await collect(streamTutorText({
    externalCourseId: "c", requestId: "new", message: "q", mode: "socratic", locale: "en-GB", history: [],
    onComplete: metadata => { completed = metadata; },
  })), "answer");
  assert.deepEqual(completed, { socraticTrace: "signed" });
});

test("streamTutorText forwards the same twenty history entries as Backoffice, including the source trace", async () => {
  let forwarded: unknown;
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    forwarded = (JSON.parse(String(init?.body)) as { history: unknown }).history;
    return sseResponse(['data: {"done":true}\n\n']);
  }) as typeof fetch;
  const history = Array.from({ length: 24 }, (_, index) => index % 2 === 0
    ? { role: "user" as const, content: String(index) }
    : { role: "assistant" as const, content: String(index), lectureTrace: "signed-source" });
  await collect(streamTutorText({ externalCourseId: "c", message: "q", mode: "lecture", locale: "en-GB", history }));
  assert.deepEqual(forwarded, history.slice(-20));
});

test("streamTutorText 按渠道选 KS 限流桶：学习页默认 portal，直播间传 study-group", async () => {
  const channels: unknown[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    channels.push((JSON.parse(String(init?.body)) as Record<string, unknown>).channel);
    return sseResponse(['data: {"done":true}\n\n'], 5);
  }) as typeof fetch;
  const input = { externalCourseId: "c", message: "q", mode: "lecture" as const, locale: "en-GB" as const, history: [] };
  await collect(streamTutorText(input));
  await collect(streamTutorText({ ...input, channel: "study-group" }));
  assert.deepEqual(channels, ["portal", "study-group"]);
  const runtime = readFileSync(new URL("../../modules/group-study/runtime.ts", import.meta.url), "utf8");
  assert.match(runtime, /channel: "study-group"/);
});

test("streamTutorText 遇到 error 帧抛出 KsTutorError", async () => {
  globalThis.fetch = (async () =>
    sseResponse(['data: {"error":"该课程 AI 导师未开放"}\n\n'])) as typeof fetch;

  await assert.rejects(
    collect(
      streamTutorText({
        externalCourseId: "epicureanism",
        message: "Hello",
        mode: "lecture",
        locale: "en-GB",
        history: [],
      }),
    ),
    (error: unknown) =>
      error instanceof KsTutorError && error.code === "KS_TUTOR_STREAM_ERROR",
  );
});

test("streamTutorText 未配置 KS 地址时拒绝调用（本地关闭 AUTH 时允许空令牌）", async () => {
  delete process.env.KS_TUTOR_BASE_URL;
  delete process.env.KS_TUTOR_API_KEY;
  try {
    await assert.rejects(
      collect(
        streamTutorText({
          externalCourseId: "epicureanism",
          message: "Hello",
          mode: "lecture",
          locale: "en-GB",
          history: [],
        }),
      ),
      (error: unknown) =>
        error instanceof KsTutorError && error.status === 503,
    );
  } finally {
    process.env.KS_TUTOR_BASE_URL = "http://ks.test";
    process.env.KS_TUTOR_API_KEY = "service-token";
  }
});
