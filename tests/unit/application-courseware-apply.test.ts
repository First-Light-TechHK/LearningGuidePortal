import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import { chromium, expect } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import type { CoursewareReference } from "../../contracts/courseware";

test("Assessment keeps the original experiment until the learner applies a validated suggestion", async () => {
  const html = await readFile(new URL("../fixtures/courseware/slider.html", import.meta.url), "utf8");
  const manifest = JSON.parse(html.match(/<script id="courseware-manifest" type="application\/json">([\s\S]*?)<\/script>/)![1]);
  const reference: CoursewareReference = {
    id: "lesson-reference", releaseId: "release", versionId: "v1", coursewareId: "slider",
    scope: "lesson", label: "V1", recommend: true, guide: "Observe", inputs: { initialSharks: 30 }, manifest,
  };
  const bundle = await build({
    stdin: {
      contents: 'import { createRoot } from "react-dom/client"; import { ApplicationTutor } from "./components/portal/ApplicationTutor";' +
        'createRoot(document.getElementById("root")).render(<ApplicationTutor ownerId="student" courseId="course" lessonId="lesson" endpoint="/tutor" evaluationId="e1" locale="en-GB"/>);',
      loader: "tsx", resolveDir: process.cwd(),
    },
    bundle: true, write: false, outdir: "test-output", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    const owners: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
      const url = new URL(route.request().url());
      if (url.origin !== "http://localhost") return route.abort();
      if (url.pathname === "/") return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      if (url.pathname === "/api/ai-tutor/feedback") return route.fulfill({ json: { enabled: false } });
      if (url.pathname === "/api/courseware/files/fixture/index.html") return route.fulfill({contentType: "text/html", body: html});
      owners.push(route.request().headers()["x-lg-expected-user"]);
      if (url.pathname === "/api/courseware") return route.fulfill({ json: { url: "/api/courseware/files/fixture/index.html" } });
      if (url.pathname !== "/tutor") return route.abort();
      return route.fulfill({ json: { ok: true, data: { version: 2, finished: true, turns: [
        { message: "", text: "First experiment", courseware: { instanceId: "current", reference, initialInputs: reference.inputs } },
        { message: "Compare", text: "Try 55 sharks", suggestion: { instanceId: "current", inputs: { initialSharks: 55 } } },
        { message: "Other", text: "Another experiment", suggestion: { instanceId: "absent", inputs: { initialSharks: 90 } } },
      ] } } });
    });
    await page.goto("http://localhost/");
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text });
    const copy = getMessages("en-GB").courseware;
    const apply = page.getByRole("button", { name: copy.apply, exact: true });
    await expect(apply).toHaveCount(1);
    await page.getByRole("button", { name: copy.open, exact: true }).click();
    const slider = page.frameLocator("iframe").locator("#sharks");
    await expect(slider).toHaveValue("30");
    await apply.click();
    await expect(slider).toHaveValue("55");
    assert.deepEqual(owners, ["student", "student"]);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
