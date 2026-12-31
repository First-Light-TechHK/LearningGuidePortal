import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { stop } from "esbuild";
import { SESSION_COOKIE } from "../../services/productAuth";

const cwd = process.cwd();
const env = { ...process.env };
const tutorRef = { source: "legacy", key: "german-history", knowledgeCourseId: "cd41c40b-b3cd-4aac-8549-ed690b562d87" };
let directory = "";
let token = "";
let strangerToken = "";
type Route = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
let postGroup: Route;
let getGroups: Route;
let getGroup: Route;
let getRoom: Route;
let postJoin: Route;
let postSession: Route;
let postEnter: Route;
let postToken: Route;
let postLiveKitIncident: Route;
let patchSession: Route;
let postStart: Route;
let postTutor: Route;
let postCancelSession: Route;
let postHeartbeat: Route;
let getEntry: Route;
let memberToken = "";
let otherMemberToken = "";
let filledTokens: string[] = [];

function call(handler: (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>, url: string, body?: unknown, cookie?: string, params?: Record<string, string>, method = body === undefined ? "GET" : "POST") {
  return handler(new Request(url, {
    method,
    headers: { "content-type": "application/json", origin: new URL(url).origin, cookie: cookie ? `${SESSION_COOKIE}=${cookie}` : "" },
    body: body === undefined ? undefined : JSON.stringify(body)
  }), { params: Promise.resolve(params || {}) });
}

before(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "lg-study-group-api-"));
  process.chdir(directory);
  process.env.APP_ENV = "DEV";
  process.env.STORAGE_BACKEND = "local";
  // This fixture writes product.json and resets the local group directory.
  // The parent runner can also provide the DB for the separate PostgreSQL proofs.
  delete process.env.DATABASE_URL;
  delete process.env.STUDY_GROUP_STORE;
  process.env.SESSION_SECRET = "test-session-secret-with-at-least-32-characters";
  delete process.env.LIVEKIT_API_KEY;
  delete process.env.LIVEKIT_API_SECRET;
  delete process.env.LIVEKIT_URL;
  process.env.LIVEKIT_PROJECTS_JSON = JSON.stringify([{
    id: "local-test",
    url: "wss://livekit.example.test",
    state: "active",
    credentialSecretId: "local-test"
  }]);
  process.env.LIVEKIT_LOCAL_CREDENTIALS_JSON = JSON.stringify({
    "local-test": { apiKey: "lk-key", apiSecret: "lk-secret-at-least-32-characters" }
  });
  process.env.LIVEKIT_FAKE_GATEWAY = "1";
  process.env.STUDY_GROUP_TOKEN_LOG_KEY = Buffer.alloc(32, 9).toString("base64");
  // KS-owned room Tutor (2026-10-23): the API routes read the course's
  // Online state through the KS client. Keep it online for these cases so the
  // existing schedule/start/tutor flows remain testable without a KS server.
  process.env.KS_TUTOR_BASE_URL = "http://ks.test";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("/api/user/ai-tutors")) {
      const params = new URL(String(input)).searchParams;
      const matches = params.get("source") === tutorRef.source && params.get("courseKey") === tutorRef.key &&
        params.get("knowledgeCourseId") === tutorRef.knowledgeCourseId;
      return Response.json({ success: true, data: matches ? [{ externalId: tutorRef.key, courseRef: tutorRef, online: true, available: true }] : [] });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  const store = await import("../../services/productStore");
  const files = await import("../../services/fileStore");
  const data = await store.ensureProductData();
  const now = new Date().toISOString();
  const later = new Date(Date.now() + 86_400_000).toISOString();
  data.users.push(
    { id: "api-host", email: "host@example.test", passwordHash: null, nickname: "Anna", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-stranger", email: "stranger@example.test", passwordHash: null, nickname: "Sam", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-m1", email: "m1@example.test", passwordHash: null, nickname: "Mia", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-m2", email: "m2@example.test", passwordHash: null, nickname: "Noah", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-m3", email: "m3@example.test", passwordHash: null, nickname: "Ada", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-m4", email: "m4@example.test", passwordHash: null, nickname: "Ben", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-m5", email: "m5@example.test", passwordHash: null, nickname: "Cleo", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" },
    { id: "api-m6", email: "m6@example.test", passwordHash: null, nickname: "Dan", locale: "en-GB", status: "active", emailVerifiedAt: now, createdAt: now, role: "student" }
  );
  data.courses.push({ id: "api-course", slug: tutorRef.key, tutorKnowledgeCourseId: tutorRef.knowledgeCourseId, title: "German History", description: "Course", status: "published", sections: [], createdAt: now, updatedAt: now });
  data.entitlements.push(
    { id: "api-access", userId: "api-host", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" },
    { id: "api-access-m1", userId: "api-m1", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" },
    { id: "api-access-m2", userId: "api-m2", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" },
    { id: "api-access-m3", userId: "api-m3", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" },
    { id: "api-access-m4", userId: "api-m4", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" },
    { id: "api-access-m5", userId: "api-m5", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" },
    { id: "api-access-m6", userId: "api-m6", courseId: "api-course", state: "active", source: "purchase", validTo: later, scope: "course", scopeId: "api-course", device: "pc" }
  );
  await files.atomicWriteJson(path.join(files.systemRoot(), "learning_guide", "product.json"), data);
  token = (await store.createSession("api-host")).token;
  strangerToken = (await store.createSession("api-stranger")).token;
  memberToken = (await store.createSession("api-m1")).token;
  otherMemberToken = (await store.createSession("api-m2")).token;
  filledTokens = [];
  for (const id of ["api-m1", "api-m2", "api-m3", "api-m4", "api-m5", "api-m6"]) filledTokens.push((await store.createSession(id)).token);
  postGroup = (await import("../../app/api/study-groups/route")).POST as unknown as Route;
  getGroups = (await import("../../app/api/study-groups/route")).GET as unknown as Route;
  getGroup = (await import("../../app/api/study-groups/[groupId]/route")).GET as unknown as Route;
  getRoom = (await import("../../app/api/study-groups/sessions/[sessionId]/route")).GET as unknown as Route;
  postJoin = (await import("../../app/api/study-groups/[groupId]/join/route")).POST as unknown as Route;
  postSession = (await import("../../app/api/study-groups/[groupId]/sessions/route")).POST as unknown as Route;
  postEnter = (await import("../../app/api/study-groups/sessions/[sessionId]/enter/route")).POST as unknown as Route;
  postHeartbeat = (await import("../../app/api/study-groups/sessions/[sessionId]/heartbeat/route")).POST as unknown as Route;
  postToken = (await import("../../app/api/study-groups/sessions/[sessionId]/token/route")).POST as unknown as Route;
  postLiveKitIncident = (await import("../../app/api/study-groups/sessions/[sessionId]/livekit-incident/route")).POST as unknown as Route;
  patchSession = (await import("../../app/api/study-groups/sessions/[sessionId]/route")).PATCH as unknown as Route;
  postStart = (await import("../../app/api/study-groups/sessions/[sessionId]/start/route")).POST as unknown as Route;
  postTutor = (await import("../../app/api/study-groups/sessions/[sessionId]/tutor/route")).POST as unknown as Route;
  postCancelSession = (await import("../../app/api/study-groups/sessions/[sessionId]/cancel/route")).POST as unknown as Route;
  getEntry = (await import("../../app/api/study-groups/sessions/[sessionId]/entry/route")).GET as unknown as Route;
});

beforeEach(async () => {
  // The AI Tutor POST answers after its response; a previous test's delivery
  // must finish before its store is wiped.
  await (await import("../../modules/group-study/tutorHttp")).tutorDeliveriesSettled();
  await rm(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group"), { recursive: true, force: true });
});

after(async () => {
  await (await import("../../modules/group-study/tutorHttp")).tutorDeliveriesSettled();
  process.chdir(cwd);
  if (process.platform === "win32") await stop();
  process.env = env;
  await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

test("Mine only returns the signed-in learner's memberships and the complete public card", async () => {
  const route = "http://localhost/api/study-groups?view=mine";
  assert.equal((await call(getGroups, route)).status, 401);
  const created = await call(postGroup, "http://localhost/api/study-groups", {
    title: "My group", courseId: "api-course", about: "A new Study Group."
  }, token);
  assert.equal(created.status, 200);
  const card = (await created.json()).data;
  const owner = await call(getGroups, route, undefined, token);
  assert.equal(owner.status, 200);
  assert.deepEqual((await owner.json()).data, [card]);
  const stranger = await call(getGroups, route + "&userId=" + encodeURIComponent(card.hostUserId), undefined, strangerToken);
  assert.equal(stranger.status, 200);
  assert.deepEqual((await stranger.json()).data, []);
});

test("study group API requires a session, hides sessions until join, and does not store the LiveKit token", async () => {
  const anonymous = await call(postGroup, "http://localhost/api/study-groups", { title: "Group", courseId: "api-course", about: "About" });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).code, "unauthenticated");

  const missing = await call(postGroup, "http://localhost/api/study-groups", { title: "", courseId: "api-course", about: "About" }, token);
  assert.equal(missing.status, 400);

  const denied = await call(postGroup, "http://localhost/api/study-groups", { title: "Nope", courseId: "api-course", about: "About" }, strangerToken);
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).code, "course_access_required");

  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Weimar", courseId: "api-course", about: "About the group." }, token);
  const duplicate = await call(postGroup, "http://localhost/api/study-groups", { title: "Another title", courseId: "api-course", about: "Different about." }, token);
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "group_already_exists");
  assert.equal(created.status, 200);
  const createdBody = await created.json();
  assert.equal(createdBody.ok, true);
  assert.equal(createdBody.data.role, "host");
  const groupId = createdBody.data.id as string;

  const discovered = await call(getGroups, "http://localhost/api/study-groups?view=discover", undefined, strangerToken);
  assert.equal(discovered.status, 200);
  assert.equal((await discovered.json()).data.some((item: { id: string }) => item.id === groupId), true);

  const joined = await call(postJoin, `http://localhost/api/study-groups/${groupId}/join`, {}, strangerToken, { groupId });
  assert.equal(joined.status, 403);

  const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Session",
    startsAt,
    durationSeconds: 1800,
    maxParticipants: 2
  }, token, { groupId });
  assert.equal(scheduled.status, 200);
  const sessionId = (await scheduled.json()).data.id as string;
  const entered = await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, token, { sessionId });
  assert.equal(entered.status, 200);
  const preStart = await call(postToken, `http://localhost/api/study-groups/sessions/${sessionId}/token`, {}, token, { sessionId });
  assert.equal(preStart.status, 409);
  assert.equal((await preStart.json()).code, "session_not_open");
  const started = await call(postStart, `http://localhost/api/study-groups/sessions/${sessionId}/start`, {}, token, { sessionId });
  assert.equal(started.status, 200);
  const issued = await call(postToken, `http://localhost/api/study-groups/sessions/${sessionId}/token`, {}, token, { sessionId });
  assert.equal(issued.status, 200);
  const issuedBody = await issued.json();
  const malformedRecovery = await call(postToken, `http://localhost/api/study-groups/sessions/${sessionId}/token`, { recovery: "yes" }, token, { sessionId });
  assert.equal(malformedRecovery.status, 400);
  const simulatedRecovery = await call(postToken, `http://localhost/api/study-groups/sessions/${sessionId}/token`, { recovery: true }, token, { sessionId });
  assert.equal(simulatedRecovery.status, 503);
  assert.equal((await simulatedRecovery.json()).code, "unavailable");
  const incident = await call(postLiveKitIncident, `http://localhost/api/study-groups/sessions/${sessionId}/livekit-incident`, { code: "join_failed" }, token, { sessionId });
  assert.equal(incident.status, 202);
  assert.equal((await incident.json()).code, "ok");
  const badIncident = await call(postLiveKitIncident, `http://localhost/api/study-groups/sessions/${sessionId}/livekit-incident`, { code: "provider_stacktrace" }, token, { sessionId });
  assert.equal(badIncident.status, 400);
  const foreignIncident = await call(postLiveKitIncident, `http://localhost/api/study-groups/sessions/${sessionId}/livekit-incident`, { code: "join_failed" }, strangerToken, { sessionId });
  assert.equal(foreignIncident.status, 403);
  const storeFile = await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8");
  assert.equal(storeFile.includes(issuedBody.data.token), false);
  assert.equal(storeFile.includes("lk-secret-at-least-32-characters"), false);
  const wrong = await call(postToken, "http://localhost/api/study-groups/sessions/missing/token", {}, token, { sessionId: "missing" });
  assert.equal(wrong.status, 404);

  const startsLater = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
  // Owner ruling 2026-10-15 (BUG-0128): the Session Title boundary is 50 characters
  // (this probe previously encoded the 20 character limit).
  const title = "1234567890".repeat(5);
  const accepted = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title,
    startsAt: startsLater,
    durationSeconds: 1200,
    maxParticipants: 4
  }, token, { groupId });
  assert.equal(accepted.status, 200);
  const acceptedBody = await accepted.json();
  assert.equal(acceptedBody.data.title, title);
  assert.equal(acceptedBody.data.durationSeconds, 1200);
  assert.equal(acceptedBody.data.durationMinutes, undefined);
  const storedSeconds = await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8");
  assert.equal(storedSeconds.includes("durationMinutes"), false);
  assert.equal(storedSeconds.includes("\"durationSeconds\":1200"), true);
  const tooLong = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: `${title}x`,
    startsAt: startsLater,
    durationSeconds: 1200,
    maxParticipants: 4
  }, token, { groupId });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, "validation");
  const missingDuration = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "No duration",
    startsAt: startsLater,
    maxParticipants: 4
  }, token, { groupId });
  assert.equal(missingDuration.status, 400);
  assert.equal((await missingDuration.json()).code, "validation");
  const minutesOnly = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Minutes",
    startsAt: startsLater,
    durationMinutes: 90,
    maxParticipants: 4
  }, token, { groupId });
  assert.equal(minutesOnly.status, 400);
  assert.equal((await minutesOnly.json()).code, "validation");
  const bareMinute = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Bare",
    startsAt: startsLater,
    durationSeconds: 30,
    maxParticipants: 4
  }, token, { groupId });
  assert.equal(bareMinute.status, 400);
  assert.equal((await bareMinute.json()).code, "validation");
  for (const durationSeconds of [45, 60, 90, 25, 1]) {
    const rejected = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
      title: "Other",
      startsAt: startsLater,
      durationSeconds,
      maxParticipants: 4
    }, token, { groupId });
    assert.equal(rejected.status, 400);
  }
});

test("enter uses server receipt time and an upcoming Session keeps its maximum and its people (BUG-0157)", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Race", courseId: "api-course", about: "About the race." }, token);
  const groupId = (await created.json()).data.id as string;
  await call(postJoin, `http://localhost/api/study-groups/${groupId}/join`, {}, memberToken, { groupId });
  await call(postJoin, `http://localhost/api/study-groups/${groupId}/join`, {}, otherMemberToken, { groupId });
  const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Race session",
    startsAt,
    durationSeconds: 1800,
    maxParticipants: 2
  }, token, { groupId });
  const sessionId = (await scheduled.json()).data.id as string;
  const hostEntered = await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, token, { sessionId });
  assert.equal(hostEntered.status, 200);
  const earlyClaim = "2000-01-01T00:00:00.000Z";
  const lateClaim = "2099-01-01T00:00:00.000Z";
  const first = call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, { requestedAt: lateClaim }, memberToken, { sessionId });
  const second = call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, { requestedAt: earlyClaim }, otherMemberToken, { sessionId });
  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.deepEqual([firstResult.status, secondResult.status].sort((a, b) => a - b), [200, 409]);
  const storeFile = await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8");
  const store = JSON.parse(storeFile) as { presences: Array<{ sessionId: string; userId: string; requestedAt: string; leftAt: string | null }> };
  const seated = store.presences.filter((item) => item.sessionId === sessionId && !item.leftAt);
  const seatedUsers = new Set(seated.map((item) => item.userId));
  assert.equal(seated.length, 2);
  assert.equal(seatedUsers.has("api-host"), true);
  assert.equal(seatedUsers.has("api-m1") !== seatedUsers.has("api-m2"), true);
  assert.equal(seated.some((item) => item.requestedAt === earlyClaim || item.requestedAt === lateClaim), false);
  const wide = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Wide",
    startsAt,
    durationSeconds: 1800,
    maxParticipants: 6
  }, token, { groupId });
  const wideId = (await wide.json()).data.id as string;
  assert.equal((await call(postEnter, `http://localhost/api/study-groups/sessions/${wideId}/enter`, {}, token, { sessionId: wideId })).status, 200);
  assert.equal((await call(postEnter, `http://localhost/api/study-groups/sessions/${wideId}/enter`, {}, memberToken, { sessionId: wideId })).status, 200);
  assert.equal((await call(postEnter, `http://localhost/api/study-groups/sessions/${wideId}/enter`, {}, otherMemberToken, { sessionId: wideId })).status, 200);
  const shrunk = await call(patchSession, `http://localhost/api/study-groups/sessions/${wideId}`, {
    groupId,
    maxParticipants: 2
  }, token, { sessionId: wideId }, "PATCH");
  assert.equal(shrunk.status, 403);
  assert.equal((await shrunk.json()).code, "session_time_only");
  const after = JSON.parse(await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8")) as { presences: Array<{ sessionId: string; leftAt: string | null }>; sessions: Array<{ id: string; maxParticipants: number }> };
  assert.equal(after.presences.filter((item) => item.sessionId === wideId && !item.leftAt).length, 3);
  assert.equal(after.sessions.find((item) => item.id === wideId)?.maxParticipants, 6);
});

test("room AI Tutor uses the pinned course, deduplicates requests, and rejects incomplete streams", async () => {
  const fetches: string[] = [];
  const chatRequests: { courseRef: unknown; channel: string; message: string }[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    fetches.push(String(input));
    if (String(input).endsWith("/api/user/ai/chat-stream")) {
      const request = JSON.parse(String(init?.body)) as typeof chatRequests[number];
      chatRequests.push(request);
      const stream = 'data: {"delta":"A fixture answer."}\n\n';
      return new Response(request.message.length === 4000 ? stream : stream + 'data: {"done":true}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (String(input).includes("/api/user/ai-tutors")) return originalFetch(input, init);
    throw new Error("provider");
  }) as typeof fetch;
  try {
    const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Tutor", courseId: "api-course", about: "About the tutor queue." }, token);
    const groupId = (await created.json()).data.id as string;
    const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
      title: "Tutor session",
      startsAt,
      durationSeconds: 1800,
      maxParticipants: 4,
      aiTutorEnabled: true
    }, token, { groupId });
    assert.equal(scheduled.status, 200);
    const sessionId = (await scheduled.json()).data.id as string;
    assert.equal((await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, token, { sessionId })).status, 200);
    assert.equal((await call(postStart, `http://localhost/api/study-groups/sessions/${sessionId}/start`, {}, token, { sessionId })).status, 200);
    const occupancyBefore = JSON.parse(await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8")) as { presences: Array<{ sessionId: string; leftAt: string | null }> };
    const beforeCount = occupancyBefore.presences.filter((item) => item.sessionId === sessionId && !item.leftAt).length;
    const queued = await call(postTutor, `http://localhost/api/study-groups/sessions/${sessionId}/tutor`, {
      text: "Why 1933?",
      clientEventId: "evt-api-1",
      receivedAt: "1999-01-01T00:00:00.000Z"
    }, token, { sessionId });
    assert.equal(queued.status, 200);
    const body = await queued.json();
    assert.equal(body.data.userId, "api-host");
    assert.equal(body.data.sessionId, sessionId);
    assert.equal(body.data.text, "Why 1933?");
    assert.notEqual(body.data.receivedAt, "1999-01-01T00:00:00.000Z");
    const replay = await call(postTutor, `http://localhost/api/study-groups/sessions/${sessionId}/tutor`, {
      text: "Different",
      clientEventId: "evt-api-1"
    }, token, { sessionId });
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).data.id, body.data.id);
    // The learning-page AI Tutor cap (4000) applies to the room queue too:
    // over the limit is a validation failure, not an unbounded model prompt.
    const tooLong = await call(postTutor, `http://localhost/api/study-groups/sessions/${sessionId}/tutor`, {
      text: "x".repeat(4001),
      clientEventId: "evt-api-too-long"
    }, token, { sessionId });
    assert.equal(tooLong.status, 400);
    assert.equal((await tooLong.json()).code, "validation");
    const atLimit = await call(postTutor, `http://localhost/api/study-groups/sessions/${sessionId}/tutor`, {
      text: "x".repeat(4000),
      clientEventId: "evt-api-at-limit"
    }, token, { sessionId });
    assert.equal(atLimit.status, 200);
    assert.equal((await atLimit.json()).data.text.length, 4000);
    await (await import("../../modules/group-study/tutorHttp")).tutorDeliveriesSettled();
    assert.equal(chatRequests.filter((request) => request.message === "Why 1933?").length, 1);
    for (const request of chatRequests) {
      assert.deepEqual(request.courseRef, tutorRef);
      assert.equal(request.channel, "study-group");
    }
    const stored = JSON.parse(await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8")) as { tutorRequests: Array<{ clientEventId: string; terminalReason: string }>; presences: Array<{ sessionId: string; leftAt: string | null }>; chat?: unknown };
    assert.equal(stored.tutorRequests.filter((item) => item.clientEventId === "evt-api-1").length, 1);
    assert.equal(stored.tutorRequests.find((item) => item.clientEventId === "evt-api-1")?.terminalReason, "answered");
    assert.equal(stored.tutorRequests.find((item) => item.clientEventId === "evt-api-at-limit")?.terminalReason, "model_failed");
    assert.equal(stored.chat, undefined);
    assert.equal(stored.presences.filter((item) => item.sessionId === sessionId && !item.leftAt).length, beforeCount);
    assert.equal(fetches.some((url) => url.includes("openrouter.ai")), false);
    // The room Tutor now asks KS's Lecture chat-stream; the fake LiveKit
    // gateway and the KS availability/chat calls are the only network paths.
    assert.equal(fetches.every((url) => url.includes("livekit.example.test") || url.includes("ks.test")), true);
    const log = await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "token-issuance.log"), "utf8").catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? "" : Promise.reject(error));
    assert.equal(log.includes(body.data.text), false);
    const secret = "fake-tutor-secret-not-in-response";
    process.env.STUDY_GROUP_TUTOR_KEY_UNUSED = secret;
    const raw = JSON.stringify(body);
    assert.equal(raw.includes(secret), false);
    assert.equal(fetches.join("\n").includes(secret), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("create, join, schedule, and the waiting room keeps the Host's seat", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Full room", courseId: "api-course", about: "About the full group." }, token);
  assert.equal(created.status, 200);
  const groupId = (await created.json()).data.id as string;
  for (const cookie of filledTokens) {
    const joined = await call(postJoin, `http://localhost/api/study-groups/${groupId}/join`, {}, cookie, { groupId });
    assert.equal(joined.status, 200);
  }
  const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Six seats",
    startsAt,
    durationSeconds: 1800,
    maxParticipants: 6
  }, token, { groupId });
  assert.equal(scheduled.status, 200);
  const scheduledBody = await scheduled.json();
  assert.equal(scheduledBody.data.durationSeconds, 1800);
  assert.equal(scheduledBody.data.durationMinutes, undefined);
  const sessionId = scheduledBody.data.id as string;
  // Starting Soon keeps one seat for the Host (QA 2026-10-19): the first
  // five members take seats, the sixth is refused, and the Host still gets in.
  const [lastMember, ...firstMembers] = [...filledTokens].reverse();
  for (const cookie of firstMembers) {
    const entered = await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, cookie, { sessionId });
    assert.equal(entered.status, 200);
  }
  const refused = await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, lastMember, { sessionId });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).code, "session_full");
  const host = await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, token, { sessionId });
  assert.equal(host.status, 200);
  const stored = JSON.parse(await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8")) as { sessions: Array<{ id: string; durationSeconds: number }>; presences: Array<{ sessionId: string; userId: string; leftAt: string | null }> };
  assert.equal(stored.sessions.find((item) => item.id === sessionId)?.durationSeconds, 1800);
  assert.equal(JSON.stringify(stored).includes("durationMinutes"), false);
  const seated = stored.presences.filter((item) => item.sessionId === sessionId && !item.leftAt);
  assert.equal(seated.length, 6);
  assert.equal(seated.some((item) => item.userId === "api-host"), true);
});

test("the schedule route accepts an optional UUID and cannot replay a changed or cancelled attempt", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Route retry", courseId: "api-course" }, token);
  assert.equal(created.status, 200);
  const groupId = (await created.json()).data.id as string;
  const url = `http://localhost/api/study-groups/${groupId}/sessions`;
  const input = {
    clientEventId: "37a137df-7b97-4e92-adeb-efe4423e4633", title: "Keep one",
    startsAt: new Date(Date.now() + 5 * 60_000).toISOString(), durationSeconds: 1800, maxParticipants: 4, aiTutorEnabled: false,
  };
  for (const clientEventId of [null, 42, "", "not-a-uuid", "a".repeat(100)]) {
    const invalid = await call(postSession, url, { ...input, clientEventId }, token, { groupId });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "validation");
  }
  const attempts = await Promise.all(Array.from({ length: 2 }, () => call(postSession, url, input, token, { groupId })));
  assert.deepEqual(attempts.map((response) => response.status), [200, 200]);
  const [{ data: first }, { data: second }] = await Promise.all(attempts.map((response) => response.json()));
  assert.equal(first.id, second.id);
  assert.equal((await call(postSession, url, { ...input, title: "Changed" }, token, { groupId })).status, 409);
  assert.equal((await call(postSession, url, input, strangerToken, { groupId })).status, 403);
  const sessionId = first.id as string;
  assert.equal((await call(postCancelSession, `http://localhost/api/study-groups/sessions/${sessionId}/cancel`, {}, token, { sessionId })).status, 200);
  assert.equal((await call(postSession, url, input, token, { groupId })).status, 409);
});

test("the heartbeat renews only the caller's own seat and says when it is gone", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Heartbeat room", courseId: "api-course", about: "About the heartbeat." }, token);
  const groupId = (await created.json()).data.id as string;
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Heartbeat",
    startsAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    durationSeconds: 1800,
    maxParticipants: 4
  }, token, { groupId });
  const sessionId = (await scheduled.json()).data.id as string;
  const url = `http://localhost/api/study-groups/sessions/${sessionId}/heartbeat`;
  assert.equal((await call(postHeartbeat, url, {}, undefined, { sessionId })).status, 401);
  const before = await call(postHeartbeat, url, {}, token, { sessionId });
  assert.equal(before.status, 200);
  assert.deepEqual((await before.json()).data, { seated: false, occupancy: 0, state: "starting_soon" });
  await call(postEnter, `http://localhost/api/study-groups/sessions/${sessionId}/enter`, {}, token, { sessionId });
  // A held seat is renewed on the fast path, which only confirms the seat.
  assert.deepEqual((await (await call(postHeartbeat, url, {}, token, { sessionId })).json()).data, { seated: true });
  // Someone outside the group learns nothing about the session.
  assert.equal((await call(postHeartbeat, url, {}, strangerToken, { sessionId })).status >= 400, true);
});

test("the reminders view requires a session and returns only current reminders", async () => {
  const anonymous = await call(getGroups, "http://localhost/api/study-groups?view=reminders");
  assert.equal(anonymous.status, 401);
  const store = await import("../../services/productStore");
  // Legacy unlinked reminder rows and other notification titles never surface
  // in the reminders view (BUG-0109).
  await store.recordUserNotification("api-host", "Live Session reminder", "Weimar 1933 starts in 10 minutes.");
  await store.recordUserNotification("api-host", "Order receipt", "Not a reminder.");
  // A real upcoming Session inside its Starting Soon window produces a valid,
  // Session-linked reminder: the reminders view dispatches it before answering.
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Reminder group", courseId: "api-course", about: "About the reminders." }, token);
  const groupId = (await created.json()).data.id as string;
  const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Weimar 1933",
    startsAt,
    durationSeconds: 1800,
    maxParticipants: 4
  }, token, { groupId });
  const sessionId = (await scheduled.json()).data.id as string;
  const response = await call(getGroups, "http://localhost/api/study-groups?view=reminders", undefined, token);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.data.some((item: { body: string }) => item.body === "Weimar 1933 starts in 10 minutes."), true);
  // The reminder names its session, so the sidebar can offer Enter now (deep links 2026-10-30).
  assert.match(body.data.find((item: { sessionId?: string }) => item.sessionId === sessionId)?.body ?? "", /^Weimar 1933 in Reminder group starts at /);
  assert.equal(body.data.some((item: { body: string }) => item.body === "Not a reminder."), false);
  // Cancelling the Session withdraws the pending reminder from view and storage.
  const cancelled = await call(postCancelSession, `http://localhost/api/study-groups/sessions/${sessionId}/cancel`, {}, token, { sessionId });
  assert.equal(cancelled.status, 200);
  const after = await call(getGroups, "http://localhost/api/study-groups?view=reminders", undefined, token);
  const afterBody = await after.json();
  assert.equal(afterBody.data.some((item: { body: string }) => item.body.includes("Weimar 1933")), false);
  const data = await store.readProductAggregate();
  assert.equal(data.notifications.some((item) => item.sessionId === sessionId), false);
});

test("Group and room routes expose independent views and preserve legacy detail", async () => {
  const service = (await import("../../modules/group-study/runtime")).studyGroupService();
  const originalDispatch = service.dispatchDueRemindersOnRequest;
  let dispatches = 0;
  service.dispatchDueRemindersOnRequest = async () => { dispatches++; };
  try {
    const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Independent views", courseId: "api-course" }, token);
    const groupId = (await created.json()).data.id as string;
    const groupUrl = `http://localhost/api/study-groups/${groupId}`;
    await call(postJoin, `${groupUrl}/join`, {}, memberToken, { groupId });
    const scheduled = await call(postSession, `${groupUrl}/sessions`, {
      title: "Tutor room", startsAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      durationSeconds: 1800, maxParticipants: 4, aiTutorEnabled: true
    }, token, { groupId });
    assert.equal(scheduled.status, 200);
    const sessionId = (await scheduled.json()).data.id as string;
    const roomUrl = `http://localhost/api/study-groups/sessions/${sessionId}`;
    const start = await call(postStart, `${roomUrl}/start?view=content`, {}, token, { sessionId });
    assert.equal(start.status, 200);
    assert.equal("tutor" in (await start.json()).data, false);

    assert.equal((await call(getGroups, "http://localhost/api/study-groups?view=mine", undefined, token)).status, 200);
    const host = await call(getGroup, `${groupUrl}?view=content`, undefined, token, { groupId });
    const hostData = (await host.json()).data;
    assert.equal(host.status, 200);
    assert.equal(host.headers.get("Cache-Control"), "private, no-store");
    assert.equal(hostData.role, "host");
    assert.equal(hostData.sessions[0].state, "live");
    assert.equal("tutor" in hostData.sessions[0], false);
    assert.equal("lessons" in hostData, false);
    assert.equal("tutorOnline" in hostData, false);
    assert.equal(dispatches, 0, "mine and content leave sweeps to the reminders view");

    const visitor = await call(getGroup, `${groupUrl}?view=content`, undefined, undefined, { groupId });
    assert.equal((await visitor.json()).data.sessions, null);
    const legacy = await call(getGroup, groupUrl, undefined, token, { groupId });
    assert.equal(legacy.headers.get("Cache-Control"), "private, no-store");
    const legacyData = (await legacy.json()).data;
    assert.equal(legacyData.tutorOnline, true);
    assert.deepEqual(legacyData.sessions[0].tutor, { available: true });
    assert.ok(Array.isArray(legacyData.lessons));
    assert.equal(dispatches, 1, "legacy detail keeps its active sweep");

    const lessons = `${groupUrl}?view=lessons`;
    const tutorStatus = `${groupUrl}?view=tutor-status`;
    for (const url of [lessons, tutorStatus]) {
      assert.equal((await call(getGroup, url, undefined, undefined, { groupId })).status, 401);
      assert.equal((await call(getGroup, url, undefined, strangerToken, { groupId })).status, 403);
    }
    for (const cookie of [token, memberToken]) {
      const response = await call(getGroup, lessons, undefined, cookie, { groupId });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).data.lessons, legacyData.lessons);
    }
    assert.equal((await call(getGroup, tutorStatus, undefined, memberToken, { groupId })).status, 403);
    const status = await call(getGroup, tutorStatus, undefined, token, { groupId });
    assert.equal(status.headers.get("Cache-Control"), "private, no-store");
    assert.deepEqual((await status.json()).data, { tutorOnline: true });

    for (const view of ["content", "tutor-status"]) {
      const url = `${roomUrl}?view=${view}`;
      assert.equal((await call(getRoom, url, undefined, undefined, { sessionId })).status, 401);
      assert.equal((await call(getRoom, url, undefined, strangerToken, { sessionId })).status, 403);
    }
    const room = await call(getRoom, `${roomUrl}?view=content`, undefined, memberToken, { sessionId });
    const roomData = (await room.json()).data;
    assert.equal(room.status, 200);
    assert.equal(roomData.aiTutorEnabled, true);
    assert.deepEqual(roomData.viewerTutorQuestions, []);
    assert.equal("tutor" in roomData, false);
    const roomTutor = await call(getRoom, `${roomUrl}?view=tutor-status`, undefined, memberToken, { sessionId });
    assert.deepEqual((await roomTutor.json()).data, { tutor: { available: true } });
    assert.deepEqual((await (await call(getRoom, roomUrl, undefined, memberToken, { sessionId })).json()).data.tutor, { available: true });
  } finally {
    service.dispatchDueRemindersOnRequest = originalDispatch;
  }
});

test("the session entry check: a signed-out visitor is only told to sign in; others are told where the link goes", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Entry group", courseId: "api-course", about: "About the entry." }, token);
  const groupId = (await created.json()).data.id as string;
  await call(postJoin, `http://localhost/api/study-groups/${groupId}/join`, {}, memberToken, { groupId });
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, {
    title: "Entry check",
    startsAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    durationSeconds: 1800,
    maxParticipants: 4
  }, token, { groupId });
  const sessionId = (await scheduled.json()).data.id as string;
  const url = `http://localhost/api/study-groups/sessions/${sessionId}/entry`;
  const anonymous = await call(getEntry, url, undefined, undefined, { sessionId });
  assert.equal(anonymous.status, 200);
  const signIn = (await anonymous.json()).data;
  assert.equal(signIn.next, "sign_in");
  assert.deepEqual([signIn.session, signIn.group, signIn.course, signIn.viewer], [null, null, null, null]);
  const member = (await (await call(getEntry, url, undefined, memberToken, { sessionId })).json()).data;
  assert.equal(member.next, "wait");
  assert.deepEqual(member.group, { id: groupId });
  assert.equal(member.session.occupancy, 0);
  assert.equal((await (await call(getEntry, url, undefined, token, { sessionId })).json()).data.next, "host_start");
  // Without the Course: what the session is, never who is in it.
  const stranger = (await (await call(getEntry, url, undefined, strangerToken, { sessionId })).json()).data;
  assert.equal(stranger.next, "course_access");
  assert.equal(stranger.session.title, "Entry check");
  assert.equal(stranger.session.occupancy, null);
  // Asking never takes a seat.
  const unknown = (await (await call(getEntry, "http://localhost/api/study-groups/sessions/nope/entry", undefined, memberToken, { sessionId: "nope" })).json()).data;
  assert.equal(unknown.next, "unavailable");
});

test("M1/L2 (review 2026-11-03): aiTutorEnabled must be a boolean on schedule and on edit; other fields are typed by the parser, not by the first property read", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Typed", courseId: "api-course", about: "Parsers in front of the service." }, token);
  const groupId = (await created.json()).data.id as string;
  const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const base = { title: "Typed session", startsAt, durationSeconds: 1800, maxParticipants: 4 };
  // JSON null reads as "not sent" (parsers.ts); anything else that is not a boolean is refused.
  for (const bad of ["true", 1, "yes", 0, {}]) {
    const response = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, { ...base, aiTutorEnabled: bad }, token, { groupId });
    assert.equal(response.status, 400, `schedule with aiTutorEnabled=${JSON.stringify(bad)}`);
    assert.equal((await response.json()).code, "validation");
  }
  const scheduled = await call(postSession, `http://localhost/api/study-groups/${groupId}/sessions`, { ...base, aiTutorEnabled: false }, token, { groupId });
  assert.equal(scheduled.status, 200, await scheduled.clone().text());
  const sessionId = (await scheduled.json()).data.id as string;
  const patched = await call(patchSession, `http://localhost/api/study-groups/sessions/${sessionId}`, { groupId, aiTutorEnabled: "true" }, token, { sessionId }, "PATCH");
  assert.equal(patched.status, 400);
  assert.equal((await patched.json()).code, "validation");
  const stored = JSON.parse(await readFile(path.join(directory, "data", "knowledge_system", "learning_guide", "study-group", "study-group.json"), "utf8")) as { sessions: Array<{ id: string; aiTutorEnabled?: boolean }> };
  assert.equal(stored.sessions.find((item) => item.id === sessionId)?.aiTutorEnabled, false, "a refused edit changes nothing");
  // Non-object bodies and wrong shapes are 400 validation, never a 500.
  for (const body of [[], "text", { title: 7, courseId: "api-course", about: "x" }]) {
    const response = await call(postGroup, "http://localhost/api/study-groups", body, token);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json()).code, "validation");
  }
  const okPatch = await call(patchSession, `http://localhost/api/study-groups/sessions/${sessionId}`, { groupId, aiTutorEnabled: true }, token, { sessionId }, "PATCH");
  assert.equal(okPatch.status, 200, await okPatch.clone().text());
});

test("M1/L2 (review B 2026-11-03): route status codes for malformed bodies: invalid JSON, non-objects, wrong types are 400 validation; null fields and numeric strings are accepted", async () => {
  const created = await call(postGroup, "http://localhost/api/study-groups", { title: "Shapes", courseId: "api-course", about: "Route body shapes." }, token);
  const groupId = (await created.json()).data.id as string;
  const startsAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const sessionsUrl = `http://localhost/api/study-groups/${groupId}/sessions`;
  const raw = (handler: Route, url: string, body: string, params: Record<string, string> = {}, method = "POST") =>
    handler(new Request(url, { method, headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${token}` }, body }), { params: Promise.resolve(params) });
  for (const body of ["{not json", "", "null", "[]", "\"text\"", "42"]) {
    const response = await raw(postSession, sessionsUrl, body, { groupId });
    assert.equal(response.status, 400, `schedule body ${JSON.stringify(body)}`);
    assert.equal((await response.json()).code, "validation");
    const group = await raw(postGroup, "http://localhost/api/study-groups", body);
    assert.equal(group.status, 400, `create body ${JSON.stringify(body)}`);
  }
  const wrong: Array<Record<string, unknown>> = [
    { title: ["x"], startsAt, durationSeconds: 1800, maxParticipants: 4 },
    { title: "T", startsAt: { iso: startsAt }, durationSeconds: 1800, maxParticipants: 4 },
    { title: "T", startsAt, durationSeconds: true, maxParticipants: 4 },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: [4] },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: "four" },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: 4, focus: 7 },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: 4, relatedLessonId: {} },
    { title: "T", startsAt, durationSeconds: "1e400", maxParticipants: 4 },
    { title: "T", startsAt, durationSeconds: 2000, maxParticipants: 4 },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: 7 },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: 4.5 },
    { title: "x".repeat(51), startsAt, durationSeconds: 1800, maxParticipants: 4 },
    { title: "T", startsAt, durationSeconds: 1800, maxParticipants: 4, focus: "f".repeat(301) }
  ];
  for (const body of wrong) {
    const response = await call(postSession, sessionsUrl, body, token, { groupId });
    assert.equal(response.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal((await response.json()).code, "validation");
  }
  const past = await call(postSession, sessionsUrl, { title: "T", startsAt: "2020-01-01T00:00:00.000Z", durationSeconds: 1800, maxParticipants: 4 }, token, { groupId });
  assert.equal(past.status, 400);
  assert.equal((await past.json()).code, "start_in_past");
  // Null means not sent; numeric strings are what the forms send; prototype-named keys are plain data.
  const lenient = await call(postSession, sessionsUrl, { title: "Lenient", startsAt, durationSeconds: "1800", maxParticipants: "4", focus: null, relatedLessonId: null, aiTutorEnabled: null, __proto__: { title: "proto" }, constructor: "c" }, token, { groupId });
  assert.equal(lenient.status, 200, await lenient.clone().text());
  const session = (await lenient.json()).data as { id: string; durationSeconds: number; maxParticipants: number; aiTutorEnabled: boolean; focus: string | null };
  assert.equal(session.durationSeconds, 1800);
  assert.equal(session.maxParticipants, 4);
  assert.equal(session.aiTutorEnabled, true, "null aiTutorEnabled defaults on, like an absent field");
  assert.equal(session.focus, null);
  // Edit: a wrong type is 400, a null is "not sent", a changed course on the group edit is 409.
  const patchUrl = `http://localhost/api/study-groups/sessions/${session.id}`;
  for (const body of [{ groupId, startsAt: 1 }, { groupId, title: [] }, { groupId, durationSeconds: "soon" }, { groupId: 5 }]) {
    const response = await call(patchSession, patchUrl, body, token, { sessionId: session.id }, "PATCH");
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal((await response.json()).code, "validation");
  }
  const missingGroup = await call(patchSession, patchUrl, { aiTutorEnabled: false }, token, { sessionId: session.id }, "PATCH");
  assert.equal(missingGroup.status, 404, "an edit without its groupId finds no session");
  const unchanged = await call(patchSession, patchUrl, { groupId, title: null, startsAt: null, durationSeconds: null, maxParticipants: null, aiTutorEnabled: false }, token, { sessionId: session.id }, "PATCH");
  assert.equal(unchanged.status, 200, await unchanged.clone().text());
  assert.equal((await unchanged.json()).data.aiTutorEnabled, false);
  const patchGroup = (await import("../../app/api/study-groups/[groupId]/route")).PATCH as unknown as Route;
  const groupUrl = `http://localhost/api/study-groups/${groupId}`;
  assert.equal((await call(patchGroup, groupUrl, { title: "Shapes", about: "Still shapes.", courseId: null }, token, { groupId }, "PATCH")).status, 200);
  const conflict = await call(patchGroup, groupUrl, { title: "Shapes", about: "Still shapes.", courseId: "another-course" }, token, { groupId }, "PATCH");
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, "conflict");
  const typed = await call(patchGroup, groupUrl, { title: "Shapes", about: { text: "object" } }, token, { groupId }, "PATCH");
  assert.equal(typed.status, 400);
});

test("the four list routes preserve course access, public discovery and the signed-out boundary", async () => {
  const url = "http://localhost/api/study-groups";
  const response = await call(postGroup, url, { title: "Public group", courseId: "api-course" }, token);
  assert.equal(response.status, 200);
  const { data: group } = await response.json();
  async function list(view: string, cookie?: string) {
    const result = await call(getGroups, `${url}?view=${view}`, undefined, cookie);
    return { status: result.status, body: await result.json() };
  }

  const [discover, mine, courses, reminders] = await Promise.all([
    list("discover", strangerToken), list("mine", token), list("courses", memberToken), list("reminders", strangerToken),
  ]);
  for (const response of [discover, mine, courses, reminders]) assert.equal(response.status, 200);
  assert.deepEqual(discover.body.data.map((item: { id: string }) => item.id), [group.id]);
  assert.deepEqual(mine.body.data.map((item: { id: string }) => item.id), [group.id]);
  assert.deepEqual(courses.body.data.map((item: { id: string }) => item.id), ["api-course"]);
  assert.deepEqual(reminders.body.data, []);
  assert.deepEqual((await list("discover")).body.data, discover.body.data);
  assert.deepEqual((await list("courses", strangerToken)).body.data, []);
  for (const view of ["mine", "courses", "reminders"]) assert.equal((await list(view)).status, 401);
});

test("Study Group labels follow the page language without changing authored names or disclosing lessons", async () => {
  const { editProductData } = await import("../../repositories/productRepository");
  const courseId = "group-localised";
  await editProductData(data => {
    const now = new Date().toISOString();
    data.courses.push({
      id: courseId, slug: courseId, title: "German History", description: "Course",
      status: "published", createdAt: now, updatedAt: now, learningLanguages: ["en-GB"],
      titlesByLanguage: { "zh-CN": "德国史" },
      detailByLanguage: { "zh-CN": { shortDescription: "近代史简介", overview: "NOT-PICKER-COPY" } },
      sections: [{ id: "section", title: "Section", lessons: [
        { id: "one", title: "Culture", titlesByLanguage: { "zh-CN": "文化" }, body: "MEMBERS-ONLY-BODY", durationMinutes: 3, isPublic: false },
        { id: "two", title: "Art", titlesByLanguage: { "zh-CN": " " }, body: "", durationMinutes: 2, isPublic: false },
      ] }],
    });
    data.entitlements.push({ id: "group-access", userId: "api-host", courseId, state: "active", source: "purchase",
      validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: courseId, device: "pc" });
  });
  const request = async (handler: Route, suffix: string, locale: string, cookie: string, params: Record<string, string> = {}, body?: object) => {
    const response = await handler(new Request("http://localhost/api/study-groups" + suffix, {
      headers: { "x-portal-locale": locale, cookie: `${SESSION_COOKIE}=${cookie}`, origin: "http://localhost", "content-type": "application/json" },
      method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    }), { params: Promise.resolve(params) });
    const result = await response.json();
    assert.doesNotMatch(JSON.stringify(result), /MEMBERS-ONLY-BODY|NOT-PICKER-COPY|titlesByLanguage|detailByLanguage/);
    return result;
  };
  const created = await request(postGroup, "", "zh-CN", token, {}, { title: "Reading Club", courseId });
  assert.equal(created.data.courseTitle, "德国史");
  const groupId = created.data.id;
  const [zh, en] = await Promise.all(["zh-CN", "en-GB"].map(locale => request(getGroups, "?view=mine", locale, token)));
  assert.equal(zh.data[0].courseTitle, "德国史");
  assert.equal(en.data[0].courseTitle, "German History");
  assert.equal(zh.data[0].title, "Reading Club");
  const courses = await request(getGroups, "?view=courses", "zh-CN", token);
  assert.deepEqual(courses.data.find((course: { id: string }) => course.id === courseId),
    { id: courseId, slug: courseId, title: "德国史", shortDescription: "近代史简介" });
  for (const query of ["德国史", "German History", "Reading Club"]) {
    const result = await request(getGroups, "?view=discover&q=" + encodeURIComponent(query), "zh-CN", strangerToken);
    assert.equal(result.data[0].courseTitle, "德国史");
  }
  const content = await request(getGroup, "/" + groupId + "?view=content", "zh-CN", strangerToken, { groupId });
  assert.equal(content.data.courseTitle, "德国史");
  assert.equal(content.data.lessons, undefined);
  const lessons = "/" + groupId + "?view=lessons";
  assert.equal((await request(getGroup, lessons, "zh-CN", strangerToken, { groupId })).code, "forbidden");
  const expected = [{ id: "one", title: "文化" }, { id: "two", title: "Art" }];
  assert.deepEqual((await request(getGroup, lessons, "zh-CN", token, { groupId })).data.lessons, expected);
  assert.deepEqual((await request(getGroup, "/" + groupId, "zh-CN", token, { groupId })).data.lessons, expected);
  const scheduled = await request(postSession, "/" + groupId + "/sessions", "zh-CN", token, { groupId }, {
    title: "First Session", startsAt: new Date(Date.now() + 300_000).toISOString(), durationSeconds: 1800, maxParticipants: 2,
  });
  const sessionId = scheduled.data.id;
  const entry = await request(getEntry, "/sessions/" + sessionId + "/entry", "zh-CN", token, { sessionId });
  assert.equal(entry.data.course.title, "德国史");
  assert.equal(entry.data.session.title, "First Session");
});

test("Study Group requests track the current page locale, including a language switch", async t => {
  const { studyGroupRequest } = await import("../../components/portal/studyGroupClient");
  const { studyGroupLocale } = await import("../../modules/group-study/http");
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const location = { pathname: "/zh-CN/portal/study-groups" };
  Object.defineProperty(globalThis, "window", { value: { location }, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const request = new Request(new URL(url, "http://localhost"), init);
    return Response.json({ ok: true, code: "ok", message: "", data: studyGroupLocale(request) ?? null });
  });
  const read = () => studyGroupRequest<string | null>("/api/study-groups?view=mine");
  assert.equal((await read()).data, "zh-CN");
  location.pathname = "/en-GB/portal/study-groups/sessions/example";
  assert.equal((await read()).data, "en-GB");
  location.pathname = "/other/portal/study-groups";
  assert.equal((await read()).data, null);
});
