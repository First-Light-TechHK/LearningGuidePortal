import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import type { CoursewareCard, CoursewareQuestion, CoursewareState, CoursewareSuggestion } from "../../contracts/courseware";

test("Tutor submits slider state, isolates experiment cards and handles deleted courseware", async (t) => {
  const html = await readFile("tests/fixtures/courseware/slider.html", "utf8");
  const manifest = JSON.parse(html.match(/<script id="courseware-manifest" type="application\/json">([\s\S]*?)<\/script>/)![1]) as CoursewareCard["reference"]["manifest"];
  const reference: CoursewareCard["reference"] = {
    id: "shark-tuna", releaseId: "version-lesson-1", versionId: "v1", label: "v1",
    coursewareId: "st-slider", scope: "lesson", recommend: true, guide: "", inputs: {}, manifest,
  };
  const result = await build({
    stdin: {
      contents: `
        import React from "react";
        import { createRoot } from "react-dom/client";
        import { TutorChat } from "./components/portal/TutorChat";
        import { getMessages } from "./lib/i18n/messages";
        createRoot(document.querySelector("#root")).render(
          React.createElement(TutorChat, { locale:"en-GB", courseId:"course", lessonId:"lesson", copy:getMessages("en-GB").learning })
        );
      `,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", jsx: "automatic", outdir: ".",
    loader: { ".module.css": "local-css" }, define: { "process.env.NODE_ENV": '"production"' },
  });
  const JS = result.outputFiles.find((file) => file.path.endsWith(".js"))!.text;
  const CSS = result.outputFiles.find((file) => file.path.endsWith(".css"))!.text;
  const conversation: {
    id: string;
    messages: { id: string; role: "user" | "assistant"; content: string; courseware?: CoursewareCard; coursewareSuggestion?: CoursewareSuggestion }[];
    coursewareStates: Record<string, CoursewareState>;
  } = { id: "owned-conversation", messages: [], coursewareStates: {} };
  let captured: CoursewareQuestion | undefined;
  let cardCount = 0;
  let deleted = false;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const json = (body: unknown) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html");
      return res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><link rel="stylesheet" href="/bundle.css"><main id="root"></main><script src="/bundle.js"></script>');
    }
    if (url.pathname === "/bundle.js") {
      res.setHeader("Content-Type", "text/javascript");
      return res.end(JS);
    }
    if (url.pathname === "/bundle.css") {
      res.setHeader("Content-Type", "text/css");
      return res.end(CSS);
    }
    if (url.pathname === "/api/ai-tutor/feedback") return json({ enabled: false });
    if (url.pathname === "/api/ai-tutor" && req.method === "GET") return json({ conversation, welcome: "Explore the model." });
    if (url.pathname === "/api/courseware" && req.method === "GET") {
      const id = url.searchParams.get("instanceId");
      if (deleted && id === "card-1") {
        res.statusCode = 410;
        return json({ code: "COURSEWARE_DELETED" });
      }
      return json({ url: `/api/courseware/files/${id}/index.html` });
    }
    if (url.pathname.startsWith("/api/courseware/files/")) {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; frame-ancestors 'self'");
      return res.end(html);
    }
    if (req.method !== "PUT" && req.method !== "POST") {
      res.statusCode = 404;
      return res.end();
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as {
      message: string; courseware?: CoursewareQuestion; instanceId: string; state: CoursewareState;
    };
    if (req.method === "PUT") {
      conversation.coursewareStates[body.instanceId] = body.state;
      return json({ ok: true });
    }
    const isOpen = body.message.includes("experiment");
    if (!isOpen) captured = body.courseware;
    const card = isOpen ? {
      instanceId: `card-${++cardCount}`, reference, initialInputs: { initialSharks: 30 },
    } : undefined;
    const suggestion = body.message.startsWith("Suggest") && body.courseware?.instanceId
      ? { instanceId: body.courseware.instanceId, inputs: { initialSharks: 45 } }
      : undefined;
    const text = card ? "Try this model." : suggestion ? "Try 45 sharks." : "The initial shark count changed.";
    const id = `answer-${conversation.messages.length}`;
    conversation.messages.push({ id: `question-${id}`, role: "user", content: body.message }, { id, role: "assistant", content: text, courseware: card, coursewareSuggestion: suggestion });
    res.writeHead(200, { "Content-Type": "application/x-ndjson", "X-Conversation-Id": conversation.id, "X-Tutor-Answer-Id": id });
    return res.end([{ delta: text }, ...(card ? [{ courseware: card }] : []), ...(suggestion ? [{ coursewareSuggestion: suggestion }] : []), { done: true }].map((event) => JSON.stringify(event) + "\n").join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try {
    const page = await browser.newPage({ viewport: { width: 430, height: 900 } });
    await Promise.all([
      page.waitForResponse((res) => res.ok() && new URL(res.url()).pathname === "/api/ai-tutor"),
      page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}`),
    ]);
    const saved = (instance: string, value: number) => page.waitForResponse((response) => {
      const req = response.request();
      if (!response.ok() || req.method() !== "PUT" || new URL(req.url()).pathname !== "/api/courseware") return false;
      const body = req.postDataJSON();
      return body.instanceId === instance && body.state?.inputs?.initialSharks === value;
    });
    async function ask(question: string) {
      await page.locator("textarea").fill(question);
      await page.getByRole("button", { name: "Send", exact: true }).click();
    }
    await ask("Open an experiment");
    const first = page.frameLocator('iframe[src*="/card-1/"]');
    await first.locator("#sharks").waitFor();
    await page.getByRole("button", { name: "Ask about this experiment" }).waitFor();
    await first.locator("#time").press("End");
    await Promise.all([
      saved("card-1", 60),
      first.locator("#sharks").evaluate((node: HTMLInputElement) => {
        node.value = "60";
        node.dispatchEvent(new Event("input", { bubbles: true }));
        node.dispatchEvent(new Event("change", { bubbles: true }));
      }),
    ]);
    await page.getByRole("button", { name: "Expand experiment" }).click();
    assert.equal(await first.locator("#sharks").inputValue(), "60");
    await ask("What changed?");
    await page.getByText("The initial shark count changed.").waitFor();
    assert.equal(captured?.instanceId, "card-1");
    assert.equal(captured?.state.inputs.initialSharks, 60);
    assert.ok(Math.abs(Number(captured?.state.outputs.tunaRate) - (-2)) < 1e-9);
    assert.deepEqual(captured?.state.actions.at(-2), { type: "changeInput", field: "initialSharks", source: "student", before: 30, after: 60 });
    assert.equal(captured?.state.actions.at(-1)?.type, "timeReset");
    await ask("Open another experiment");
    const second = page.frameLocator('iframe[src*="/card-2/"]');
    await second.locator("#sharksOut").getByText("30", { exact: true }).waitFor();
    assert.equal(await second.locator("#sharks").inputValue(), "30");
    await page.getByRole("region", { name: manifest.title }).nth(1).getByRole("button", { name: "Ask about this experiment" }).click();
    await ask("Suggest values");
    const apply = page.getByRole("button", { name: "Apply suggested values" });
    await apply.waitFor();
    assert.equal(captured?.instanceId, "card-2");
    assert.equal(await second.locator("#sharks").inputValue(), "30");
    await Promise.all([saved("card-2", 45), apply.click()]);
    await second.locator("#sharksOut").getByText("45", { exact: true }).waitFor();
    assert.equal(await first.locator("#sharks").inputValue(), "60");
    await page.waitForFunction(() => document.querySelectorAll("iframe").length === 2);
    assert.equal(conversation.coursewareStates["card-1"].inputs.initialSharks, 60);
    assert.equal(conversation.coursewareStates["card-2"].inputs.initialSharks, 45);
    await page.reload();
    await page.getByRole("button", { name: "Open experiment" }).first().click();
    await first.locator("#sharks").waitFor();
    await first.locator("#sharksOut").getByText("60", { exact: true }).waitFor();
    assert.equal(await first.locator("#sharks").inputValue(), "60");
    await page.getByRole("button", { name: "Open experiment" }).click();
    await second.locator("#sharksOut").getByText("45", { exact: true }).waitFor();
    assert.equal(await second.locator("#sharks").inputValue(), "45");
    deleted = true;
    await page.reload();
    await page.getByRole("button", { name: "Open experiment" }).first().click();
    await page.getByText("This courseware version was deleted.").waitFor();
    assert.equal(await page.locator('iframe[src*="/card-1/"]').count(), 0);
  } finally {
    await browser.close();
  }
});
