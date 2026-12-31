import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import { chromium } from "playwright";

test("ordinary Tutor selects complete turns across modes, preserves drafts and submits only the chosen answer IDs", async () => {
  const bundle = await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { TutorChat } from './components/portal/TutorChat';
        import { TutorDrawer } from './components/portal/TutorDrawer';
        import { getMessages } from './lib/i18n/messages';
        const close = () => document.body.dataset.closed = 'yes';
        createRoot(document.getElementById('root')).render(<TutorDrawer onClose={close}>
          <TutorChat locale="zh-CN" ownerId="owner" courseId="course" lessonId="lesson" copy={getMessages('zh-CN').learning} onClose={close} />
        </TutorDrawer>);
      `,
      resolveDir: process.cwd(), loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", jsx: "automatic",
    loader: { ".module.css": "text", ".css": "text" }, define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 768 } });
    page.setDefaultTimeout(7000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const sent: unknown[] = [];
    let status = 503;
    let releaseSubmit!: () => void;
    const submitGate = new Promise<void>(resolve => { releaseSubmit = resolve; });
    let reads = 0;
    const messages = Array.from({ length: 11 }, (_, i) => [
      { role: "user", content: `Question #${i + 1}` },
      { role: "assistant", content: `Answer #${i + 1}`, id: `a${i + 1}`, mode: i < 2 ? "lecture" : "socratic" },
    ]).flat();
    await page.route("**/*", async route => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
      if (path === "/api/ai-tutor") {
        reads++;
        return route.fulfill({ json: { welcome: "Welcome", conversation: { id: "c1", messages } } });
      }
      if (path === "/api/ai-tutor/feedback") {
        if (request.method() === "GET") return route.fulfill({ json: { enabled: true } });
        sent.push({ body: request.postDataJSON(), owner: request.headers()["x-lg-expected-user"] });
        if (status === 200) await submitGate;
        return route.fulfill({ status, json: status === 200 ? { ok: true, id: "fb-1", reason: "incorrect", note: "Saved details" } : { ok: false } });
      }
      return route.abort();
    });
    await page.goto("https://tutor.test/");
    await page.addStyleTag({ content: readFileSync("app/styles.css", "utf8") });
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const checks = page.locator(".tutor-turn-check");
    await checks.first().waitFor();
    assert.equal(await checks.count(), 11, "the welcome message cannot be selected");
    const composer = page.locator(".tutor-composer textarea");
    await composer.fill("Unsent draft");
    await page.getByText("Question #3", { exact: true }).click();
    const form = page.locator(".tutor-turn-feedback");
    assert.equal(await form.count(), 0);
    await page.getByText("Answer #3", { exact: true }).click();
    await form.waitFor();
    assert.equal(await checks.nth(2).isChecked(), true);
    assert.equal(await page.locator(".tutor-picked").count(), 2);
    assert.equal(await page.locator(".tutor-new-chat").isDisabled(), true);
    assert.equal(await page.locator(".mode-switch button:disabled").count(), 2);
    assert.equal(await page.locator(".tutor-message-row.user").last().locator("button:disabled").count(), 2);
    const summary = page.locator(".tutor-picked summary");
    await summary.click();
    assert.equal(await checks.nth(2).isChecked(), true);
    await summary.click();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("body").getAttribute("data-closed"), null);
    assert.equal(await composer.inputValue(), "Unsent draft");

    await page.setViewportSize({ width: 390, height: 780 });
    await checks.nth(2).check();
    await checks.first().check();
    assert.equal(await form.evaluate(node => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await page.locator(".tutor-picked").count(), 4);
    const send = form.locator("button[type=submit]");
    assert.equal(await send.isDisabled(), true);
    await form.locator("select").selectOption("unclear");
    await form.locator("textarea").fill("My explanation");
    await send.click();
    await form.getByRole("alert").waitFor();
    assert.equal(await form.locator("textarea").inputValue(), "My explanation");
    assert.equal(await form.locator("select").inputValue(), "unclear");
    const expected = { owner: "owner", body: { courseId: "course", lessonId: "lesson", conversationId: "c1",
      answerIds: ["a1", "a3"], reason: "unclear", note: "My explanation" } };
    assert.deepEqual(sent, [expected]);
    status = 200;
    await send.click();
    assert.equal(await send.isDisabled(), true);
    assert.equal(await checks.nth(2).isDisabled(), true);
    await form.evaluate(form => (form as HTMLFormElement).requestSubmit());
    releaseSubmit();
    await page.locator(".tutor-feedback-receipt summary").click();
    assert.deepEqual(sent, [expected, expected]);
    const receipt = await page.locator(".tutor-feedback-receipt").innerText();
    for (const part of ["回答有误", "Saved details", "Question #1", "Answer #1", "Question #3", "Answer #3"]) {
      assert.ok(receipt.includes(part));
    }
    assert.doesNotMatch(receipt, /#2|My explanation/);
    assert.equal(await composer.inputValue(), "Unsent draft");
    assert.equal(await page.locator(".tutor-picked").count(), 0);
    assert.equal(await page.locator(".tutor-new-chat").isEnabled(), true);

    for (let i = 0; i < 10; i++) await checks.nth(i).check();
    await checks.last().click();
    await form.getByRole("alert").waitFor();
    assert.equal(await checks.last().isChecked(), false);
    assert.equal(await page.locator(".tutor-turn-check:checked").count(), 10);
    await form.getByRole("button", { name: "取消反馈" }).click();
    await checks.last().check();
    await page.getByText("Answer #11", { exact: true }).click();
    await composer.waitFor();
    assert.equal(await checks.last().isChecked(), false);
    status = 409;
    await checks.first().check();
    await form.locator("select").selectOption("other");
    await send.click();
    await form.getByText(/对话已变化/).waitFor();
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === "/api/ai-tutor"),
      form.getByRole("button", { name: "取消反馈" }).click(),
    ]);
    await checks.first().waitFor();
    assert.equal(await composer.inputValue(), "Unsent draft");
    assert.equal(reads, 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
