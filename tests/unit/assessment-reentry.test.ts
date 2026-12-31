import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test, type TestContext } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type Page, type Route } from "playwright";
import type { AssessmentKind } from "../../contracts/lesson-assessment";
import { getMessages } from "../../lib/i18n/messages";
import { isolate, jsonRequest, SESSION_COOKIE, setCookie } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";

const courseId = "modeling-life", lessonId = "modeling-life-lesson-1", locale = "en-GB";
const copy = getMessages(locale), records = copy.assessmentRecords, report = copy.applicationAssessment.report;
const answer = "Two thirds hawks, one third doves.";
const dimensions = ["Conceptual Understanding", "Knowledge Recall", "Mathematical Modelling", "Mathematical Operations"]
  .map((name, index) => ({ key: "c" + (index + 1), name }));
const rows = dimensions.map((dimension, index) => ({
  ...dimension, process: "unknown", result: index === 1 ? "unknown" : "correct", evidence: answer,
  reason: index === 1 ? "No supporting work was shown." : "The result is correct. The method was not shown.",
}));
const feedback = {
  schemaVersion: "application_feedback.v4", diagnosis: "Explain the expected payoffs.", dimensions: rows,
  overallBand: "developing", needsReview: false, reviewReason: null, whatYouDidWell: [], areasToImprove: [],
};
const opening = "Why this ratio?";
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const reopen = (page: Page) => button(page, "Reopen");
const show = (page: Page, text: string) => page.getByText(text, { exact: true }).first().waitFor();
async function back(page: Page) {
  await button(page, copy.applicationTest.back).click();
  await reopen(page).waitFor();
}
async function submit(page: Page, twice = false) {
  await button(page, copy.applicationTest.submit).click();
  const confirm = button(page, copy.assessmentFlow.confirm);
  if (twice) await confirm.dblclick();
  else await confirm.click();
}
function gate() {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  return { wait: () => held, release };
}
async function deliver(route: Route, response: Response) {
  return route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() });
}
let browser: Browser, script: string, css: string;

before(async () => {
  const bundle = await build({
    stdin: {
      contents: `import React from "react"; import { createRoot } from "react-dom/client";
        import { PersistedAssessmentDialog } from "./components/portal/PersistedAssessmentDialog";
        const root = createRoot(document.getElementById("root"));
        const exit = () => root.render(<button onClick={openTest}>Reopen</button>);
        function openTest() {
          root.render(<PersistedAssessmentDialog courseId="${courseId}" lessonId="${lessonId}" locale={location.search === "?zh" ? "zh-CN" : "${locale}"}
            lessonNumber="01" kind={location.pathname.slice(1)} onExit={exit}/>);
        }
        openTest();`,
      loader: "tsx", resolveDir: process.cwd(),
    },
    bundle: true, write: false, outfile: "test.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
    plugins: [{ name: "image", setup(b) {
      b.onResolve({ filter: /^mathlive$/ }, () => ({ path: "http://assessment.test/mathlive.mjs", external: true }));
      b.onResolve({ filter: /^next\/image$/ }, () => ({ path: "image", namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({ contents: "export default function Image(){return null}", loader: "tsx" }));
    } }],
  });
  script = bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text;
  css = await readFile("app/styles.css", "utf8") + bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text;
  browser = await chromium.launch({ args: ["--disable-gpu", "--renderer-process-limit=1"] });
});
after(async () => { await browser?.close(); });

async function session(t: TestContext, kind: AssessmentKind = "application", language: "en-GB" | "zh-CN" = locale) {
  const context = await browser.newContext({ viewport: { width: 1500, height: 970 } });
  const { restore } = await isolate("lg-reentry-");
  const errors: string[] = [];
  t.after(async () => {
    try { await context.close(); } finally { await restore(); }
    assert.deepEqual(errors, []);
  });
  context.setDefaultTimeout(8_000);
  context.on("page", page => page.on("pageerror", error => errors.push(error.message)));
  const provider = { complete: false, retained: 4, outage: false, calls: [] as number[] };
  Object.assign(process.env, { KS_TUTOR_BASE_URL: "https://ks.example.test", KS_TUTOR_API_KEY: "fixture" });
  t.mock.method(globalThis, "fetch", async (raw: unknown, init: RequestInit) => {
    const url = new URL(String(raw));
    assert.equal(url.hostname, "ks.example.test");
    if (init.method === "GET") return Response.json({ data: { releaseId: "pinned" } });
    assert.ok(url.pathname.endsWith("/step"));
    const body = JSON.parse(String(init.body));
    provider.calls.push(body.attempt);
    const retained = rows.slice(0, provider.retained);
    if (body.attempt > 1) assert.deepEqual(body.accepted, retained);
    if (body.attempt && provider.outage) {
      return Response.json({ data: {
        evaluationId: body.evaluationId, releaseId: body.releaseId, attemptId: body.attemptId, errors: ["provider_503"],
      } });
    }
    const final = provider.complete && body.attempt > 0;
    return Response.json({ data: {
      evaluationId: body.evaluationId, releaseId: body.releaseId, attemptId: body.attemptId,
      referenceAnswer: { status: "available", contentMarkdown: "Published reference", sourceTitle: "Application Assessment" },
      bindingId: "a".repeat(64), dimensions, accepted: !body.attempt ? [] : final ? rows : retained,
      errors: body.attempt && !final ? (provider.retained < rows.length
        ? rows.slice(provider.retained).map(row => row.key + ".missing") : ["teaching_incomplete"]) : [],
      ...(final && { feedback, teaching: { version: "teaching.v1", scope: "private-scope" } }),
    } });
  });
  const store = await import("../../services/productStore");
  const { submitApplicationAssessment } = await import("../../services/applicationAssessmentService");
  const { readAssessment, writeAssessment } = await import("../../services/lessonAssessmentService");
  const { runAssessmentJob } = await import("../../services/applicationAssessmentWorker");
  const { dueAssessments } = await import("../../repositories/lessonAssessmentRepository");
  const routes = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
  const evaluate = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
  const user = await verifiedUser(store, "reentry@example.test");
  const { quote } = await store.createQuote(user.id, "science-pc-6");
  await store.completeDemoCheckout(user.id, quote.id);
  const sessionToken = (await store.createSession(user.id)).token;
  const signIn = () => setCookie(SESSION_COOKIE, sessionToken);
  const switchAccount = async () => {
    const other = await verifiedUser(store, "other-reentry@example.test");
    setCookie(SESSION_COOKIE, (await store.createSession(other.id)).token);
  };
  signIn();
  const read = () => readAssessment(user.id, courseId, lessonId, kind, language);
  const saveDraft = () => writeAssessment(user.id, courseId, lessonId, kind, {
    clientEventId: randomUUID(), expectedVersion: 0, attempt: { kind: "application", phase: "answer", answer },
  }, locale);
  const due = async () => (await dueAssessments("9999-01-01T00:00:00.000Z"))[0];
  const step = async () => {
    const job = await due();
    assert.ok(job, "the original job must remain scheduled");
    job.assessmentJob.dueAt = new Date(0).toISOString();
    await runAssessmentJob(job);
  };
  const seed = async (prepareOnly = false) => {
    const saved = await submitApplicationAssessment(user.id, courseId, lessonId, {
      background: true, clientEventId: randomUUID(), expectedVersion: 0,
      attempt: { kind: "application", phase: "answer", answer }, locale: language,
    });
    await step();
    if (!prepareOnly) await step();
    const record = await read();
    assert.ok(record?.evaluation);
    assert.equal(record.evaluation.progress?.rows.length, prepareOnly ? 0 : 4);
    assert.equal(record.evaluation.id, saved.evaluation?.id);
    return { ...record, evaluation: record.evaluation };
  };
  const writes: { status: number; version: number; event: string }[] = [];
  const failures = { nextRead: 0, nextPoll: 0, nextPost: 0, dropPostReply: false, retryAfter: 0 };
  const posts: { action?: string; evaluationId?: string; clientEventId: string; expectedVersion: number }[] = [];
  const control = { beforePost: async () => {}, beforePut: async () => {}, polls: 0, tutorStarts: 0, waiting: false };
  await context.route("**/*", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (url.hostname !== "assessment.test") return route.abort();
    if (path === "/" + kind) return route.fulfill({ contentType: "text/html",
      body: '<!doctype html><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/bundle.js"></script>' });
    if (path === "/app.css") return route.fulfill({ contentType: "text/css", body: css });
    if (path === "/bundle.js") return route.fulfill({ contentType: "application/javascript", body: script });
    if (!path.startsWith("/api/")) return route.abort();
    const type = path.split("/").at(-1);
    if (type === "feedback") return route.fulfill({ json: { enabled: false } });
    if (type === "tutor") {
      control.tutorStarts++;
      return route.fulfill({ json: { ok: true, data: {
        version: 1, finished: false, turns: [{ message: "", text: opening }],
      } } });
    }
    const headers = Object.fromEntries(Object.entries(request.headers()).filter(([key]) =>
      key.startsWith("x-assessment-") || key === "x-learning-content-language" || key === "x-application-question-id"));
    if (type === "evaluate") {
      const body = request.postDataJSON();
      posts.push(body);
      await control.beforePost();
      if (failures.nextPost) {
        const status = failures.nextPost;
        failures.nextPost = 0;
        return route.fulfill({ status, json: { ok: false } });
      }
      const response = await evaluate.POST(jsonRequest("POST", url.href, body, headers), { params: Promise.resolve({ courseId, lessonId }) });
      if (failures.dropPostReply) {
        failures.dropPostReply = false;
        assert.equal(response.status, 202);
        return route.abort("connectionreset");
      }
      return deliver(route, response);
    }
    if (type !== "application" && type !== "knowledge") throw new Error("Unexpected route " + path);
    const method = request.method();
    assert.ok(method === "GET" || method === "PUT");
    const poll = url.searchParams.get("view") === "status";
    if (poll) control.polls++;
    const failure = poll ? "nextPoll" : "nextRead";
    if (method === "GET" && failures[failure] && type === kind) {
      const status = failures[failure];
      failures[failure] = 0;
      return route.fulfill({ status, json: { ok: false },
        headers: failures.retryAfter ? { "Retry-After": String(failures.retryAfter) } : undefined });
    }
    if (method === "PUT") await control.beforePut();
    const body = method === "PUT" ? request.postDataJSON() : undefined;
    const req = jsonRequest(method, url.href, body, headers);
    const response = await routes[method](req, { params: Promise.resolve({ courseId, lessonId, kind: type }) });
    if (control.waiting && method === "GET" && type === "application" && !poll && response.ok) {
      // Exercise a readiness update that does not change the persisted assessment version.
      const payload = await response.json();
      assert.ok(payload.data?.evaluation?.recovery);
      payload.data.evaluation.recovery.waitingForService = true;
      return route.fulfill({ headers: Object.fromEntries(response.headers), json: payload });
    }
    if (method === "PUT") writes.push({ status: response.status, version: body.expectedVersion, event: body.clientEventId });
    return deliver(route, response);
  });
  async function open(view: "draft" | "report" = kind === "knowledge" ? "draft" : "report") {
    const page = await context.newPage();
    await page.goto("http://assessment.test/" + kind + (language === "zh-CN" ? "?zh" : ""));
    if (view === "draft") await page.getByRole("textbox").waitFor();
    else await page.locator("tbody tr").nth(3).waitFor();
    return page;
  }
  return { open, read, due, step, seed, saveDraft, writes, failures, posts, control, provider, signIn, switchAccount };
}

const serviceNotices = {
  empty: "Your answer is saved. The assessment service is temporarily unavailable. Please try again later.",
  partial: "Your answer and verified results are saved. The remaining feedback is temporarily unavailable.",
  full: "Your assessment results are saved. The remaining learning feedback is temporarily unavailable.",
  ready: "You can retry the assessment without submitting your answer again.",
};

async function interruptedAssessment(t: TestContext, count: number, language: "en-GB" | "zh-CN" = locale) {
  const s = await session(t, "application", language);
  s.provider.retained = count;
  const original = await s.seed(true);
  if (count) await s.step();
  const saved = await s.read();
  assert.equal(saved?.evaluation?.progress?.rows.length, count);
  const page = await s.open();
  if (count) {
    const stage = count === 4 ? report.teaching : report.repairing;
    await show(page, stage);
    await back(page);
    await reopen(page).click();
    await show(page, stage);
    await page.reload();
    await show(page, stage);
    assert.equal(await page.getByText(report.waiting, { exact: true }).count(), 4 - count);
    assert.deepEqual(await s.read(), saved);
  }
  await page.close();
  s.provider.outage = true;
  for (let i = count ? 1 : 0; i < 4; i++) await s.step();
  const failed = await s.read();
  assert.ok(failed?.evaluation?.recovery?.retryAt);
  assert.equal(failed.evaluation.status, "failed");
  assert.equal(failed.evaluation.failureReason, "serviceUnavailable");
  assert.equal(failed.evaluation.id, original.evaluation.id);
  assert.equal(failed.evaluation.teachingPending === true, count === 4);
  assert.deepEqual(failed.evaluation.progress?.rows, saved?.evaluation?.progress?.rows);
  assert.equal(await s.due(), undefined);
  const retryAt = Date.parse(failed.evaluation.recovery.retryAt);
  const now = Date.now;
  const advanceServer = () => t.mock.method(Date, "now", () => Math.max(now(), retryAt + 1));
  return { ...s, failed, retryAt, advanceServer, id: original.evaluation.id };
}

for (const count of [0, 1, 2, 3, 4]) {
  test("service recovery retains " + count + " verified rows after closing the tab and a lost resume response", async t => {
    const s = await interruptedAssessment(t, count);
    const page = await s.open();
    const notice = count === 4 ? serviceNotices.full : count ? serviceNotices.partial : serviceNotices.empty;
    const retry = button(page, copy.assessmentFlow.retryEvaluation);
    await show(page, notice);
    await show(page, s.id);
    assert.equal(await retry.isDisabled(), true);
    assert.equal(await page.getByText(report.incomplete, { exact: true }).count(), 4 - count);
    assert.deepEqual(s.provider.calls, [0, 1, 2, 3, 4]);
    s.advanceServer();
    await page.clock.setFixedTime(new Date(s.retryAt + 1));
    await page.reload();
    await show(page, notice + " " + serviceNotices.ready);
    assert.equal(s.posts.length, 0);
    s.failures.dropPostReply = true;
    await retry.dblclick();
    await show(page, count === 4 ? report.teaching : count ? report.repairing : report.queued);
    assert.equal(s.posts.length, 1);
    assert.equal(s.posts[0].action, "resume");
    assert.equal(s.posts[0].evaluationId, s.id);
    assert.equal(s.posts[0].expectedVersion, s.failed.version);
    await page.close();
    s.provider.outage = false;
    s.provider.complete = true;
    await s.step();
    const restored = await s.open();
    await show(restored, report.diagnosis);
    await show(restored, opening);
    await restored.reload();
    await show(restored, report.diagnosis);
    const done = await s.read();
    assert.equal(done?.evaluation?.id, s.id);
    assert.equal(done?.evaluation?.status, "done");
    assert.equal(done?.submissions?.length, 1);
    assert.equal(done?.submissions?.[0].answer, answer);
    assert.deepEqual(s.provider.calls, [0, 1, 2, 3, 4, 4]);
    assert.equal(s.writes.length, 0);
    assert.equal(s.posts.length, 1);
  });
}

test("service recovery respects a server 429 even with a fast browser clock", async t => {
  const s = await interruptedAssessment(t, 3);
  const page = await s.open();
  const fastClock = new Date(s.retryAt + 60_000);
  await page.clock.install({ time: fastClock });
  await page.clock.pauseAt(new Date(fastClock.getTime() + 1_000));
  await page.reload();
  const retry = button(page, copy.assessmentFlow.retryEvaluation);
  const denied = page.waitForResponse(r => r.url().endsWith("/evaluate"));
  await retry.click();
  const response = await denied;
  assert.equal(response.status(), 429);
  const wait = Number(response.headers()["retry-after"]) * 1000;
  assert.ok(wait > 0);
  await show(page, serviceNotices.partial);
  assert.equal(await retry.isDisabled(), true);
  assert.equal(await page.getByText(report.statusError).count(), 0);
  await page.clock.fastForward(wait - 1);
  assert.equal(await retry.isDisabled(), true);
  assert.deepEqual(await s.read(), s.failed);
  s.advanceServer();
  await page.clock.fastForward(1);
  await show(page, serviceNotices.partial + " " + serviceNotices.ready);
  assert.equal(s.posts.length, 1);
  const accepted = page.waitForResponse(r => r.url().endsWith("/evaluate"));
  await retry.click();
  assert.equal((await accepted).status(), 202);
  assert.equal(s.posts[1].clientEventId, s.posts[0].clientEventId);
  assert.equal((await s.due()).evaluation?.id, s.id);
});

test("service recovery updates a waiting Chinese report at the same version without a POST", async t => {
  const s = await interruptedAssessment(t, 0, "zh-CN");
  s.advanceServer();
  s.control.waiting = true;
  const page = await s.open();
  await page.clock.setFixedTime(new Date(s.retryAt + 1));
  await page.reload();
  const retry = button(page, "重试评价");
  const notice = "你的答案已保存。评估服务暂时不可用，请稍后重试。";
  await show(page, notice);
  assert.equal(await retry.isDisabled(), true);
  s.control.waiting = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await show(page, notice + "你可以重试评价，无需重新提交答案。");
  assert.equal(await retry.isEnabled(), true);
  assert.deepEqual(await s.read(), s.failed);
  assert.equal(s.posts.length + s.writes.length, 0);
});

test("service recovery reconciles a losing tab's 409 against the winning resume", async t => {
  const s = await interruptedAssessment(t, 4);
  s.advanceServer();
  const first = await s.open(), second = await s.open();
  for (const page of [first, second]) {
    await page.clock.setFixedTime(new Date(s.retryAt + 1));
    await page.reload();
    await show(page, serviceNotices.full + " " + serviceNotices.ready);
  }
  const accepted = first.waitForResponse(r => r.url().endsWith("/evaluate"));
  await button(first, copy.assessmentFlow.retryEvaluation).click();
  assert.equal((await accepted).status(), 202);
  const rejected = second.waitForResponse(r => r.url().endsWith("/evaluate"));
  await button(second, copy.assessmentFlow.retryEvaluation).click();
  assert.equal((await rejected).status(), 409);
  await show(second, report.teaching);
  assert.equal((await s.due()).evaluation?.id, s.id);
  s.provider.outage = false;
  s.provider.complete = true;
  await s.step();
  for (const page of [first, second]) {
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await show(page, report.diagnosis);
  }
  assert.equal((await s.read())?.submissions?.length, 1);
  assert.deepEqual(s.provider.calls, [0, 1, 2, 3, 4, 4]);
  assert.equal(s.posts.length, 2);
});

test("Knowledge read-only tabs never save an empty note over another tab, including after reload", async t => {
  const { open, read, writes } = await session(t, "knowledge");
  const reader = await open();
  await reader.clock.install();
  await reader.reload();
  await reader.getByRole("textbox").waitFor();
  await reader.clock.fastForward(3_001);
  await show(reader, copy.assessmentFlow.clean);
  assert.equal(await read(), null);
  const editor = await open();
  await editor.getByRole("textbox").fill("Saved in the editing tab");
  await button(editor, copy.knowledgeTest.close).click();
  await reopen(editor).waitFor();
  const saved = await read();
  assert.ok(saved?.attempt.kind === "knowledge");
  assert.equal(saved.attempt.responses[0].answer, "Saved in the editing tab");
  await button(reader, copy.knowledgeTest.close).click();
  await reopen(reader).click();
  await reader.getByRole("textbox").getByText("Saved in the editing tab", { exact: true }).waitFor();
  await reader.clock.fastForward(3_001);
  await button(reader, copy.knowledgeTest.close).click();
  await reopen(reader).waitFor();
  assert.deepEqual(await read(), saved);
  assert.deepEqual(writes.map(write => write.status), [200]);
});

test("Knowledge identical concurrent notes resolve a 409 automatically and advance the next write version", async t => {
  const { open, read, writes } = await session(t, "knowledge");
  const first = await open(), second = await open();
  const text = "Same note in both tabs";
  await second.getByRole("textbox").fill(text);
  await button(second, copy.knowledgeTest.close).click();
  await reopen(second).waitFor();
  const saved = await read();
  assert.ok(saved);
  await first.getByRole("textbox").fill(text);
  await show(first, copy.assessmentFlow.dirty);
  await show(first, records.saved);
  assert.equal(await first.getByRole("alert").count(), 0);
  assert.deepEqual(writes.map(write => write.status), [200, 409]);
  assert.deepEqual(await read(), saved);
  await first.getByRole("textbox").fill("Next change");
  await button(first, copy.knowledgeTest.close).click();
  await reopen(first).waitFor();
  assert.deepEqual(writes.map(write => write.status), [200, 409, 200]);
  assert.equal(writes[2].version, saved.version);
  const latest = await read();
  assert.ok(latest?.attempt.kind === "knowledge");
  assert.equal(latest.attempt.responses[0].answer, "Next change");
});

test("Knowledge 409 retries the read, never the stale write", async t => {
  const { open, read, writes, failures } = await session(t, "knowledge");
  const first = await open(), second = await open();
  await second.getByRole("textbox").fill("other learner note");
  await button(second, copy.knowledgeTest.close).click();
  await reopen(second).waitFor();
  const newer = await read();
  await first.getByRole("textbox").fill("my note");
  failures.nextRead = 503;
  await button(first, copy.knowledgeTest.close).click();
  await button(first, records.retry).waitFor();
  assert.equal(writes.at(-1)?.status, 409);
  const retry = first.waitForResponse(r => r.url().endsWith("/assessments/knowledge"));
  await button(first, records.retry).click();
  const response = await retry;
  assert.equal(response.status(), 200, JSON.stringify(writes));
  assert.equal(response.request().method(), "GET");
  assert.deepEqual(await read(), newer);
  await first.getByRole("alert").filter({ hasText: records.knowledgeConflict }).waitFor();
  await button(first, records.useSavedVersion).click();
  await first.getByRole("textbox").getByText("other learner note", { exact: true }).waitFor();
  await button(first, copy.knowledgeTest.close).click();
  await reopen(first).waitFor();
  assert.deepEqual(await read(), newer);
  assert.deepEqual(writes.map(write => write.status), [200, 409]);
});

test("Knowledge keep my version requires explicit consent and a fresh event against the latest version", async t => {
  const { open, read, writes } = await session(t, "knowledge");
  const first = await open(), second = await open();
  await second.getByRole("textbox").fill("saved elsewhere");
  await button(second, copy.knowledgeTest.close).click();
  await reopen(second).waitFor();
  const stored = await read();
  assert.ok(stored);
  await first.getByRole("textbox").fill("mine");
  await button(first, copy.knowledgeTest.close).click();
  await first.getByRole("alert").filter({ hasText: records.knowledgeConflict }).waitFor();
  assert.deepEqual(await read(), stored);
  const saved = first.waitForResponse(r => r.request().method() === "PUT");
  await button(first, records.keepMyVersion).click();
  assert.equal((await saved).status(), 200);
  assert.deepEqual(writes.map(write => write.status), [200, 409, 200]);
  assert.notEqual(writes[2].event, writes[1].event);
  assert.equal(writes[2].version, stored.version);
  const latest = await read();
  assert.ok(latest?.attempt.kind === "knowledge");
  assert.equal(latest.attempt.responses[0].answer, "mine");
  assert.equal(latest.version, stored.version + 1);
});

test("Edit answer without edits leaves the active evaluation intact", async t => {
  const { open, read, due, seed, writes } = await session(t);
  const before = await seed();
  const page = await open();
  await button(page, copy.applicationTest.retake).click();
  await button(page, copy.knowledgeTest.exit).click();
  await reopen(page).waitFor();
  assert.deepEqual(writes, []);
  assert.deepEqual(await read(), before);
  assert.equal((await due())?.evaluation?.id, before.evaluation.id);
});

test("leaving an unchanged editor cannot undo a worker completion", async t => {
  const { open, read, due, seed, step, provider, writes, posts } = await session(t);
  const initial = await seed();
  const page = await open();
  await button(page, copy.applicationTest.retake).click();
  await page.getByRole("textbox").waitFor();
  provider.complete = true;
  await step();
  const done = await read();
  assert.equal(done?.evaluation?.status, "done");
  assert.equal(done?.evaluation?.id, initial.evaluation.id);
  await button(page, copy.knowledgeTest.exit).click();
  await reopen(page).click();
  await show(page, report.diagnosis);
  assert.deepEqual(await read(), done);
  assert.equal(posts.length + writes.length, 0);
  assert.equal(await due(), undefined);
});

for (const completed of [false, true]) {
  test("confirming unchanged Edit answer re-reads the " + (completed ? "completed" : "active") + " job", async t => {
    const { open, read, seed, step, provider, writes, posts } = await session(t);
    await seed();
    const page = await open();
    await button(page, copy.applicationTest.retake).click();
    if (completed) {
      provider.complete = true;
      await step();
    }
    const saved = await read();
    const refresh = page.waitForResponse(r => r.url().endsWith("/assessments/application"));
    await submit(page);
    assert.equal((await refresh).request().method(), "GET");
    await show(page, completed ? report.diagnosis : report.teaching);
    assert.deepEqual(await read(), saved);
    assert.equal(writes.length + posts.length, 0);
  });
}

test("two real revisions race a worker completion without losing the result or overwriting the first revision", async t => {
  const { open, read, seed, step, provider, writes, posts } = await session(t);
  const initial = await seed();
  const first = await open(), second = await open();
  for (const page of [first, second]) await button(page, copy.applicationTest.retake).click();
  await first.getByRole("textbox").fill("First revised answer");
  await second.getByRole("textbox").fill("Second revised answer");
  provider.complete = true;
  await step();
  const completed = await read();
  assert.ok(completed?.evaluation?.result);
  assert.equal(completed.evaluation.id, initial.evaluation.id);
  await button(first, copy.knowledgeTest.exit).click();
  await reopen(first).waitFor();
  const revised = await read();
  assert.ok(revised?.attempt.kind === "application");
  assert.equal(revised.attempt.answer, "First revised answer");
  assert.deepEqual(revised.submissions?.[0].result, completed.evaluation.result);
  assert.deepEqual(revised.latestResult, completed.latestResult);
  assert.equal(revised.version, completed.version + 1);
  await button(second, copy.knowledgeTest.exit).click();
  await show(second, copy.assessmentFlow.draftConflict);
  assert.equal(await second.getByRole("textbox").textContent(), "Second revised answer");
  assert.deepEqual(await read(), revised);
  await button(second, copy.assessmentFlow.useSavedDraft).click();
  await second.getByRole("textbox").getByText("First revised answer", { exact: true }).waitFor();
  await button(second, copy.knowledgeTest.exit).click();
  await reopen(second).waitFor();
  assert.deepEqual(await read(), revised);
  assert.deepEqual(writes.map(write => write.status), [409, 200, 409]);
  assert.equal(writes[1].version, completed.version);
  assert.equal(posts.length, 0);
});

test("a stale report tab adopts the replacement draft without writing its old answer", async t => {
  const { open, read, due, seed, writes } = await session(t);
  await seed();
  const first = await open(), second = await open();
  await button(second, copy.applicationTest.retake).click();
  const text = "Updated in the other tab";
  await second.getByRole("textbox").fill(text);
  await button(second, copy.knowledgeTest.exit).click();
  await reopen(second).waitFor();
  const saved = await read();
  assert.ok(saved?.attempt.kind === "application");
  assert.equal(saved.attempt.answer, text);
  assert.equal(await due(), undefined);
  await second.close();
  await first.bringToFront();
  await first.getByRole("textbox").waitFor();
  const displayed = await first.getByRole("textbox").textContent();
  // Exiting flushes queued autosaves immediately, including any spurious write from the older tab.
  await button(first, copy.knowledgeTest.exit).click();
  await reopen(first).waitFor();
  assert.equal(writes.length, 1, JSON.stringify(writes));
  assert.deepEqual(await read(), saved);
  assert.equal(displayed, text);
});

for (const changed of [false, true]) {
  test("reopening before POST is committed reconciles the " + (changed ? "edited" : "unchanged") + " draft", async t => {
    const { open, saveDraft, read, control, posts, writes } = await session(t);
    const stored = await saveDraft();
    const page = await open("draft");
    const submitted = changed ? "My revised answer" : answer;
    if (changed) await page.getByRole("textbox").fill(submitted);
    const hold = gate();
    control.beforePost = hold.wait;
    try {
      const post = page.waitForRequest(r => r.url().endsWith("/evaluate"));
      await submit(page);
      await post;
      const before = await read();
      assert.ok(before?.attempt.kind === "application");
      assert.equal(before.attempt.answer, submitted);
      assert.equal(before.version, stored.version + Number(changed));
      assert.equal(writes.length, Number(changed));
      await button(page, copy.knowledgeTest.exit).click();
      const stale = page.waitForResponse(r => r.url().endsWith("/assessments/application"));
      await reopen(page).click();
      const initial = await (await stale).json();
      assert.equal(initial.data.version, before.version);
      assert.equal(initial.data.evaluation, undefined);
    } finally {
      hold.release();
    }
    await show(page, report.queued);
    const accepted = await read();
    assert.equal(posts.length, 1);
    assert.equal(accepted?.evaluation?.status, "pending");
    assert.equal(accepted?.evaluation?.eventId, posts[0].clientEventId);
    assert.equal(accepted?.submissions?.length, 1);
    assert.equal(accepted?.submissions?.[0].answer, submitted);
    assert.equal(writes.length, Number(changed));
  });
}

test("reopening before the first draft is committed restores the answer and survives refresh", async t => {
  const { open, read, control, writes, posts } = await session(t);
  const page = await open("draft");
  const hold = gate();
  control.beforePut = hold.wait;
  try {
    await page.getByRole("textbox").fill(answer);
    const putting = page.waitForRequest(r => r.method() === "PUT");
    await submit(page);
    await putting;
    await button(page, copy.knowledgeTest.exit).click();
    const stale = page.waitForResponse(r => r.url().endsWith("/assessments/application"));
    await reopen(page).click();
    assert.equal((await (await stale).json()).data, null);
    await show(page, copy.assessmentFlow.submissionUnknown);
    assert.equal(posts.length + writes.length, 0);
  } finally {
    hold.release();
  }
  await show(page, report.queued);
  await page.getByText(report.original, { exact: true }).click();
  await show(page, answer);
  const accepted = await read();
  assert.equal(accepted?.submissions?.[0].answer, answer);
  await page.reload();
  await show(page, report.queued);
  await page.getByText(report.original, { exact: true }).click();
  await show(page, answer);
  assert.deepEqual(await read(), accepted);
  assert.equal(posts.length, 1);
  assert.deepEqual(writes.map(write => write.status), [200]);
});

test("double confirmation followed by a lost POST response recovers the same persisted attempt after refresh", async t => {
  const { open, read, saveDraft, posts, writes, failures } = await session(t);
  const stored = await saveDraft();
  const page = await open("draft");
  failures.dropPostReply = true;
  const dropped = page.waitForEvent("requestfailed", r => r.url().endsWith("/evaluate"));
  await submit(page, true);
  await dropped;
  await show(page, report.queued);
  const accepted = await read();
  assert.equal(accepted?.version, stored.version + 1);
  assert.equal(accepted?.evaluation?.eventId, posts[0].clientEventId);
  assert.equal(accepted?.submissions?.length, 1);
  await page.reload();
  await show(page, report.queued);
  assert.deepEqual(await read(), accepted);
  assert.equal(posts.length, 1);
  assert.equal(writes.length, 0);
});

test("a rejected 429 submission preserves the draft without a phantom job or implicit resubmission", async t => {
  const { open, read, saveDraft, due, posts, writes, failures } = await session(t);
  const stored = await saveDraft();
  const page = await open("draft");
  failures.nextPost = 429;
  await submit(page);
  await show(page, copy.learning.tutorErrors.rateLimited);
  await button(page, copy.knowledgeTest.exit).click();
  await reopen(page).click();
  await button(page, copy.applicationTest.submit).waitFor();
  assert.deepEqual(await read(), stored);
  assert.equal(await due(), undefined);
  assert.equal(posts.length, 1);
  await submit(page);
  await show(page, report.queued);
  assert.equal(posts.length, 2);
  assert.equal((await read())?.submissions?.length, 1);
  assert.equal(writes.length, 0);
});

test("repeated re-entry during evaluation and missing-dimension repair never starts another job", async t => {
  const { seed, open, step, read, posts, writes, provider, control } = await session(t);
  provider.retained = 3;
  const original = await seed(true);
  const page = await open();
  await show(page, report.evaluating);
  await back(page);
  await reopen(page).click();
  await show(page, report.evaluating);
  await step();
  await show(page, report.repairing);
  const partial = await read();
  assert.equal(partial?.evaluation?.progress?.rows.length, 3);
  for (let i = 0; i < 3; i++) {
    await back(page);
    await reopen(page).click();
    await show(page, report.repairing);
    await show(page, report.waiting);
    assert.deepEqual(await read(), partial);
  }
  assert.equal(control.tutorStarts, 0);
  provider.complete = true;
  await step();
  await show(page, report.diagnosis);
  const done = await read();
  assert.equal(done?.evaluation?.id, original.evaluation.id);
  assert.equal(done?.submissions?.length, 1);
  assert.deepEqual(provider.calls, [0, 1, 2]);
  assert.equal(posts.length + writes.length, 0);
});

for (const finishWhileClosed of [false, true]) {
  test("teaching finishes " + (finishWhileClosed ? "before" : "after") + " reopening without a second submission", async t => {
    const { seed, open, step, read, provider, control, posts, writes } = await session(t);
    const original = await seed();
    const page = await open();
    await show(page, report.teaching);
    assert.equal(control.tutorStarts, 0);
    await back(page);
    provider.complete = true;
    if (finishWhileClosed) await step();
    await reopen(page).click();
    if (!finishWhileClosed) {
      await show(page, report.teaching);
      await step();
    }
    await show(page, report.diagnosis);
    await show(page, opening);
    const done = await read();
    assert.equal(done?.evaluation?.id, original.evaluation.id);
    assert.equal(done?.evaluation?.status, "done");
    assert.equal(done?.submissions?.length, 1);
    assert.deepEqual(provider.calls, [0, 1, 2]);
    assert.equal(control.tutorStarts, 1);
    assert.equal(writes.length + posts.length, 0);
  });
}

test("a 401 on account switch hides protected data and explicitly restarts the read after sign-in", async t => {
  const { seed, open, read, provider, control, posts, writes, switchAccount, signIn } = await session(t);
  const original = await seed();
  const page = await open();
  await switchAccount();
  const denied = page.waitForResponse(r => r.url().includes("view=status") && r.status() === 401);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  assert.equal((await denied).status(), 401);
  await show(page, report.sessionEnded);
  assert.equal(await page.locator("tbody tr, #application-question-title").count(), 0);
  assert.equal(await page.getByText(answer, { exact: true }).count(), 0);
  const polls = control.polls;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  assert.equal(control.polls, polls);
  signIn();
  await button(page, copy.assessmentFlow.checkStatus).click();
  await show(page, report.teaching);
  await page.waitForResponse(r => r.url().includes("view=status") && r.status() === 200);
  assert.deepEqual(await read(), original);
  assert.deepEqual(provider.calls, [0, 1]);
  assert.equal(posts.length + writes.length, 0);
});

for (const [status, message] of [[403, copy.lessonCompleted.unavailable], [404, copy.courseNotFound]] as const) {
  test("a status " + status + " removes the question and report and stops polling", async t => {
    const { seed, open, read, control, failures, posts, writes } = await session(t);
    const saved = await seed();
    const page = await open();
    assert.equal(await page.locator("#application-question-title").count(), 1);
    failures.nextPoll = status;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await show(page, message);
    assert.equal(await page.locator("tbody tr, #application-question-title").count(), 0);
    assert.equal(await page.getByText(answer, { exact: true }).count(), 0);
    const polls = control.polls;
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    assert.deepEqual(await read(), saved);
    assert.equal(control.polls, polls);
    assert.equal(posts.length + writes.length, 0);
  });
}

test("a 503 while reopening uses Retry, a 503 while polling retains every row and recovers automatically", async t => {
  const { seed, open, read, failures, posts, writes, provider, step } = await session(t);
  const saved = await seed();
  const page = await open();
  await back(page);
  failures.nextRead = 503;
  await reopen(page).click();
  await show(page, records.loadError);
  await button(page, records.retry).click();
  await show(page, report.teaching);
  failures.nextPoll = 503;
  await show(page, report.statusError);
  assert.equal(await page.locator("tbody tr").count(), 4);
  assert.deepEqual(await read(), saved);
  provider.complete = true;
  await step();
  await show(page, report.diagnosis);
  assert.equal((await read())?.evaluation?.id, saved.evaluation.id);
  assert.equal(posts.length + writes.length, 0);
});

test("a 429 poll honours Retry-After across online events and then reads the completed job", async t => {
  const { seed, open, failures, control, provider, step, posts, writes, read } = await session(t);
  const original = await seed();
  const page = await open();
  const now = Date.now();
  await page.clock.install({ time: new Date(now) });
  await page.clock.pauseAt(new Date(now + 1_000));
  failures.nextPoll = 429;
  failures.retryAfter = 10;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await show(page, report.statusError);
  const polls = control.polls;
  assert.equal(await page.locator("tbody tr").count(), 4);
  provider.complete = true;
  await step();
  await page.clock.fastForward(9_999);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  assert.equal(control.polls, polls);
  const check = page.waitForResponse(r => r.url().includes("view=status") && r.status() === 200);
  await page.clock.fastForward(1);
  await check;
  await show(page, report.diagnosis);
  assert.equal(control.polls, polls + 1);
  assert.equal((await read())?.evaluation?.id, original.evaluation.id);
  assert.equal(posts.length + writes.length, 0);
});

test("a stalled worker keeps the original job and rows, then finishes without manual resubmission", async t => {
  const { seed, open, read, step, writes, posts, provider } = await session(t);
  const original = await seed();
  const page = await open();
  await show(page, report.teaching);
  const now = Date.now;
  t.mock.method(Date, "now", () => now() + 100_000);
  await show(page, report.stalled);
  assert.equal(await page.locator("tbody tr").count(), 4);
  assert.equal((await read())?.evaluation?.status, "pending");
  assert.equal(await button(page, copy.assessmentFlow.retryEvaluation).count(), 0);
  provider.complete = true;
  await step();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await show(page, report.diagnosis);
  assert.equal((await read())?.evaluation?.id, original.evaluation.id);
  assert.equal(posts.length + writes.length, 0);
});

for (const leave of [true, false]) {
  test("exhausted teaching recovery " + (leave ? "after reopening" : "while staying on the report"), async t => {
    const { seed, open, due, read, provider, step, posts, writes, control } = await session(t);
    const original = await seed();
    const page = await open();
    await show(page, report.teaching);
    if (leave) await back(page);
    for (let i = 0; i < 3; i++) await step();
    const failed = await read();
    assert.ok(failed?.evaluation?.recovery);
    assert.equal(failed.evaluation.status, "failed");
    assert.equal(failed.evaluation.id, original.evaluation.id);
    assert.deepEqual(failed.evaluation.progress?.rows, original.evaluation.progress?.rows);
    assert.equal(await due(), undefined);
    if (leave) await reopen(page).click();
    await show(page, report.recoverable);
    await show(page, original.evaluation.id);
    assert.equal(await page.locator("tbody tr").count(), 4);
    assert.equal(control.tutorStarts, 0);
    assert.deepEqual(provider.calls, [0, 1, 2, 3, 4]);
    assert.equal(posts.length + writes.length, 0);
    await button(page, copy.applicationTest.retake).click();
    await button(page, copy.knowledgeTest.exit).click();
    await reopen(page).waitFor();
    assert.deepEqual(await read(), failed);
    assert.equal(writes.length, 0);
    const retryAt = Date.parse(failed.evaluation.recovery.retryAt!);
    assert.ok(Number.isFinite(retryAt));
    const now = Date.now;
    t.mock.method(Date, "now", () => Math.max(now(), retryAt + 1));
    await page.clock.setFixedTime(new Date(retryAt + 1));
    await reopen(page).click();
    const resumed = page.waitForResponse(r => r.url().endsWith("/evaluate"));
    await button(page, copy.assessmentFlow.retryEvaluation).click();
    assert.equal((await resumed).status(), 202);
    assert.equal(posts.length, 1);
    assert.equal(posts[0].action, "resume");
    assert.equal(posts[0].evaluationId, failed.evaluation.id);
    assert.equal(posts[0].expectedVersion, failed.version);
    assert.equal("attempt" in posts[0], false);
    assert.equal((await due()).evaluation?.id, failed.evaluation.id);
    provider.complete = true;
    await step();
    await show(page, report.diagnosis);
    await show(page, opening);
    const done = await read();
    assert.equal(done?.evaluation?.status, "done");
    assert.equal(done?.evaluation?.id, original.evaluation.id);
    assert.equal(done?.submissions?.length, 1);
    assert.equal(done?.submissions?.[0].result?.evaluationId, original.evaluation.id);
    assert.deepEqual(provider.calls, [0, 1, 2, 3, 4, 4]);
    assert.equal(control.tutorStarts, 1);
    assert.equal(await due(), undefined);
  });
}

test("submission waits for a running autosave and the last keystrokes, even after closing", async t => {
  const { open, read, control, writes, posts } = await session(t);
  const page = await open("draft");
  const hold = gate();
  control.beforePut = hold.wait;
  const editor = page.getByRole("textbox");
  const first = page.waitForRequest(r => r.method() === "PUT");
  const accepted = page.waitForResponse(r => r.url().endsWith("/evaluate"));
  try {
    await editor.fill("First phrase");
    await first;
    await editor.fill(answer);
    await submit(page);
    await button(page, copy.knowledgeTest.exit).click();
    await reopen(page).waitFor();
    assert.equal(posts.length, 0);
  } finally {
    hold.release();
  }
  assert.equal((await accepted).status(), 202);
  await reopen(page).click();
  await show(page, report.queued);
  const current = await read();
  assert.deepEqual(writes.map(item => item.version), [0, 1]);
  assert.deepEqual(posts.map(item => item.expectedVersion), [2]);
  assert.equal(current?.submissions?.length, 1);
  assert.equal(current?.submissions?.[0].answer, answer);
});

test("closing after identical concurrent knowledge edits succeeds on the first click", async t => {
  const { open, read, writes } = await session(t, "knowledge");
  const first = await open(), second = await open();
  for (const page of [first, second]) {
    await page.getByRole("textbox").fill("Identical notes");
    await button(page, copy.knowledgeTest.close).click();
    await reopen(page).waitFor();
  }
  assert.deepEqual(writes.map(item => item.status), [200, 409]);
  assert.equal((await read())?.version, 1);
});

test("a failed final teaching repair stays unavailable after re-entry, never in progress", async t => {
  const { open, seed, step, read, posts, writes, control, provider, due } = await session(t);
  const original = await seed();
  for (let i = 0; i < 3; i++) await step();
  const failed = await read();
  const retryAt = Date.parse(failed?.evaluation?.recovery?.retryAt ?? "");
  assert.ok(Number.isFinite(retryAt));
  const now = Date.now;
  t.mock.method(Date, "now", () => Math.max(now(), retryAt + 1));
  const page = await open();
  await page.clock.setFixedTime(new Date(retryAt + 1));
  await page.reload();
  await show(page, report.recoverable);
  const resumed = page.waitForResponse(r => r.url().endsWith("/evaluate"));
  await button(page, copy.assessmentFlow.retryEvaluation).click();
  assert.equal((await resumed).status(), 202);
  await step();
  const exhausted = await read();
  assert.equal(exhausted?.evaluation?.id, original.evaluation.id);
  assert.equal(exhausted?.evaluation?.status, "failed");
  assert.equal(exhausted?.evaluation?.recovery, undefined);
  assert.equal(await due(), undefined);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await show(page, report.delayed);
  await back(page);
  await reopen(page).click();
  await show(page, report.delayed);
  assert.equal(await page.getByText(report.teaching, { exact: true }).count(), 0);
  assert.equal(await button(page, copy.assessmentFlow.retryEvaluation).count(), 0);
  assert.equal(await page.locator("tbody tr").count(), 4);
  assert.equal(control.tutorStarts, 0);
  assert.deepEqual(provider.calls, [0, 1, 2, 3, 4, 4]);
  assert.equal(posts.length, 1);
  assert.equal(writes.length, 0);
});
