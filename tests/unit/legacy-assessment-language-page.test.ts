import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import { getKnowledgeTestSamples } from "../../lib/knowledgeTestSamples";
import { getApplicationTestSample } from "../../services/applicationTestSample";

test("legacy sample dialogs display the effective content language while UI copy and headers keep the site locale", { timeout: 180_000 }, async t => {
  const cwd = process.cwd();
  const bundle = await build({
    stdin: {
      contents: `import React from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { PersistedAssessmentDialog } from './components/portal/PersistedAssessmentDialog';
const root = createRoot(document.getElementById('root'));
window.mount = props => flushSync(() => root.render(<PersistedAssessmentDialog key={props.mountKey} {...props} onExit={() => root.render(null)} />));
`,
      loader: "tsx", resolveDir: cwd,
    },
    bundle: true, write: false, outfile: "legacy-language.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
    plugins: [
      { name: "next-image", setup(b) {
        b.onResolve({ filter: /^next\/image$/ }, () => ({ path: "image", namespace: "mock" }));
        b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
          contents: "import React from 'react';export default function Image(props){return <img {...props}/>}",
          loader: "tsx", resolveDir: cwd,
        }));
      } },
      { name: "mathlive", setup(b) {
        b.onResolve({ filter: /^mathlive$/ }, () => ({ path: "http://legacy-language.test/mathlive.mjs", external: true }));
      } },
    ],
  });
  t.diagnostic("Bundled the assessment dialog.");
  await mkdir("test-results/legacy-assessment-language", { recursive: true });
  const browser = await chromium.launch({ timeout: 45_000 });
  t.diagnostic("Started local Chromium.");
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
    const headers: Array<string | undefined> = [];
    let serverLanguage: string | undefined = "en-GB";
    let revisedQuiz = false;
    const writes: Array<{ knowledgeRevision: string; expectedVersion: number }> = [];
    await page.route("http://legacy-language.test/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const match = url.pathname.match(/^\/api\/courses\/course\/lessons\/lesson\/assessments\/(application|knowledge)$/);
      if (match?.[1] === "knowledge" && revisedQuiz) {
        if (request.method() === "PUT") {
          writes.push(request.postDataJSON());
          return route.fulfill({ json: { ok: true, data: { version: 2 } } });
        }
        return route.fulfill({ json: {
          ok: true, learningLanguage: "en-GB", knowledgeRevision: "current",
          definition: { knowledge: [{ id: "revised", prompt: "Revised first question", referenceAnswer: "Current reference" }], application: null },
          data: { knowledgeRevision: "previous", version: 1, completedAt: "2026-12-26T00:00:00Z",
            attempt: { kind: "knowledge", responses: [{ answer: "Previous private note", rating: "right" }], index: 0, phase: "result" } },
        } });
      }
      if (match && request.method() === "GET") {
        headers.push(request.headers()["x-learning-content-language"]);
        return route.fulfill({
          json: { ok: true, data: null, ...(serverLanguage ? { learningLanguage: serverLanguage } : {}) },
        });
      }
      if (url.pathname.startsWith("/portal/")) {
        return route.fulfill({
          body: await readFile(path.join(cwd, "public", url.pathname)),
          contentType: url.pathname.endsWith(".svg") ? "image/svg+xml" : "image/png",
        });
      }
      if (url.pathname === "/mathlive.mjs") return route.fulfill({ contentType: "application/javascript", body: "" });
      return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
    });
    await page.goto("http://legacy-language.test/");
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });

    const mount = (props: Record<string, unknown>) => page.evaluate(value =>
      (window as unknown as { mount: (props: Record<string, unknown>) => void }).mount(value), props);
    const appCopy = getMessages("zh-CN").applicationTest;
    const enApplication = getApplicationTestSample("en-GB");
    const zhApplication = getApplicationTestSample("zh-CN");

    await mount({ mountKey: "app-server", locale: "zh-CN", courseId: "course", lessonId: "lesson", lessonNumber: "01", kind: "application" });
    let dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: appCopy.title, exact: true }).waitFor();
    const serverQuestion = await dialog.locator('section[aria-labelledby="application-question-title"]').textContent();
    assert.ok(serverQuestion?.includes(enApplication.paragraphs[0]!), "the initial question uses the effective English sample");
    assert.ok(!serverQuestion?.includes(zhApplication.paragraphs[0]!), "the site-locale Chinese sample is not shown");
    assert.ok(headers.includes("zh-CN"), "assessment API headers keep the site locale");

    const knowledgeCopy = getMessages("zh-CN").knowledgeTest;
    const enKnowledge = getKnowledgeTestSamples("en-GB");
    const zhKnowledge = getKnowledgeTestSamples("zh-CN");
    await mount({ mountKey: "knowledge-server", locale: "zh-CN", courseId: "course", lessonId: "lesson", lessonNumber: "01", kind: "knowledge" });
    dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: knowledgeCopy.title, exact: true }).waitFor();
    const knowledgeQuestion = await dialog.locator("h3").textContent();
    assert.equal(knowledgeQuestion, enKnowledge[0].prompt, "legacy knowledge samples follow the effective English language");
    assert.notEqual(knowledgeQuestion, zhKnowledge[0].prompt);
    assert.ok(headers.includes("zh-CN"), "knowledge API headers keep the site locale");

    t.diagnostic("Checked the original bilingual flows.");
    revisedQuiz = true;
    await mount({ mountKey: "knowledge-revised", ownerId: "owner", locale: "zh-CN", courseId: "course", lessonId: "lesson", lessonNumber: "01", kind: "knowledge" });
    await dialog.getByRole("heading", { name: "Revised first question" }).waitFor();
    assert.doesNotMatch((await dialog.textContent()) ?? "", /Previous private note/);
    await page.waitForTimeout(3200);
    assert.deepEqual(writes, [], "opening revised questions does not overwrite the saved answer");
    const put = page.waitForRequest(request => request.method() === "PUT" && request.url().endsWith("/assessments/knowledge"));
    await dialog.getByRole("button", { name: knowledgeCopy.check, exact: true }).click();
    const saved = await put;
    assert.equal(saved.postDataJSON().knowledgeRevision, "current");
    assert.equal(saved.postDataJSON().expectedVersion, 1);
    assert.equal(saved.headers()["x-lg-expected-user"], "owner");

    t.diagnostic("Checked the revised knowledge draft and the save request.");
    serverLanguage = undefined;
    await mount({ mountKey: "app-prop", locale: "zh-CN", learningLanguage: "en-GB", courseId: "course", lessonId: "lesson", lessonNumber: "01", kind: "application" });
    dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: appCopy.title, exact: true }).waitFor();
    const propQuestion = await dialog.locator('section[aria-labelledby="application-question-title"]').textContent();
    assert.ok(propQuestion?.includes(enApplication.paragraphs[0]!), "an explicit learningLanguage prop overrides the site-locale sample");
    assert.ok(!propQuestion?.includes(zhApplication.paragraphs[0]!));

    // Only the page owner changes. Reopening the same lesson must start a fresh request.
    for (const ownerId of ["待测 + A", "待测 + B"]) {
      const read = page.waitForRequest(request => request.method() === "GET" && request.url().endsWith("/assessments/application"));
      await mount({ mountKey: "same-lesson", ownerId, locale: "zh-CN", courseId: "course", lessonId: "lesson", lessonNumber: "01", kind: "application" });
      assert.equal((await read).headers()["x-lg-expected-user"], encodeURIComponent(ownerId));
      await dialog.getByRole("heading", { name: appCopy.title, exact: true }).waitFor();
    }
  } finally {
    await browser.close();
  }
});
