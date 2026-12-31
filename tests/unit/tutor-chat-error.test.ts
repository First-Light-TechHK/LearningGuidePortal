import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tutorErrorKey, tutorErrorMessage } from "../../components/portal/tutorChatError";
import { getMessages } from "../../lib/i18n/messages";

/** REQ-0140: a failed AI Tutor request never shows the API's JSON body to the learner. */

test("maps every AI Tutor failure to a fixed line, by code first and then by status", () => {
  const cases: [number | null, string, string][] = [
    [503, JSON.stringify({ ok: false, code: "AI_TUTOR_UNAVAILABLE", error: "AI Tutor is currently unavailable." }), "unavailable"],
    [403, JSON.stringify({ ok: false, code: "AI_TUTOR_OFFLINE", error: "AI Tutor is not available for this course." }), "offline"],
    [403, JSON.stringify({ ok: false, error: "Course access is required." }), "noAccess"],
    [401, JSON.stringify({ ok: false, error: "Sign in is required." }), "signIn"],
    [404, JSON.stringify({ ok: false, error: "Course not found." }), "notFound"],
    [400, JSON.stringify({ ok: false, error: "Enter a message of up to 4,000 characters." }), "tooLong"],
    [409, JSON.stringify({ ok: false, code: "KS_TUTOR_IN_PROGRESS", error: "busy" }), "busy"],
    [409, JSON.stringify({ code: "AI_TUTOR_CONVERSATION_CHANGED" }), "changed"],
    [409, "", "generic"],
    [409, JSON.stringify({ code: "TUTOR_COURSE_MAPPING_CONFLICT" }), "unavailable"],
    [429, JSON.stringify({ ok: false, code: "KS_TUTOR_RATE_LIMITED", error: "slow down" }), "rateLimited"],
    [503, JSON.stringify({ ok: false, code: "KS_TUTOR_NOT_CONFIGURED", error: "AI Tutor service is not configured." }), "unavailable"],
    [502, JSON.stringify({ code: "AI_TUTOR_UPSTREAM_UNAVAILABLE" }), "unavailable"],
    [503, JSON.stringify({ code: "KS_TUTOR_UNAVAILABLE" }), "unavailable"],
    [502, JSON.stringify({ code: "KS_TUTOR_UNAVAILABLE" }), "unavailable"],
    [504, JSON.stringify({ code: "AI_TUTOR_UPSTREAM_TIMEOUT" }), "timeout"],
    [504, "Gateway Timeout", "timeout"],
    [502, JSON.stringify({ code: "KS_HTTP_504" }), "timeout"],
    [502, JSON.stringify({ code: "KS_TUTOR_EMPTY_STREAM" }), "interrupted"],
    [502, JSON.stringify({ code: "KS_TUTOR_STREAM_ERROR" }), "interrupted"],
    [502, "upstream exploded at node 7", "generic"],
    [500, "", "generic"],
    [null, "", "generic"],
  ];
  for (const [status, body, key] of cases) assert.equal(tutorErrorKey(status, body), key, `${status} ${body}`);
});

test("every line exists in both languages and carries no raw API text", () => {
  for (const locale of ["en-GB", "zh-CN"] as const) {
    const lines = getMessages(locale).learning.tutorErrors;
    assert.deepEqual(Object.keys(lines).sort(), ["busy", "changed", "generic", "historyError", "interrupted", "network", "noAccess", "notFound", "offline", "rateLimited", "signIn", "timeout", "tooLong", "unavailable"]);
    for (const line of Object.values(lines)) {
      assert.ok(line.trim().length > 0);
      assert.doesNotMatch(line, /[{}"]|AI_TUTOR_|KS_TUTOR_/);
    }
    assert.notEqual(tutorErrorMessage(locale, 503, JSON.stringify({ code: "AI_TUTOR_UNAVAILABLE" })), tutorErrorMessage(locale, null, ""));
  }
  assert.equal(tutorErrorMessage("zh-CN", 503, JSON.stringify({ ok: false, code: "AI_TUTOR_UNAVAILABLE", error: "x" })), "AI Tutor 暂时无法使用，请稍后再试。");
});

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..", "..");
const STYLES_CSS = readFileSync(join(PROJECT_ROOT, "app", "styles.css"), "utf-8");
const copy = { tutor: "AI Tutor", lecture: "Lecture", socratic: "Socratic", send: "Send", askTutor: "Ask the tutor", you: "You", newChat: "New chat", closeTutor: "Close AI Tutor", askTutorPlaceholder: "Ask about this lesson..." } as const;

test("the chat shows localised Tutor errors and feedback notices in the same dismissible dialog style", async () => {
  let responseStatus = 503;
  const errorCodes: Record<number, string> = { 409: "CONVERSATION_BUSY", 502: "AI_TUTOR_UPSTREAM_UNAVAILABLE", 503: "AI_TUTOR_UNAVAILABLE", 504: "AI_TUTOR_UPSTREAM_TIMEOUT" };
  let messages: { role: string; content: string; id?: string; createdAt?: string }[] = [
    { role: "user", content: "Earlier question" }, { role: "assistant", id: "answer-1", content: "Earlier answer" },
  ];
  let feedbackEnabled = false;
  let feedbackAvailable = false;
  let omitDone = false;
  let historyStatus = 200;
  let conversationId = "c1";
  let holdReset: ((response: ServerResponse) => void) | undefined;
  let holdHistory: ((send: () => void) => void) | undefined;
  let holdReply: ((response: ServerResponse) => void) | undefined;
  const submissions: { message: string; action?: string; lastUserAt?: string; conversationId?: string }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (url.pathname === "/api/ai-tutor/feedback" && request.method === "GET") {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ enabled: feedbackEnabled }));
      return;
    }
    if (url.pathname === "/api/ai-tutor/feedback" && request.method === "PATCH") {
      let data = "";
      request.setEncoding("utf8").on("data", (chunk: string) => { data += chunk; });
      request.on("end", () => {
        const { enabled } = JSON.parse(data) as { enabled: boolean };
        const accepted = !enabled || feedbackAvailable;
        if (accepted) feedbackEnabled = enabled;
        response.writeHead(accepted ? 200 : 403, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ok: accepted, enabled: feedbackEnabled }));
      });
      return;
    }
    if (url.pathname === "/api/ai-tutor" && request.method === "GET") {
      const body = JSON.stringify({ conversation: { id: conversationId, messages }, welcome: "Ask away." });
      const sendHistory = () => { response.writeHead(historyStatus, { "Content-Type": "application/json" }); response.end(body); };
      if (holdHistory) holdHistory(sendHistory);
      else sendHistory();
      return;
    }
    if (url.pathname === "/api/ai-tutor" && request.method === "DELETE" && holdReset) {
      holdReset(response);
      return;
    }
    if (url.pathname === "/api/ai-tutor" && request.method === "POST") {
      let data = "";
      request.setEncoding("utf8").on("data", (chunk: string) => { data += chunk; });
      request.on("end", () => {
        const submission = JSON.parse(data) as typeof submissions[number];
        submissions.push(submission);
        if (holdReply) {
          response.writeHead(200, { "Content-Type": "application/x-ndjson" });
          response.write(JSON.stringify({ delta: "Partial preview" }) + "\n");
          holdReply(response);
          return;
        }
        if (responseStatus !== 200) {
          response.writeHead(responseStatus, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ ok: false, code: errorCodes[responseStatus], error: "Internal error details" }));
          return;
        }
        const retryIndex = submission.action === "retry" ? messages.findLastIndex((item) => item.role === "user") : -1;
        const retryTurn = messages[retryIndex];
        if (submission.action === "retry" && (!retryTurn || retryTurn.createdAt !== submission.lastUserAt)) {
          response.writeHead(409, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ code: "AI_TUTOR_CONVERSATION_CHANGED" }));
          return;
        }
        const id = `saved-${submissions.length}`;
        const answer = `${retryTurn ? "Refreshed answer" : "Answer"} to ${submission.message}`;
        const userCreatedAt = retryTurn?.createdAt ?? new Date(Date.UTC(2026, 0, 1, 0, 0, submissions.length)).toISOString();
        messages.splice(retryTurn ? retryIndex : messages.length, retryTurn ? messages.length - retryIndex : 0, { role: "user", content: submission.message, createdAt: userCreatedAt }, { role: "assistant", id, content: answer });
        response.writeHead(200, { "Content-Type": "application/x-ndjson", "X-Tutor-Answer-Id": id, "X-Conversation-Id": conversationId });
        response.end(JSON.stringify({ delta: answer }) + "\n" + (omitDone ? "" : JSON.stringify({ done: true, userCreatedAt }) + "\n"));
      });
      return;
    }
    if (url.pathname === "/tutor-fixture.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" });
      response.end(fixtureScript);
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><html><head><meta charset="utf-8"><style>${STYLES_CSS}</style></head><body><div id="root"></div><script src="/tutor-fixture.js"></script></body></html>`);
  });
  const bundle = await build({
    stdin: {
      contents: `
        import React from 'react';
        import { createRoot } from 'react-dom/client';
        import { flushSync } from 'react-dom';
        import { TutorChat } from './components/portal/TutorChat';
        const root = createRoot(document.getElementById('root'));
        window.mount = (props) => { flushSync(() => { root.render(props ? React.createElement(TutorChat, props) : null); }); };
      `,
      resolveDir: PROJECT_ROOT,
      loader: "tsx",
    },
    bundle: true, write: false, outdir: "test-output", platform: "browser", jsx: "automatic", loader: { ".module.css": "text", ".css": "text" },
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const fixtureScript = bundle.outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  const browser = await chromium.launch({ headless: true });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await browser.newPage();
      const labels = getMessages(locale);
      let reads = 0;
      await page.route("**/api/ai-tutor?**", async route => {
        reads++;
        if (reads < 3) return route.fulfill({ status: 503, json: { error: "Internal error details" } });
        return route.continue();
      });
      await page.goto(origin);
      await page.evaluate(props => (window as unknown as { mount(value: unknown): void }).mount(props),
        { locale, courseId: "course", lessonId: "lesson", copy });
      await page.getByText(labels.learning.tutorErrors.historyError, { exact: true }).waitFor({ timeout: 5000 });
      assert.equal(reads, 2, "only one automatic retry");
      assert.equal(await page.locator(".tutor-empty").count(), 0);
      assert.equal(await page.locator(".tutor-composer button").isDisabled(), true);
      await page.getByRole("button", { name: labels.assessmentRecords.retry, exact: true }).click();
      await page.getByText("Earlier answer", { exact: true }).waitFor({ timeout: 3000 });
      assert.equal(reads, 3);
      assert.equal(submissions.length, 0);
      await page.close();
    }
    for (const locale of ["en-GB", "zh-CN"] as const) for (const status of [502, 503, 504, 409]) {
      responseStatus = status;
      const page = await browser.newPage();
      await page.goto(origin);
      const mount = async () => {
        await page.evaluate((props) => { (window as unknown as { mount: (value: unknown) => void }).mount(props); }, { locale, courseId: "course", lessonId: "lesson", copy });
        await page.waitForFunction(() => document.querySelector(".tutor-messages")?.textContent?.includes("Ask away."));
      };
      await mount();
      await page.locator(".tutor-composer textarea").fill("What is a cell?");
      await page.locator(".tutor-composer textarea").press("Enter");
      const alert = page.getByRole("alert");
      await alert.waitFor();
      const text = (await alert.textContent()) || "";
      assert.equal(text, getMessages(locale).learning.tutorErrors[status === 409 ? "busy" : status === 504 ? "timeout" : "unavailable"]);
      assert.doesNotMatch(text, /[{}]|AI_TUTOR_|"ok"/);
      const dialog = page.getByRole("dialog");
      assert.equal(await dialog.count(), 1);
      const dialogClass = await dialog.getAttribute("class");
      await dialog.getByRole("button", { name: getMessages(locale).learning.tutorErrorClose }).click();
      assert.equal(await page.getByRole("dialog").count(), 0);
      if (status === 409) {
        const expected = locale === "zh-CN"
          ? ["反馈功能暂不可用。", "当前账号已开启反馈。", "当前账号已关闭反馈。"]
          : ["Feedback is currently unavailable.", "Feedback is on for your account.", "Feedback is off for your account."];
        const composer = page.locator(".tutor-composer textarea");
        const feedbackAction = page.getByRole("checkbox", { name: locale === "zh-CN" ? "反馈此回答" : "Give feedback" });
        assert.equal(await feedbackAction.count(), 0);
        for (const [index, command] of ["[feedback:on]", "[feedback:on]", "[feedback:off]"].entries()) {
          feedbackAvailable = index === 1;
          await composer.fill(command);
          await composer.press("Enter");
          const feedbackDialog = page.getByRole("dialog", { name: locale === "zh-CN" ? "AI Tutor 反馈" : "AI Tutor feedback" });
          await feedbackDialog.waitFor();
          assert.equal(await feedbackDialog.getAttribute("class"), dialogClass);
          assert.equal(await feedbackDialog.getByRole("status").textContent(), expected[index]);
          assert.equal(await page.locator(".tutor-composer + p[role=status]").count(), 0);
          assert.doesNotMatch(await page.locator(".tutor-messages").innerText(), /\[feedback:/);
          if (index === 2) await page.keyboard.press("Escape");
          else await feedbackDialog.getByRole("button", { name: getMessages(locale).learning.tutorErrorClose }).click();
          await feedbackDialog.waitFor({ state: "hidden" });
          if (index === 1) {
            await feedbackAction.waitFor();
            assert.equal(await feedbackAction.innerText(), "");
            assert.ok(await feedbackAction.evaluate(check => {
              const avatar = check.nextElementSibling;
              const copyControl = check.closest(".tutor-message-row")?.querySelector("summary");
              return Boolean(copyControl && avatar?.classList.contains("tutor-avatar-ai") && check.getBoundingClientRect().right <= avatar.getBoundingClientRect().left);
            }));
            await feedbackAction.click();
            const form = page.locator(".tutor-turn-feedback");
            assert.equal(await feedbackAction.isChecked(), true);
            await form.getByRole("button", { name: locale === "zh-CN" ? "取消反馈" : "Cancel feedback" }).click();
            assert.equal(await feedbackAction.isChecked(), false);
            await page.reload();
            await mount();
            await feedbackAction.waitFor();
          }
          if (index === 2) {
            await page.reload();
            await mount();
            await feedbackAction.waitFor({ state: "hidden" });
          }
        }
      }
      await page.close();
    }

    responseStatus = 503;
    messages = [
      { role: "user", content: "Original question", createdAt: "2026-11-06T10:00:00.000Z" },
      { role: "assistant", content: "Original answer", createdAt: "2026-11-06T10:00:01.000Z" },
    ];
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(origin);
    await page.evaluate((props) => { (window as unknown as { mount: (value: unknown) => void }).mount(props); }, { locale: "en-GB", courseId: "course", lessonId: "lesson", copy });
    await page.getByText("Original answer").waitFor();
    await page.getByRole("button", { name: getMessages("en-GB").learning.tutorRetry }).click();
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByText("Original answer").count(), 1);
    assert.equal(await page.getByText("Original question").count(), 1);
    assert.equal(submissions.at(-1)?.action, "retry");
    const dismiss = async () => page.getByRole("dialog").getByRole("button", { name: getMessages("en-GB").learning.tutorErrorClose }).click();
    const ask = async (question: string) => {
      const composer = page.locator(".tutor-composer textarea");
      await composer.fill(question);
      await page.getByRole("button", { name: copy.send, exact: true }).click();
    };
    const refreshLast = async () => page.getByRole("button", { name: getMessages("en-GB").learning.tutorRetry }).last().click();

    const { tutorErrors, tutorPreviousAnswerKept } = getMessages("en-GB").learning;
    assert.equal(await page.getByRole("alert").textContent(), tutorErrors.unavailable + " " + tutorPreviousAnswerKept);
    await dismiss();
    for (const [code, expected] of [
      ["AI_TUTOR_UPSTREAM_TIMEOUT", tutorErrors.timeout],
      ["KS_TUTOR_STREAM_ERROR", tutorErrors.interrupted],
      ["", tutorErrors.network],
    ] as const) {
      await page.route("**/api/ai-tutor", (route) => code
        ? route.fulfill({
            contentType: "application/x-ndjson",
            body: JSON.stringify({ delta: "Incomplete answer" }) + "\n" + JSON.stringify({ error: { code, message: "Internal error details" } }) + "\n",
          })
        : route.abort("internetdisconnected"), { times: 1 });
      await refreshLast();
      await page.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("alert").textContent(), expected + " " + tutorPreviousAnswerKept);
      assert.equal(await page.getByText("Original answer").count(), 1);
      assert.equal(await page.getByText("Incomplete answer").count(), 0);
      await dismiss();
    }
    responseStatus = 502;
    await ask("Retry this question");
    await page.getByRole("alert").waitFor();
    await dismiss();
    responseStatus = 200;
    await refreshLast();
    await page.getByText("Answer to Retry this question", { exact: true }).waitFor();
    assert.equal(submissions.at(-1)?.message, "Retry this question");
    assert.equal(submissions.at(-1)?.action, undefined);
    assert.equal(submissions.at(-1)?.lastUserAt, undefined);
    assert.equal(await page.getByText("Retry this question", { exact: true }).count(), 1);
    assert.equal(await page.getByText("Original answer", { exact: true }).count(), 1);

    omitDone = true;
    await ask("The completion arrived late");
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByRole("alert").textContent(), tutorErrors.interrupted);
    const count = submissions.length;
    await dismiss();
    await refreshLast();
    await page.getByText("Answer to The completion arrived late", { exact: true }).waitFor();
    assert.equal(submissions.length, count);
    assert.equal(await page.getByText("The completion arrived late", { exact: true }).count(), 1);

    omitDone = false;
    historyStatus = 503;
    await ask("History refresh fails");
    await page.getByText("Answer to History refresh fails", { exact: true }).waitFor();
    const storedTime = messages.at(-2)?.createdAt;
    assert.ok(storedTime);
    await refreshLast();
    await page.getByText("Refreshed answer to History refresh fails", { exact: true }).waitFor();
    assert.equal(submissions.at(-1)?.lastUserAt, storedTime);
    assert.equal(await page.getByText("History refresh fails", { exact: true }).count(), 1);

    const composer = page.locator(".tutor-composer textarea");
    await composer.fill("Keep this draft");
    const failedReset = new Promise<ServerResponse>((resolve) => { holdReset = resolve; });
    await page.getByRole("button", { name: copy.newChat }).click();
    const failedDelete = await failedReset;
    const beforeReset = submissions.length;
    assert.equal(await composer.isDisabled(), true);
    assert.equal(await page.getByRole("button", { name: copy.send, exact: true }).isDisabled(), true);
    await composer.press("Enter");
    await composer.evaluate((node: HTMLTextAreaElement) => node.form?.requestSubmit());
    failedDelete.writeHead(503).end();
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByText("Refreshed answer to History refresh fails", { exact: true }).count(), 1);
    assert.equal(await composer.inputValue(), "Keep this draft");
    assert.equal(await page.getByRole("button", { name: copy.send, exact: true }).isEnabled(), true);
    assert.equal(submissions.length, beforeReset);
    await page.close();

    historyStatus = 200;
    const delayedHistory = new Promise<() => void>((resolve) => { holdHistory = resolve; });
    const successfulReset = new Promise<ServerResponse>((resolve) => { holdReset = resolve; });
    const fresh = await browser.newPage();
    fresh.setDefaultTimeout(10_000);
    await fresh.goto(origin);
    await fresh.evaluate((props) => { (window as unknown as { mount: (value: unknown) => void }).mount(props); }, { locale: "en-GB", courseId: "course", lessonId: "lesson", copy });
    const sendOldHistory = await delayedHistory;
    await fresh.getByRole("button", { name: copy.newChat }).click();
    const successfulDelete = await successfulReset;
    conversationId = "reset-conversation";
    messages = [];
    successfulDelete.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, conversationId }));
    holdHistory = undefined;
    sendOldHistory();
    await fresh.locator("button.tutor-new-chat:not(:disabled)").waitFor();
    await fresh.locator(".tutor-composer textarea").fill("Only the new question");
    await fresh.getByRole("button", { name: copy.send, exact: true }).click();
    await fresh.getByText("Answer to Only the new question", { exact: true }).waitFor();
    assert.equal(await fresh.getByText("Original answer", { exact: true }).count(), 0);
    assert.equal(submissions.at(-1)?.conversationId, conversationId);
    const interrupted = new Promise<ServerResponse>(resolve => { holdReply = resolve; });
    await fresh.locator(".tutor-composer textarea").fill("Question in flight");
    await fresh.getByRole("button", { name: copy.send, exact: true }).click();
    const partial = await interrupted;
    await fresh.getByText("Partial preview", { exact: true }).waitFor();
    const mount = (props: unknown) => fresh.evaluate(value => (window as unknown as { mount(props: unknown): void }).mount(value), props);
    await mount(null);
    holdReply = undefined;
    partial.end();
    await mount({ locale: "en-GB", courseId: "course", lessonId: "lesson", copy });
    await fresh.getByText("Answer to Only the new question", { exact: true }).waitFor();
    assert.equal(await fresh.getByText("Question in flight", { exact: true }).count(), 0);
    assert.equal(await fresh.getByText("Partial preview", { exact: true }).count(), 0);
    await fresh.locator(".tutor-composer textarea").fill("Previous lesson draft");
    let blockedReads = 0;
    await fresh.route("**/api/ai-tutor?**", route => {
      blockedReads++;
      return route.fulfill({ status: 403, json: { error: "denied" } });
    });
    await mount({ locale: "zh-CN", courseId: "course", lessonId: "other", copy });
    await fresh.getByText(getMessages("zh-CN").learning.tutorErrors.historyError, { exact: true }).waitFor();
    assert.equal(blockedReads, 1, "access failures are not retried");
    assert.equal(await fresh.locator(".tutor-composer textarea").inputValue(), "");
    assert.equal(await fresh.getByText("Answer to Only the new question", { exact: true }).count(), 0);
    await fresh.close();
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
