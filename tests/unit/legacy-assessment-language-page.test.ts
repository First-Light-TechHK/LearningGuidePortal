import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import { getKnowledgeTestSamples } from "../../lib/knowledgeTestSamples";
import { getApplicationTestSample } from "../../services/applicationTestSample";

test("legacy sample dialogs display the effective content language while UI copy and headers keep the site locale", { timeout: 60_000 }, async () => {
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
  await mkdir("test-results/legacy-assessment-language", { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
    const headers: Array<string | undefined> = [];
    let serverLanguage: string | undefined = "en-GB";
    await page.route("http://legacy-language.test/**", async route => {
      const request = route.request();
      const url = new URL(request.url());
      const match = url.pathname.match(/^\/api\/courses\/course\/lessons\/lesson\/assessments\/(application|knowledge)$/);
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

    serverLanguage = undefined;
    await mount({ mountKey: "app-prop", locale: "zh-CN", learningLanguage: "en-GB", courseId: "course", lessonId: "lesson", lessonNumber: "01", kind: "application" });
    dialog = page.getByRole("dialog");
    await dialog.getByRole("heading", { name: appCopy.title, exact: true }).waitFor();
    const propQuestion = await dialog.locator('section[aria-labelledby="application-question-title"]').textContent();
    assert.ok(propQuestion?.includes(enApplication.paragraphs[0]!), "an explicit learningLanguage prop overrides the site-locale sample");
    assert.ok(!propQuestion?.includes(zhApplication.paragraphs[0]!));
  } finally {
    await browser.close();
  }
});
