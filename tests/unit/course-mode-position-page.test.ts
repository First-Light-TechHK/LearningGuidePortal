import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { mkdir, readFile } from "node:fs/promises";
import { getMessages } from "../../lib/i18n/messages";

test("mode switching resumes the last visited point after backward review, with text scroll and paused video seek", { timeout: 120000 }, async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PreviewLessonView} from './components/portal/PreviewLessonView';const root=createRoot(document.getElementById('root'));window.mount=p=>{window.currentProps=p;flushSync(()=>root.render(<PreviewLessonView key={p.lesson.id} {...p}/>))};window.navigate=href=>{window.destination=href;const url=new URL(href,location.href);window.mount({...window.currentProps,lesson:window.lessons[url.searchParams.get('lessonId')],preferredMode:url.searchParams.get('viewMode'),initialContentId:url.searchParams.get('contentId')})};` },
    bundle: true, write: false, outfile: "mode-position.js", platform: "browser", jsx: "automatic", external: ["/portal/*"], loader: { ".css": "local-css", ".woff2": "dataurl" }, define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "next", setup(builder) {
      builder.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      builder.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ resolveDir: process.cwd(), loader: "tsx", contents:
        args.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
        : args.path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(href){window.navigate(href)}})"
        : args.path === "next/dynamic" ? "export default ()=>()=>null"
        : args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...p}){return <a {...p}/>}"
        : "import React from 'react';export default function Image({unoptimized,fill,...p}){return <img {...p}/>}" }));
    } }],
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  await mkdir("test-results/course-mode-position", { recursive: true });
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      const positions = { text: { lessonId: "b", contentId: "b-text-2" }, video: { lessonId: "a", contentId: "a-video-2" } };
      const modeRequests: { mode: "text" | "video"; lessonId: string }[] = [];
      let fail = true;
      await page.route("**/*", async route => {
        const url = new URL(route.request().url());
        if (url.pathname.endsWith("/learning-mode")) {
          const body = route.request().postDataJSON(); modeRequests.push(body);
          if (fail && modeRequests.length === 2) return; // simulate a request that never gets headers
          return route.fulfill({ status: fail ? 503 : 200, json: { ok: !fail, data: { courseId: "course", mode: body.mode, position: positions[body.mode as "text" | "video"] } } });
        }
        if (url.pathname.endsWith(".webm")) {
          const body = await readFile(`public${url.pathname}`), range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
          const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), body.length - 1) : body.length - 1;
          return route.fulfill({ status: range ? 206 : 200, body: body.subarray(start, end + 1), contentType: "video/webm", headers: { "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${body.length}` } : {}) } });
        }
        if (url.pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(`public${url.pathname}`), contentType: url.pathname.endsWith(".svg") ? "image/svg+xml" : "image/png" });
        if (url.pathname.startsWith("/api/")) {
          const body = route.request().postDataJSON();
          if (body?.event === "open" && (body.learningMode === "text" || body.learningMode === "video")) positions[body.learningMode as "text" | "video"] = { lessonId: body.lessonId, contentId: body.contentId };
          return route.fulfill({ json: { record: {} } });
        }
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      });
      await page.goto("http://mode-position.test");
      await page.addScriptTag({ content: "window.__name=value=>value" });
      for (const filename of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css"]) await page.addStyleTag({ content: await readFile(filename, "utf8") });
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      const lessons = Object.fromEntries(["a", "b"].map(id => [id, {
        id, title: `Lesson ${id}`, body: "", durationMinutes: 1,
        contents: ["text", "video"].flatMap(type => [1, 2, 3, 4].map(n => ({ id: `${id}-${type}-${n}`, title: `${type} ${n}`, type, mode: "lecture", nodes: [], exhibitMode: "authored", ...(type === "text"
          ? { html: Array.from({ length: 12 }, () => `<p>${id} point ${n}: ${"Reading a course point. ".repeat(25)}</p>`).join("") }
          : { url: "/portal/text-exhibits/flowers.webm", startSeconds: (n - 1) / 2 }) }))),
      }]));
      await page.evaluate(lessons => { (window as any).lessons = lessons; }, lessons);
      await page.evaluate(props => (window as any).mount(props), { locale, courseId: "course", courseTitle: "Mode progress", category: "Science", description: "", lesson: lessons.a, outline: ["a", "b"].map((id, i) => ({ id, number: `0${i + 1}`, title: `Lesson ${id}`, href: `/${locale}/account/learn/course?lessonId=${id}`, modes: ["text", "video"] })), poster: "/portal/course-study.jpg", entitled: true, initialCompleted: false, nextHref: null, studyEndpoint: "/api/study/events", preferredMode: "video", initialContentId: "a-video-1" });
      const modeSwitch = page.getByRole("combobox", { name: getMessages(locale).previewVideoDesign.learningMode });
      const modeControl = page.locator('[data-reading-outline] .lg-ant-select');
      const setMode = async (mode: "text" | "video") => {
        await modeSwitch.click();
        await page.getByRole('option', { name: mode === 'text' ? getMessages(locale).previewVideoDesign.textMode : getMessages(locale).previewVideoDesign.videoMode, exact: true }).click();
      };
      const waitForReadingPoint = async (id: string) => {
        await page.waitForFunction(pointId => {
          const point = document.querySelector(`[data-text-point-id="${pointId}"]`);
          const toolbar = document.querySelector('[data-reading-toolbar][data-visible="true"]');
          return point && toolbar && window.scrollY > 0
            && Math.abs(point.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom - 12) < 2;
        }, id);
      };
      const controlBox = (await modeControl.boundingBox())!;
      assert.ok(controlBox.width <= 120 && controlBox.height <= 24, 'mode select remains compact');
      assert.ok((await modeControl.innerText()).includes(getMessages(locale).previewVideoDesign.videoMode));
      const arrow = (await modeControl.locator('.lg-ant-select-suffix').boundingBox())!;
      const label = (await modeControl.locator('.lg-ant-select-content').boundingBox())!;
      assert.ok(arrow.x - label.x - label.width <= 10, 'arrow stays close to the selected mode');
      await page.screenshot({ path: `test-results/course-mode-position/${locale}-select-initial.png` });
      await modeSwitch.click();
      const popup = page.locator('.lg-ant-select-dropdown:visible');
      const assertOptionsFit = async () => {
        // Opening can briefly scale a mounted menu to zero before its animation starts.
        // Wait for an actionable option on each open without selecting it.
        await popup.getByRole('option').first().click({ trial: true });
        const labels = popup.locator('.lg-ant-select-item-option-content');
        assert.equal(await labels.count(), 2);
        assert.ok(await labels.evaluateAll(items => items.every(item => item.scrollWidth <= item.clientWidth)), 'mode labels fit without an ellipsis');
      };
      await assertOptionsFit();
      for (const option of await popup.locator('.lg-ant-select-item-option').all()) {
        assert.equal(await option.evaluate(element => getComputedStyle(element).fontSize), '12px');
        assert.ok((await option.boundingBox())!.height <= 25, 'options use compact rows');
      }
      await page.screenshot({ path: `test-results/course-mode-position/${locale}-select-options.png` });
      const video = page.locator("video.la-lesson-video");
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("video.la-lesson-video")!.readyState >= 2);
      await modeSwitch.focus(); await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); await page.getByRole("alert").filter({ hasText: getMessages(locale).courseLearningMode.saveError }).waitFor();
      assert.equal((await modeControl.innerText()).includes(getMessages(locale).previewVideoDesign.videoMode), true, "failed saves retain the current Lesson/mode for retry");
      if (locale === "en-GB") {
        await setMode("text");
        await page.getByRole("alert").filter({ hasText: getMessages(locale).courseLearningMode.saveError }).waitFor({ timeout: 8500 });
        assert.ok((await modeControl.innerText()).includes(getMessages(locale).previewVideoDesign.videoMode));
        assert.equal(await modeSwitch.isEnabled(), true, "a stalled mode change must release the lesson controls");
      }
      fail = false; await setMode("text");
      await page.locator('[data-lesson-id="b"] [data-text-reader]').waitFor();
      await page.waitForFunction(() => document.querySelector('[data-lesson-id="b"] [aria-current="step"]')?.textContent?.includes("text 2"));
      assert.equal(await page.evaluate(() => new URL((window as any).destination, location.href).searchParams.get("contentId")), "b-text-2");
      // The active point updates before the browser applies the reader's scheduled scroll.
      await waitForReadingPoint("b-text-2");
      assert.equal(await page.locator("[data-text-reader]").evaluate(element => element.scrollTop), 0, "desktop reading also uses page scrolling");
      assert.deepEqual(modeRequests.at(-1), { mode: "text", lessonId: "a", accessContext: "entitled" });
      await page.screenshot({ path: `test-results/course-mode-position/${locale}-text-last-position.png` });
      await modeSwitch.click();
      await popup.waitFor();
      await assertOptionsFit();
      await page.getByRole('option', { name: getMessages(locale).previewVideoDesign.videoMode, exact: true }).click();
      await page.locator('[data-lesson-id="a"] video').waitFor();
      await page.waitForFunction(() => { const media = document.querySelector<HTMLVideoElement>("video.la-lesson-video"); return media && media.readyState >= 2 && Math.abs(media.currentTime - .5) < .03; });
      assert.equal(await video.evaluate(element => (element as HTMLVideoElement).paused), true, "switching locates the chapter without autoplay");
      assert.equal(modeRequests.at(-1)?.lessonId, "b");
      positions.text = { lessonId: "a", contentId: "a-text-4" };
      await setMode("text");
      await page.waitForFunction(() => document.querySelector('[data-lesson-id="a"] [aria-current="step"]')?.textContent?.includes("text 4"));
      await waitForReadingPoint("a-text-4");
      const reviewed = page.waitForRequest(request => request.url().includes("/api/study/") && request.postDataJSON()?.contentId === "a-text-3");
      await page.getByRole("button", { name: /^1\.3 text 3/ }).click();
      await reviewed;
      await page.waitForFunction(() => document.querySelector('[aria-current="step"]')?.textContent?.includes("text 3"));
      // Point selection schedules page scrolling; let it finish before switching
      // away so the test represents the settled reading position.
      await waitForReadingPoint("a-text-3");
      await setMode("video"); await video.waitFor();
      await setMode("text");
      await page.waitForFunction(() => document.querySelector('[aria-current="step"]')?.textContent?.includes("text 3"));
      // The step updates before the reader scrolls to it. These screenshots stay inside
      // the viewport: a full-page one can resize the page to 1x1 for a moment, the text
      // reflows, and the reader saves whichever point that leaves on screen.
      await waitForReadingPoint("a-text-3");
      await page.screenshot({ path: `test-results/course-mode-position/${locale}-last-reviewed-1-3.png` });
      await setMode("video"); await video.waitFor();
      const videoReviewed = page.waitForRequest(request => request.url().includes("/api/study/") && request.postDataJSON()?.contentId === "a-video-1");
      await page.getByRole("button", { name: /^1\.1 video 1/ }).click();
      await videoReviewed; await video.evaluate(element => (element as HTMLVideoElement).pause());
      await setMode("text");
      await page.waitForFunction(() => document.querySelector('[aria-current="step"]')?.textContent?.includes("text 3"));
      await setMode("video");
      await page.waitForFunction(() => { const media = document.querySelector<HTMLVideoElement>("video.la-lesson-video"); return media && media.readyState >= 2 && media.paused && media.currentTime < .03; });
      assert.equal(await page.locator('[aria-current="step"]').textContent(), "1.1 video 1", "video review also replaces the previous later cursor");
      positions.text = { lessonId: "b", contentId: "b-text-3" };
      await page.setViewportSize({ width: 390, height: 844 });
      await setMode("text");
      await page.waitForFunction(() => document.querySelector('[data-lesson-id="b"] [aria-current="step"]')?.textContent?.includes("text 3"));
      await waitForReadingPoint("b-text-3");
      await page.screenshot({ path: `test-results/course-mode-position/${locale}-last-position-mobile.png` });
      await page.locator('[data-text-point-id="b-text-2"]').evaluate(element => {
        const toolbar = document.querySelector('[data-reading-toolbar][data-visible="true"]')!;
        window.scrollBy(0, element.getBoundingClientRect().top - toolbar.getBoundingClientRect().bottom - 12);
      });
      await page.waitForFunction(() => document.querySelector('[aria-current="step"]')?.textContent?.includes("text 2"));
      assert.equal(await page.locator('[data-text-reader]').evaluate(element => element.scrollTop), 0, "mobile point tracking uses page scrolling");
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
