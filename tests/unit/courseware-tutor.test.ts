import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { coursewareState, type CoursewareReference, type CoursewareState, type TutorCoursewareEvent } from "../../contracts/courseware";
import { parseCoursewareReply } from "../../modules/ai-tutor/courseware-reply";
import { COURSE_ID, PRIVATE_LP, purchaseCourse, verifiedUser } from "./helpers/my-learning";

const reference: CoursewareReference = {
  id: "st-reference", releaseId: "published-release", versionId: "st-v1", label: "v1",
  coursewareId: "st-slider", recommend: true, scope: "lesson", guide: "Compare the direction of the trajectories.",
  inputs: { initialSharks: 30 },
  manifest: {
    protocol: 1, entry: "index.html", title: "Sharks and tuna", teachingNotes: "dT/dt = T(0.5 − 0.01S).",
    inputs: { initialSharks: { label: "Initial sharks", type: "number", min: 5, max: 90, integer: true, meaning: "Shark population at time zero" } },
    outputs: { tunaRate: { label: "Tuna rate", type: "number", meaning: "Instantaneous rate" } },
    actions: { changeInput: "Student changed an initial condition" },
  },
};

const observed: CoursewareState = {
  inputs: { initialSharks: 60 }, outputs: { tunaRate: -2 },
  actions: [{ type: "changeInput", field: "initialSharks", before: 30, after: 60, source: "student" }],
};

test("the courseware protocol validates finite values, published fields and operation ranges", () => {
  assert.deepEqual(coursewareState(reference, observed), observed);
  assert.equal(coursewareState(reference, { ...observed, outputs: { tunaRate: Infinity } }), null);
  assert.equal(coursewareState(reference, { ...observed, inputs: { initialSharks: 999 } }), null);
  assert.equal(coursewareState(reference, { ...observed, actions: [{ ...observed.actions[0], field: "otherExperiment" }] }), null);
});

test("Tutor control records are extracted across chunk boundaries and limited to published candidates", async () => {
  async function* frames() {
    yield 'Try this. <course';
    yield 'ware>{"referenceId":"another-course"}</courseware><courseware>{"referenceId":"st-reference","inputs":{"initialSharks":60}}</course';
    yield 'ware> Continue when ready.';
  }
  const events = [];
  for await (const event of parseCoursewareReply(frames(), [reference])) events.push(event);
  assert.deepEqual(events, [
    { delta: "Try this. " }, { reference, inputs: { initialSharks: 60 } }, { delta: " Continue when ready." },
  ]);
});

test("a value suggestion must match the active instance and its declared input range", async () => {
  async function* frames() {
    yield '<courseware>{"targetInstanceId":"another-card","inputs":{"initialSharks":60}}</courseware>';
    yield '<courseware>{"targetInstanceId":"current-card","inputs":{"initialSharks":200}}</courseware>';
    yield '<courseware>{"targetInstanceId":"current-card","inputs":{"initialSharks":45}}</courseware>';
  }
  const events = [];
  for await (const event of parseCoursewareReply(frames(), [reference], { instanceId: "current-card", reference })) events.push(event);
  assert.deepEqual(events, [{ suggestion: { instanceId: "current-card", inputs: { initialSharks: 45 } } }]);
});

test("authenticated Tutor issues a card, saves its state, freezes the question and protects historical files", async (t) => {
  const cwd = process.cwd();
  const dataDir = await mkdtemp(path.join(tmpdir(), "lg-courseware-tutor-"));
  process.chdir(dataDir);
  const env = { STORAGE_BACKEND: "local", PAYMENT_MODE: "demo", KS_TUTOR_BASE_URL: "http://agent.test", TUTOR_FEEDBACK_BACKOFFICE_URL: "http://admin.test", KS_TUTOR_API_KEY: "test-only" };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const fetchBefore = globalThis.fetch;
  t.after(() => {
    process.chdir(cwd);
    globalThis.fetch = fetchBefore;
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const store = await import("../../services/productStore");
  const chat = await import("../../app/api/ai-tutor/route");
  const courseware = await import("../../app/api/courseware/route");
  const files = await import("../../app/api/courseware/files/[token]/[...path]/route");
  const user = await verifiedUser(store, "courseware-owner@example.test");
  await purchaseCourse(store, user.id);
  const owner = await store.createSession(user.id);
  const visitor = await verifiedUser(store, "courseware-visitor@example.test");
  const other = await store.createSession(visitor.id);

  const turns: { message?: string; coursewareContext?: string; history?: { lectureTrace?: string }[] }[] = [];
  let revoked: "COURSEWARE_DELETED" | "COURSEWARE_WITHDRAWN" | undefined;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.host === "admin.test" && url.pathname.endsWith("/availability")) {
      return revoked ? Response.json({ error: { code: revoked } }, { status: 410 }) : Response.json({ data: { available: true } });
    }
    if (revoked && url.host === "admin.test" && url.pathname.includes("/files/")) return new Response(null, { status: 410 });
    if (url.host === "admin.test" && url.pathname.includes("/files/")) return new Response("<!doctype html><p>Experiment</p>", { headers: { "Content-Type": "text/html" } });
    if (url.host === "admin.test" && url.pathname.startsWith("/api/portal/v1/courseware/")) return Response.json({ success: true, data: [reference] });
    if (url.pathname === "/api/user/ai-tutors") return Response.json({ data: [{
      externalId: COURSE_ID, courseRef: { source: "legacy", key: COURSE_ID }, available: true, online: true,
    }] });
    if (url.pathname.endsWith("/welcome")) return Response.json({ data: {} });
    assert.equal(url.pathname, "/api/user/ai/chat-stream");
    const body = JSON.parse(String(init?.body)) as (typeof turns)[number];
    turns.push(body);
    const result = turns.length === 1
      ? [{ delta: "Try this experiment. <course" }, { delta: 'ware>{"referenceId":"st-reference"}</courseware>' }]
      : [{ delta: "The shark population increased from 30 to 60 and the tuna rate is −2." }];
    return new Response([...result, { done: true, runtime: { requestId: "mock-run", model: "fixture", lectureTrace: "signed-source" } }].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
  };

  const origin = "http://portal.test";
  const ownerCookie = `learning_guide_session=${owner.token}`;
  const query = new URLSearchParams({ courseId: COURSE_ID, lessonId: PRIVATE_LP });
  function call(endpoint: string, method: string, json?: unknown, cookie = ownerCookie) {
    return new Request(`${origin}${endpoint}`, {
      method, headers: { Cookie: cookie, Origin: origin, Accept: "application/x-ndjson", "Content-Type": "application/json" },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });
  }
  const first = await chat.POST(call("/api/ai-tutor", "POST", { courseId: COURSE_ID, lessonId: PRIVATE_LP, message: "Show the experiment." }));
  assert.equal(first.status, 200);
  const events = (await first.text()).trim().split("\n").map((line) => JSON.parse(line) as TutorCoursewareEvent);
  const card = events.flatMap((event) => "courseware" in event ? [event.courseware] : [])[0];
  const conversationId = first.headers.get("X-Conversation-Id")!;
  assert.ok(card?.instanceId);
  assert.equal(card.reference.versionId, "st-v1");
  assert.ok(turns[0].coursewareContext?.includes("st-reference"));
  const stateInput = { courseId: COURSE_ID, lessonId: PRIVATE_LP, conversationId, instanceId: card.instanceId, state: observed };
  assert.equal((await courseware.PUT(call("/api/courseware", "PUT", stateInput))).status, 200);
  assert.equal((await courseware.PUT(call("/api/courseware", "PUT", stateInput, `learning_guide_session=${other.token}`))).status, 403);

  const next = await chat.POST(call("/api/ai-tutor", "POST", {
    courseId: COURSE_ID, lessonId: PRIVATE_LP, conversationId, message: "What changed?",
    courseware: { referenceId: reference.id, instanceId: card.instanceId, state: observed },
  }));
  assert.match(await next.text(), /increased from 30 to 60/);
  assert.deepEqual(JSON.parse(turns[1].coursewareContext!).experiment.observed, observed);
  assert.equal(turns[1].history?.at(-1)?.lectureTrace, "signed-source");
  const history = (await (await chat.GET(call(`/api/ai-tutor?${query}`, "GET"))).json()).conversation;
  assert.deepEqual(history.coursewareStates[card.instanceId], observed);
  assert.equal(history.messages[1].courseware.instanceId, card.instanceId);
  assert.equal((await courseware.PUT(call("/api/courseware", "PUT", { ...stateInput, state: { ...observed, inputs: { initialSharks: 70 } } }))).status, 200);
  const retried = await chat.POST(call("/api/ai-tutor", "POST", {
    courseId: COURSE_ID, lessonId: PRIVATE_LP, conversationId, action: "retry", lastUserAt: history.messages[2].createdAt,
  }));
  await retried.text();
  assert.deepEqual(JSON.parse(turns[2].coursewareContext!).experiment.observed, observed);

  query.set("conversationId", conversationId);
  query.set("instanceId", card.instanceId);
  const frame = (await (await courseware.GET(call(`/api/courseware?${query}`, "GET"))).json()).url;
  const token = frame.split("/")[4];
  const args = (value: string) => ({ params: Promise.resolve({ token: value, path: ["index.html"] }) });
  const file = await files.GET(call(frame, "GET"), args(token));
  assert.equal(file.status, 200);
  assert.match(file.headers.get("Content-Security-Policy") ?? "", /sandbox allow-scripts/);
  assert.equal((await files.GET(call(frame, "GET"), args(token + "bad"))).status, 404);
  revoked = "COURSEWARE_WITHDRAWN";
  const withdrawn = await courseware.GET(call(`/api/courseware?${query}`, "GET"));
  assert.equal(withdrawn.status, 410);
  assert.equal((await withdrawn.json()).code, revoked);
  revoked = "COURSEWARE_DELETED";
  const deleted = await courseware.GET(call(`/api/courseware?${query}`, "GET"));
  assert.equal(deleted.status, 410);
  assert.equal((await deleted.json()).code, revoked);
  assert.equal((await files.GET(call(frame, "GET"), args(token))).status, 410);
});
