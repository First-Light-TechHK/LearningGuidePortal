import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { COURSE_ID, PRIVATE_LP, purchaseCourse, verifiedUser, writeProductData } from "./helpers/my-learning";

// New chat (2026-10-27): the server deletes the signed-in learner's conversation
// for the current course and lesson — Lecture / Socratic no longer keep separate rows,
// so both modes under the same (user, course, lesson) key are wiped together.
// Other users and other lessons must survive.

const originalCwd = process.cwd();
const originalStorageBackend = process.env.STORAGE_BACKEND;
let isolatedCwd: string;
let store: typeof import("../../services/productStore");

before(async () => {
  isolatedCwd = await mkdtemp(path.join(tmpdir(), "lg-ai-tutor-new-chat-"));
  process.chdir(isolatedCwd);
  process.env.STORAGE_BACKEND = "local";
  store = await import("../../services/productStore");
});

after(async () => {
  process.chdir(originalCwd);
  if (originalStorageBackend === undefined) delete process.env.STORAGE_BACKEND;
  else process.env.STORAGE_BACKEND = originalStorageBackend;
  if (isolatedCwd && path.dirname(isolatedCwd) === tmpdir()) {
    await rm(isolatedCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("deleteConversation removes all rows for the current learner's course/lesson (both modes) and is idempotent", async () => {
  const timestamp = "2026-10-22T10:00:00.000Z";
  const data = await store.ensureProductData();
  data.conversations.push(
    { id: "keep-other-user", userId: "u2", courseId: "c1", lessonId: "l1", mode: "lecture", messages: [], updatedAt: timestamp },
    // 2026-10-27：同一 (u1, c1, l1) 下的 socratic 行也会被一起删除，不再是 keep
    { id: "drop-other-mode", userId: "u1", courseId: "c1", lessonId: "l1", mode: "socratic", messages: [], updatedAt: timestamp },
    { id: "keep-other-lesson", userId: "u1", courseId: "c1", lessonId: "l2", mode: "lecture", messages: [], updatedAt: timestamp },
    { id: "drop-one", userId: "u1", courseId: "c1", lessonId: "l1", mode: "lecture", messages: [], updatedAt: timestamp },
    { id: "drop-two", userId: "u1", courseId: "c1", lessonId: "l1", mode: "lecture", messages: [], updatedAt: timestamp },
  );
  await writeProductData(data);

  // 同一 (u1, c1, l1) 下共有 3 行（2 lecture + 1 socratic），全部删除
  assert.equal(await store.deleteConversation("u1", "c1", "l1", "lecture"), 3);
  const after = await store.ensureProductData();
  assert.deepEqual(after.conversations.map((item) => item.id).sort(), ["keep-other-lesson", "keep-other-user"]);
  assert.equal(await store.deleteConversation("u1", "c1", "l1", "lecture"), 0, "a repeated New chat must stay idempotent");
});

test("reset reserves an empty conversation before the previous unsaved first reply can commit", async () => {
  const { DELETE } = await import("../../app/api/ai-tutor/route");
  const owner = await verifiedUser(store, "tutor-reset@example.test");
  await purchaseCourse(store, owner.id);
  const session = await store.createSession(owner.id);
  const old = await store.getConversation(owner.id, undefined, COURSE_ID, PRIVATE_LP, "lecture");
  const origin = "http://portal.test";
  const response = await DELETE(new Request(`${origin}/api/ai-tutor?courseId=${COURSE_ID}&lessonId=${PRIVATE_LP}&mode=socratic&reset=1`, {
    method: "DELETE",
    headers: { Origin: origin, Cookie: `learning_guide_session=${session.token}` },
  }));
  assert.equal(response.status, 200);
  const { conversationId } = await response.json() as { conversationId: string };
  assert.ok(conversationId);
  assert.notEqual(conversationId, old.id);

  const lateMessages = [{ role: "assistant" as const, content: "Late reply", createdAt: old.updatedAt }];
  assert.equal(await store.saveTutorReplyIfUnchanged({ ...old, messages: lateMessages }, [], false), false);
  const current = await store.getConversation(owner.id, undefined, COURSE_ID, PRIVATE_LP, "lecture");
  assert.equal(current.id, conversationId);
  assert.equal(current.mode, "socratic");
  assert.deepEqual(current.messages, []);
  assert.equal(await store.saveTutorReplyIfUnchanged({ ...current, messages: lateMessages }, [], false), true);
});

test("undo removes only the owner's last turn and an older stream cannot restore it", async () => {
  const timestamp = "2026-11-06T10:00:00.000Z";
  const conversation: import("../../services/productStore").ProductConversation = {
    id: "tutor-undo", userId: "undo-owner", courseId: "undo-course", lessonId: "undo-lesson", mode: "lecture", updatedAt: timestamp,
    messages: [{ role: "user", content: "Question", createdAt: timestamp }, { role: "assistant", content: "Answer", createdAt: timestamp }],
  };
  await store.saveConversation(conversation);
  assert.equal(await store.trimLastTutorTurn("other-user", conversation.id, conversation.courseId, "undo-lesson", timestamp), null);
  assert.equal(await store.trimLastTutorTurn(conversation.userId, conversation.id, conversation.courseId, "undo-lesson", "wrong"), null);
  assert.equal((await store.trimLastTutorTurn(conversation.userId, conversation.id, conversation.courseId, "undo-lesson", timestamp))?.question, "Question");
  assert.equal(await store.saveTutorReplyIfUnchanged(conversation, conversation.messages, true), false);
  assert.deepEqual((await store.getConversation(conversation.userId, conversation.id, conversation.courseId, "undo-lesson", "lecture")).messages, []);
});

for (const mode of ["lecture", "socratic"] as const) {
  test(`Tutor replays only the matching first ${mode} operation from its original empty chat`, async (t) => {
    const { GET, POST } = await import("../../app/api/ai-tutor/route");
    const owner = await verifiedUser(store, `first-${mode}@example.test`);
    await purchaseCourse(store, owner.id);
    const session = await store.createSession(owner.id);
    const course = await store.getProductCourse(COURSE_ID);
    assert.ok(course);
    const previousUrl = process.env.KS_TUTOR_BASE_URL;
    process.env.KS_TUTOR_BASE_URL = "http://tutor.test";
    t.after(() => {
      if (previousUrl === undefined) delete process.env.KS_TUTOR_BASE_URL;
      else process.env.KS_TUTOR_BASE_URL = previousUrl;
    });
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
      const { pathname } = new URL(input);
      if (pathname === "/api/user/ai-tutors") return Response.json({ data: [{
        externalId: course.slug, courseRef: { source: "legacy", key: course.slug }, available: true, online: true,
      }] });
      if (pathname.endsWith("/welcome")) return Response.json({ data: { welcome: "" } });
      if (pathname.startsWith("/api/portal/v1/courseware/")) return Response.json({ data: [] });
      assert.equal(pathname, "/api/user/ai/chat-stream");
      assert.equal(JSON.parse(String(init?.body)).mode, mode.toUpperCase());
      calls++;
      return new Response(`data: {"delta":"Reply ${calls}"}\n\ndata: {"done":true}\n\n`);
    });
    const origin = "http://portal.test";
    const endpoint = origin + "/api/ai-tutor";
    const headers = { Origin: origin, Cookie: `learning_guide_session=${session.token}`, Accept: "application/x-ndjson", "Content-Type": "application/json" };
    const scope = { courseId: course.id, lessonId: PRIVATE_LP, mode };
    const open = async () => (await (await GET(new Request(endpoint + "?" + new URLSearchParams(scope), { headers }))).json()).conversation;
    const initial = await open();
    assert.deepEqual(initial.messages, []);
    const body = { ...scope, message: "How does this work?", conversationId: initial.id, eventId: randomUUID() };
    const send = (changes = {}) => POST(new Request(endpoint, { method: "POST", headers, body: JSON.stringify({ ...body, ...changes }) }));
    const conflict = async (changes = {}) => {
      const response = await send(changes);
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, "AI_TUTOR_CONVERSATION_CHANGED");
    };
    const first = await send();
    const original = await first.text();
    assert.match(original, /"done":true/);
    const saved = await open();
    assert.equal(saved.messages.length, 2);
    assert.notEqual(saved.id, initial.id);
    for (const conversationId of [initial.id, saved.id]) {
      const replay = await send({ conversationId });
      assert.equal(await replay.text(), original);
      assert.equal(replay.headers.get("X-Conversation-Id"), saved.id);
      assert.equal(replay.headers.get("X-Tutor-Answer-Id"), saved.messages[1].id);
    }
    await conflict({ message: "A different question" });
    await conflict({ mode: mode === "lecture" ? "socratic" : "lecture" });
    await conflict({ eventId: randomUUID() });
    await conflict({ conversationId: "unrelated" });
    assert.deepEqual(await open(), saved);
    assert.equal(calls, 1);
    const next = await send({ conversationId: saved.id, eventId: randomUUID(), message: "Continue" });
    assert.match(await next.text(), /"done":true/);
    await conflict();
    const latest = await open();
    assert.ok(await store.trimLastTutorTurn(owner.id, saved.id, course.id, PRIVATE_LP, latest.messages[2].createdAt));
    const legacy = await store.getConversation(owner.id, saved.id, course.id, PRIVATE_LP, mode);
    const operation = legacy.messages[1].operation;
    assert.ok(operation?.initialConversationHash);
    delete operation.initialConversationHash;
    await store.saveConversation(legacy);
    await conflict();
    assert.equal(await (await send({ conversationId: saved.id })).text(), original);
    assert.ok(await store.trimLastTutorTurn(owner.id, saved.id, course.id, PRIVATE_LP, saved.messages[0].createdAt));
    await conflict();
    assert.deepEqual((await open()).messages, []);
    await store.resetTutorConversation(owner.id, course.id, PRIVATE_LP, mode);
    await conflict();
    assert.deepEqual((await open()).messages, []);
    assert.equal(calls, 2);
  });
}

test("Tutor keeps a legacy turn on interrupted Retry and saves only complete replies", async (t) => {
  const { POST } = await import("../../app/api/ai-tutor/route");
  const owner = await verifiedUser(store, "tutor-stream@example.test");
  await purchaseCourse(store, owner.id);
  const session = await store.createSession(owner.id);
  const course = await store.getProductCourse(COURSE_ID);
  assert.ok(course);
  const createdAt = "2026-11-06T10:00:00.000Z";
  const conversation: import("../../services/productStore").ProductConversation = {
    id: "tutor-stream", userId: owner.id, courseId: course.id, lessonId: PRIVATE_LP, mode: "lecture", updatedAt: createdAt,
    messages: [{ role: "user", content: "Question", createdAt }, { role: "assistant", content: "Old answer", createdAt }],
  };
  await store.saveConversation(conversation);
  const previousUrl = process.env.KS_TUTOR_BASE_URL;
  process.env.KS_TUTOR_BASE_URL = "http://tutor.test";
  t.after(() => {
    if (previousUrl === undefined) delete process.env.KS_TUTOR_BASE_URL;
    else process.env.KS_TUTOR_BASE_URL = previousUrl;
  });

  let complete = false;
  let failedResponse: ((signal?: AbortSignal | null) => Response | Promise<Response>) | undefined;
  const requestIds = new Set<string>();
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(line));
  const histories: unknown[][] = [];
  const tutorRequests: Array<{ mode: string; conversationId?: string; history: unknown[] }> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/api/user/ai-tutors") {
      assert.equal(url.searchParams.get("source"), "legacy");
      assert.equal(url.searchParams.get("courseKey"), course.slug);
      return Response.json({ data: [{
        externalId: course.slug, courseRef: { source: "legacy", key: course.slug }, available: true, online: true,
      }] });
    }
    assert.equal(url.pathname, "/api/user/ai/chat-stream");
    assert.deepEqual(JSON.parse(String(init?.body)).courseRef, { source: "legacy", key: course.slug });
    const requestId = new Headers(init?.headers).get("X-Tutor-Request-Id");
    assert.ok(requestId && /^[\da-f-]{36}$/i.test(requestId));
    assert.equal(requestIds.has(requestId), false);
    requestIds.add(requestId);
    if (failedResponse) return failedResponse(init?.signal);
    const request = JSON.parse(String(init?.body)) as typeof tutorRequests[number];
    tutorRequests.push(request);
    histories.push(request.history);
    const runtime = { requestId, trace: { version: 1, run: { requestId, mode: request.mode }, progress: [] },
      ...(request.mode === "SOCRATIC" && { socraticTrace: "signed-socratic-state" }) };
    return new Response('data: {"delta":"New answer"}\n\n' + (complete ? `data: ${JSON.stringify({ done: true, runtime })}\n\n` : ""));
  });
  const origin = "http://portal.test";
  const send = (body: Record<string, string>, structured = false) => POST(new Request(origin + "/api/ai-tutor", {
    method: "POST",
    headers: { Origin: origin, Cookie: `learning_guide_session=${session.token}`, "Content-Type": "application/json", ...(structured ? { Accept: "application/x-ndjson" } : {}) },
    body: JSON.stringify({ courseId: course.id, lessonId: PRIVATE_LP, conversationId: conversation.id, ...body }),
  }));
  const read = async () => (await store.getConversation(owner.id, conversation.id, course.id, PRIVATE_LP, "lecture")).messages;
  const retry = { action: "retry", lastUserAt: createdAt, eventId: "531afaf6-c24c-4467-9551-92f793fc1325" };
  failedResponse = () => Response.json({ error: { code: "AI_REGENERATE_RATE_LIMITED", details: { retryAfterMs: 7100 } } }, { status: 429 });
  const limited = await send(retry);
  assert.equal(limited.status, 429);
  assert.ok(requestIds.has(limited.headers.get("X-Tutor-Request-Id")!));
  assert.equal(limited.headers.get("Retry-After"), "8");
  assert.equal((await limited.json()).retryAfterMs, 7100);
  assert.deepEqual(await read(), conversation.messages);

  const stale = await send({ ...retry, lastUserAt: "2026-11-06T10:00:01.000Z" });
  assert.equal(stale.status, 409);
  assert.ok(stale.headers.has("X-Tutor-Request-Id"));
  assert.deepEqual(await stale.json(), { ok: false, code: "AI_TUTOR_CONVERSATION_CHANGED", error: "Conversation changed." });
  assert.deepEqual(await read(), conversation.messages);

  for (const [status, code] of [[502, "AI_TUTOR_UPSTREAM_UNAVAILABLE"], [504, "AI_TUTOR_UPSTREAM_TIMEOUT"]] as const) {
    failedResponse = () => Response.json({ error: { code, message: "private network details" } }, { status });
    const response = await send(retry);
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { ok: false, code, error: "AI Tutor request failed." });
    assert.deepEqual(await read(), conversation.messages);
  }

  for (const [fail, status, code] of [
    [() => { throw new TypeError("private network details"); }, 503, "KS_TUTOR_UNAVAILABLE"],
    [() => new Response("Gateway timeout", { status: 504 }), 504, "AI_TUTOR_UPSTREAM_TIMEOUT"],
    [() => Response.json({ error: { code: "private network details", message: "private network details" } }, { status: 500 }), 502, "AI_TUTOR_UPSTREAM_UNAVAILABLE"],
    [() => Response.json({ error: { code: "INTERNAL_ERROR", message: "private network details" } }, { status: 502 }), 502, "AI_TUTOR_UPSTREAM_UNAVAILABLE"],
    [() => new Response("Bad gateway", { status: 502 }), 502, "AI_TUTOR_UPSTREAM_UNAVAILABLE"],
  ] as const) {
    failedResponse = fail;
    const failed = await send(retry, true);
    const requestId = failed.headers.get("X-Tutor-Request-Id");
    assert.ok(requestId && requestIds.has(requestId));
    assert.equal(failed.status, status);
    const result = await failed.json();
    assert.equal(result.code, code);
    assert.doesNotMatch(result.error, /private network details/);
    const warning = warnings.find(line => line.includes(requestId));
    assert.ok(warning);
    assert.equal(JSON.parse(warning).code, code);
    assert.doesNotMatch(warning, /private network details|Question|Old answer/);
    assert.deepEqual(await read(), conversation.messages);
  }

  const previousTimeout = process.env.KS_TUTOR_TIMEOUT_MS;
  try {
    process.env.KS_TUTOR_TIMEOUT_MS = "10";
    failedResponse = signal => new Promise<Response>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const timeout = await send(retry, true);
    assert.equal(timeout.status, 504);
    assert.equal((await timeout.json()).code, "AI_TUTOR_UPSTREAM_TIMEOUT");
    assert.deepEqual(await read(), conversation.messages);
  } finally {
    if (previousTimeout === undefined) delete process.env.KS_TUTOR_TIMEOUT_MS;
    else process.env.KS_TUTOR_TIMEOUT_MS = previousTimeout;
  }

  for (const [lastFrame, code] of [
    ["", "KS_TUTOR_STREAM_ERROR"],
    ["data: invalid JSON\n\n", "KS_TUTOR_STREAM_ERROR"],
    ['data: {"error":"details","code":"OTHER"}\n\n', "KS_TUTOR_STREAM_ERROR"],
    ['data: {"error":"details","code":"AI_TUTOR_UPSTREAM_TIMEOUT"}\n\n', "AI_TUTOR_UPSTREAM_TIMEOUT"],
  ]) {
    failedResponse = () => new Response('data: {"delta":"Partial"}\n\n' + lastFrame);
    const failed = await send(retry, true);
    assert.equal(failed.status, 200);
    assert.deepEqual((await failed.text()).trim().split("\n").map(line => JSON.parse(line)), [
      { delta: "Partial" }, { error: { code } },
    ]);
    assert.deepEqual(await read(), conversation.messages);
  }

  failedResponse = () => new Response('data: {"delta":"<courseware>"}\n\ndata: {"error":"private network details"}\n\n');
  const bufferedFailure = await send(retry);
  assert.equal(bufferedFailure.status, 502);
  assert.deepEqual(await bufferedFailure.json(), { ok: false, code: "KS_TUTOR_STREAM_ERROR", error: "AI Tutor request failed." });
  assert.deepEqual(await read(), conversation.messages);

  failedResponse = undefined;
  const interrupted = await send(retry);
  assert.equal(interrupted.status, 200);
  await assert.rejects(interrupted.text(), /stream ended early/);
  assert.deepEqual(await read(), conversation.messages);

  complete = true;
  const response = await send(retry);
  assert.ok(requestIds.has(response.headers.get("X-Tutor-Request-Id")!));
  assert.equal(await response.text(), "New answer");
  assert.match(response.headers.get("Content-Type") ?? "", /^text\/plain/);
  const messages = await read();
  assert.equal(messages.length, 2);
  assert.equal(messages[0].createdAt, createdAt);
  assert.ok(messages[0].id);
  assert.equal(messages[1].id, response.headers.get("X-Tutor-Answer-Id"));
  assert.equal(messages[1].turnNumber, 1);
  assert.equal(messages[1].runtime?.trace?.run.requestId, response.headers.get("X-Tutor-Request-Id"));
  assert.ok(messages[1].id);
  assert.notEqual(messages[0].id, messages[1].id);
  const replay = await send(retry);
  assert.notEqual(replay.headers.get("X-Tutor-Request-Id"), response.headers.get("X-Tutor-Request-Id"));
  assert.equal(await replay.text(), "New answer");
  assert.equal(replay.headers.get("X-Tutor-Answer-Id"), messages[1].id);
  assert.deepEqual(histories, [[], []]);

  const longerHistory = Array.from({ length: 40 }, (_, index) => ({
    ...(index % 2 === 1 && { turnNumber: (index+1)/2 }),
    role: index % 2 === 0 ? "user" as const : "assistant" as const, content: `Message ${index}`, createdAt,
  }));
  assert.equal(await store.saveTutorReplyIfUnchanged({ ...conversation, messages: longerHistory }, messages, true), true);
  const next = await send({ message: "Next question" });
  assert.equal(await next.text(), "New answer");
  assert.equal(histories[2].length, 10);
  assert.deepEqual(histories[2], longerHistory.slice(-10).map(({ role, content }) => ({ role, content })));
  const saved = await read();
  assert.equal(saved.length, 40);
  assert.deepEqual(saved.slice(0, 38), longerHistory.slice(2));
  assert.equal(saved.at(-1)?.turnNumber, 21);

  const socratic = await send({ mode: "socratic", message: "My reasoning" });
  assert.equal(await socratic.text(), "New answer");
  assert.equal((await read()).at(-1)?.runtime?.socraticTrace, "signed-socratic-state");
  assert.equal(await (await send({ mode: "socratic", message: "My answer" })).text(), "New answer");
  assert.equal(tutorRequests.at(-1)?.conversationId, conversation.id);
  assert.deepEqual(tutorRequests.at(-1)?.history.at(-1), { role: "assistant", content: "New answer", socraticTrace: "signed-socratic-state" });
  const socraticUserAt = (await read()).at(-2)?.createdAt;
  assert.ok(socraticUserAt);
  const regenerated = await send({ mode: "lecture", action: "retry", lastUserAt: socraticUserAt });
  assert.equal(await regenerated.text(), "New answer");
  assert.equal((await read()).at(-1)?.turnNumber, 23);
  assert.equal((await read()).at(-1)?.runtime?.trace?.run.requestId, regenerated.headers.get("X-Tutor-Request-Id"));
  assert.equal(tutorRequests.at(-1)?.mode, "SOCRATIC");
  assert.equal(tutorRequests.at(-1)?.conversationId, conversation.id);
  assert.deepEqual(tutorRequests.at(-1)?.history.at(-1), { role: "assistant", content: "New answer", socraticTrace: "signed-socratic-state" });
  assert.equal(await (await send({ message: "Continue this conversation" })).text(), "New answer");
  assert.equal(tutorRequests.at(-1)?.mode, "SOCRATIC");
  assert.equal(await (await send({ mode: "lecture", message: "A Lecture question" })).text(), "New answer");
  assert.equal(tutorRequests.at(-1)?.mode, "LECTURE");
  assert.equal(tutorRequests.at(-1)?.conversationId, undefined);
  assert.deepEqual(tutorRequests.at(-1)?.history.at(-1), { role: "assistant", content: "New answer" });

  const structured = await send({ message: "A structured question" }, true);
  const lines = (await structured.text()).trim().split("\n");
  const userCreatedAt = (await read()).at(-2)?.createdAt;
  assert.ok(userCreatedAt);
  assert.deepEqual(JSON.parse(lines.at(-1)!), { done: true, userCreatedAt });
  const refreshed = await send({ action: "retry", lastUserAt: userCreatedAt }, true);
  assert.equal(refreshed.status, 200);
  assert.deepEqual(JSON.parse((await refreshed.text()).trim().split("\n").at(-1)!), { done: true, userCreatedAt });
});

test("Feedback preference persists across sessions and belongs only to the signed-in learner", async (t) => {
  const { GET, PATCH } = await import("../../app/api/ai-tutor/feedback/route");
  const owner = await verifiedUser(store, "feedback-preference@example.test");
  const other = await verifiedUser(store, "feedback-preference-other@example.test");
  const firstSession = await store.createSession(owner.id);
  const otherSession = await store.createSession(other.id);
  const env = { TUTOR_FEEDBACK_ENABLED: "true", TUTOR_FEEDBACK_BACKOFFICE_URL: "http://backoffice.test", TUTOR_FEEDBACK_SERVICE_TOKEN: "test-only" };
  const previous = Object.keys(env).map(key => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);

  const origin = "http://portal.test";
  const endpoint = `${origin}/api/ai-tutor/feedback`;
  const status = async (token: string) => (await GET(new Request(endpoint, { headers: { Cookie: `learning_guide_session=${token}` } }))).json();
  const change = (token: string, value: unknown, requestOrigin = origin) => PATCH(new Request(endpoint, {
    method: "PATCH", headers: { Cookie: `learning_guide_session=${token}`, Origin: requestOrigin, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: value, userId: other.id }),
  }));

  assert.deepEqual(await status(firstSession.token), { enabled: false });
  assert.equal((await change("", true)).status, 401);
  assert.equal((await change(firstSession.token, true, "http://elsewhere.test")).status, 403);
  assert.equal((await change(firstSession.token, "true")).status, 400);
  assert.deepEqual(await (await change(firstSession.token, true)).json(), { ok: true, enabled: true });
  assert.deepEqual(await status(otherSession.token), { enabled: false });
  const nextSession = await store.createSession(owner.id, { replaceExisting: true });
  assert.deepEqual(await status(nextSession.token), { enabled: true });
  assert.deepEqual(await status(firstSession.token), { enabled: false });

  process.env.TUTOR_FEEDBACK_ENABLED = "false";
  assert.deepEqual(await status(nextSession.token), { enabled: false });
  assert.equal((await change(otherSession.token, true)).status, 403);
  assert.deepEqual(await (await change(nextSession.token, false)).json(), { ok: true, enabled: false });
  process.env.TUTOR_FEEDBACK_ENABLED = "true";
  assert.deepEqual(await status(nextSession.token), { enabled: false });
});

test("Feedback forwards an owned historical turn from the server and rejects another learner's conversation", async (t) => {
  const { submitTutorFeedback, tutorFeedbackAvailable } = await import("../../modules/tutor-feedback/service");
  const owner = await verifiedUser(store, "feedback-owner@example.test");
  const other = await verifiedUser(store, "feedback-other@example.test");
  await purchaseCourse(store, owner.id);
  await purchaseCourse(store, other.id);
  const course = await store.getProductCourse(COURSE_ID);
  assert.ok(course);
  const createdAt = "2026-11-20T10:00:00.000Z";
  await store.saveConversation({
    id: "feedback-chat", userId: owner.id, courseId: course.id, lessonId: PRIVATE_LP,
    mode: "lecture", updatedAt: createdAt,
    messages: [
      { role: "user", content: "Earlier question", createdAt },
      { id: "older-answer", turnNumber: 1, role: "assistant", content: "Stored Socratic answer", createdAt, mode: "socratic", runtime: {
        requestId: "run-1", socraticTrace: "private", trace: { version: 1, run: { requestId: "run-1", mode: "SOCRATIC" }, progress: [] }
      } },
      { role: "user", content: "Skipped question", createdAt },
      { id: "unselected", turnNumber: 2, role: "assistant", content: "Skipped answer", createdAt, mode: "lecture" },
      { role: "user", content: "Later question", createdAt },
      { id: "latest-answer", turnNumber: 3, role: "assistant", content: "Latest answer", createdAt, mode: "lecture" },
    ],
  });
  const config = { APP_ENV: "DEV", KS_TUTOR_BASE_URL: "http://127.0.0.1:3038/", TUTOR_FEEDBACK_ENABLED: "true", TUTOR_FEEDBACK_BACKOFFICE_URL: "", TUTOR_FEEDBACK_SERVICE_TOKEN: "feedback-test" };
  const original = Object.entries(config).map(([key]) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, config);
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "http://127.0.0.1:3038/api/integration/ai-tutor/feedback");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer feedback-test");
    const body = JSON.parse(String(init.body));
    assert.equal(body.reporterId, owner.id);
    assert.equal(body.externalId, course.slug);
    assert.equal(body.note, "Original feedback");
    if (body.scope === "selection") {
      assert.equal(body.courseRef.source, course.origin === "admin" ? "commerce" : "legacy");
      assert.deepEqual(body.turns, [
        {id:"older-answer",question:"Earlier question",answer:"Stored Socratic answer",mode:"SOCRATIC",turnNumber:1,answeredAt:createdAt,
          runtime:{requestId:"run-1",trace:{version:1,run:{requestId:"run-1",mode:"SOCRATIC"},progress:[]}}},
        {id:"latest-answer",question:"Later question",answer:"Latest answer",mode:"LECTURE",turnNumber:3,answeredAt:createdAt},
      ]);
      return Response.json({ success: true, data: { id: "case-2", reason: "sources", note: "Saved feedback" } });
    }
    assert.deepEqual(body.turns, [{ id: "older-answer", question: "Earlier question", answer: "Stored Socratic answer", mode: "SOCRATIC", runtime: { requestId: "run-1" } }]);
    return Response.json({ success: true, data: { id: "case-1" } });
  });
  const input = {
    courseId: COURSE_ID, lessonId: PRIVATE_LP, conversationId: "feedback-chat",
    startId: "older-answer", endId: "older-answer", scope: "answer", reason: "incorrect",
    note: " Original feedback ", turns: [{ answer: "Browser replacement" }],
  };
  await assert.rejects(submitTutorFeedback(other.id, input), { code: "FEEDBACK_CONVERSATION_MISSING" });
  await assert.rejects(submitTutorFeedback(owner.id, { ...input, endId: "missing" }), { code: "FEEDBACK_RANGE_CHANGED" });
  assert.deepEqual(await submitTutorFeedback(owner.id, input), { id: "case-1" });
  const selection = {courseId: COURSE_ID, lessonId: PRIVATE_LP, conversationId: input.conversationId, reason: input.reason,
    note: input.note, answerIds: ["latest-answer","older-answer"], turns: input.turns};
  await assert.rejects(submitTutorFeedback(other.id, selection), {code:"FEEDBACK_CONVERSATION_MISSING"});
  await assert.rejects(submitTutorFeedback(owner.id, {...selection,answerIds:["latest-answer","missing"]}), {code:"FEEDBACK_RANGE_CHANGED"});
  await assert.rejects(submitTutorFeedback(owner.id, {...selection,scope:"range"}), {code:"INVALID_FEEDBACK"});
  await assert.rejects(submitTutorFeedback(owner.id, {...selection,conversationId:"assessment-123"}), {code:"INVALID_FEEDBACK"});
  assert.deepEqual(await submitTutorFeedback(owner.id, selection), {id:"case-2",reason:"sources",note:"Saved feedback"});
  process.env.APP_ENV = "SIT";
  assert.equal(tutorFeedbackAvailable(), false);
  process.env.APP_ENV = "DEV";
  process.env.KS_TUTOR_BASE_URL = "https://tutor.example.test";
  assert.equal(tutorFeedbackAvailable(), false);
  process.env.TUTOR_FEEDBACK_BACKOFFICE_URL = "https://backoffice.example.test";
  assert.equal(tutorFeedbackAvailable(), true);
  delete process.env.TUTOR_FEEDBACK_SERVICE_TOKEN;
  assert.equal(tutorFeedbackAvailable(), false);
  process.env.TUTOR_FEEDBACK_SERVICE_TOKEN = config.TUTOR_FEEDBACK_SERVICE_TOKEN;
  process.env.TUTOR_FEEDBACK_ENABLED = "false";
  await assert.rejects(submitTutorFeedback(owner.id, input), { code: "FEEDBACK_DISABLED" });
  assert.equal(fetchMock.mock.callCount(), 2);
});
