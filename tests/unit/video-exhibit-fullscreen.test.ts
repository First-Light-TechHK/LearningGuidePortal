import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import { lessonMessages } from "../../messages/lesson-authoring";

test("native/fallback fullscreen retains the lesson while real image/video/model and text Exhibits open and close", { timeout: 120000 }, async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {LessonContentPlayer} from './components/portal/LessonContentPlayer';const root=createRoot(document.getElementById('root'));window.mount=p=>root.render(<LessonContentPlayer {...p}/>);` },
    bundle: true, write: false, outfile: "fullscreen-exhibit.js", platform: "browser", jsx: "automatic", loader: { ".css": "local-css" }, define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "next", setup(builder) {
      builder.onResolve({ filter: /^next\/(image|dynamic)$/ }, args => ({ path: args.path, namespace: "mock" }));
      builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ resolveDir: process.cwd(), loader: "tsx", contents: args.path === "next/dynamic"
        ? "import React from 'react';export default function dynamic(factory){const Component=React.lazy(()=>factory().then(value=>({default:value})));return props=><React.Suspense fallback={null}><Component {...props}/></React.Suspense>}"
        : "import React from 'react';export default function Image({fill,unoptimized,...p}){return <img {...p} style={{...(fill?{position:'absolute',inset:0,width:'100%',height:'100%'}:{}),...p.style}}/>}" }));
      builder.onResolve({ filter: /CoursePdfPreview$/ }, args => ({ path: args.path, namespace: "pdf" }));
      builder.onLoad({ filter: /.*/, namespace: "pdf" }, () => ({ contents: "export const CoursePdfPreview=()=>null" }));
    } }],
  });
  const browser = await chromium.launch({ args: ["--mute-audio", "--disable-audio-output", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  await mkdir("test-results/fullscreen-exhibit", { recursive: true });
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) for (const fallback of [false, true]) {
      const viewport = locale === "zh-CN" ? { width: 390, height: 844 } : { width: 1440, height: 1024 };
      const page = await browser.newPage({ viewport });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      await page.route("**/*", async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname === "/lesson.webm" || pathname === "/exhibit.webm") return route.fulfill({ body: await readFile("tests/fixtures/media/flower.webm"), contentType: "video/webm" });
        if (pathname === "/model.obj") return route.fulfill({ body: "v -1 -1 0\nv 1 -1 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 2 4\nf 2 3 4\nf 3 1 4\n", contentType: "text/plain" });
        if (pathname === "/missing") return route.fulfill({ status: 404, body: "missing" });
        if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(`public${pathname}`), contentType: pathname.endsWith(".svg") ? "image/svg+xml" : "image/jpeg" });
        return route.fulfill({ body: '<!doctype html><div id="root"></div>', contentType: "text/html" });
      });
      await page.goto("http://fullscreen-exhibit.test");
      await page.addScriptTag({ content: "window.__name=value=>value" });
      for (const file of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css", "components/video-player/video-player.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      const nodes = [
        { id: "image", type: "image", title: "Fixture image", url: "/portal/exh.jpg", triggerTime: 10 },
        { id: "video", type: "video", title: "Fixture video", url: "/exhibit.webm", triggerTime: 20 },
        { id: "model", type: "model3d", title: "Fixture model", url: "/model.obj", triggerTime: 30 },
        { id: "text", type: "text", title: "Fixture text", html: "<p>Fullscreen text Exhibit.</p>", triggerTime: 40 },
        { id: "missing", type: "image", title: "Missing image", url: "/missing", triggerTime: 50 },
      ];
      for (const node of nodes) Object.assign(node, { triggerEndTime: node.triggerTime + 1 });
      await page.evaluate(props => (window as any).mount(props), { locale, contents: [{ id: "lesson", title: "Lesson", type: "video", mode: "lecture", url: "/lesson.webm", exhibitMode: "authored", nodes }] });
      const lesson = page.locator("video.la-lesson-video"), owner = lesson.locator("..");
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("video.la-lesson-video")!.readyState >= 2);
      await owner.evaluate((element, fallback) => {
        element.setAttribute("data-fullscreen-owner", "lesson");
        if (fallback) Object.defineProperty(element, "requestFullscreen", { value: undefined, configurable: true });
      }, fallback);
      await lesson.evaluate(element => {
        const media = element as HTMLVideoElement; media.loop = true;
        let time = 0;
        Object.defineProperty(media, "currentTime", { get: () => time, set: value => { time = value; }, configurable: true });
        Object.defineProperty(media, "duration", { value: 120, configurable: true });
        media.dispatchEvent(new Event("loadedmetadata"));
      });
      const fullscreen = owner.locator(":scope > .la-video-controls").getByRole("button", { name: lessonMessages(locale).videoFullscreen, exact: true });
      const surface = owner.locator(".la-video-surface");
      await surface.hover();
      await fullscreen.click();
      await page.waitForFunction(fallback => {
        const element = document.querySelector('[data-fullscreen-owner="lesson"]');
        return fallback ? element?.classList.contains("la-video-expanded") : document.fullscreenElement === element;
      }, fallback);
      const retained = () => owner.evaluate((element, fallback) => fallback ? element.classList.contains("la-video-expanded") : document.fullscreenElement === element, fallback);
      assert.equal(await retained(), true);
      const fullscreenControls = () => fullscreen.evaluate(button => {
        const rect = button.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const controls = button.closest(".la-video-controls")!;
        const video = controls.parentElement!.querySelector("video")!;
        const frame = controls.parentElement!.getBoundingClientRect();
        const bar = controls.getBoundingClientRect();
        const picture = video.getBoundingClientRect();
        return {
          opacity: getComputedStyle(controls).opacity,
          pointer: getComputedStyle(controls).pointerEvents,
          hit: !!hit && button.contains(hit),
          inViewport: rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight,
          separate: video.getBoundingClientRect().bottom <= controls.getBoundingClientRect().top + 1,
          fillsFrame: Math.abs(frame.bottom - bar.bottom) <= 1 && Math.abs(frame.top - picture.top) <= 1 && Math.abs(picture.bottom - bar.top) <= 1,
        };
      });
      assert.deepEqual(await fullscreenControls(), { opacity: "1", pointer: "auto", hit: true, inViewport: true, separate: true, fillsFrame: true });
      const markers = owner.locator(".la-video-markers > span");
      assert.equal(await markers.count(), nodes.length);
      const marker = await markers.first().boundingBox();
      const seek = await owner.locator(".la-video-seek").boundingBox();
      assert.ok(marker && seek);
      assert.equal(marker.width, 4);
      assert.equal(marker.height, 4);
      assert.ok(Math.abs(marker.y + marker.height / 2 - seek.y - seek.height / 2) < 1);
      if (!fallback) await owner.locator(":scope > .la-video-controls").screenshot({
        path: `test-results/fullscreen-exhibit/${locale}-markers.png`,
      });
      await lesson.evaluate(element => (element as HTMLVideoElement).play());
      for (const node of nodes) {
        await lesson.evaluate((element, time) => { const media = element as HTMLVideoElement; media.currentTime = time; media.dispatchEvent(new Event("seeked")); media.dispatchEvent(new Event("timeupdate")); }, node.triggerTime);
        await owner.locator(".la-video-explore-hint").waitFor();
        if (node.id === "image") {
          await surface.hover();
          const hint = await owner.locator(".la-video-explore-hint").boundingBox();
          const toolbar = await owner.locator(":scope > .la-video-controls").boundingBox();
          assert.ok(hint && toolbar && hint.y >= 0 && hint.y + hint.height <= toolbar.y);
        }
        await owner.locator(".la-video-surface").click({ position: { x: 100, y: 30 } });
        const dialog = page.getByRole("dialog"); await dialog.waitFor();
        assert.equal(await retained(), true, `opening ${node.type} retains the fullscreen owner`);
        assert.equal(await dialog.evaluate(element => Boolean(element.closest('[data-fullscreen-owner="lesson"]'))), true);
        assert.equal(await lesson.evaluate(element => (element as HTMLVideoElement).paused), true);
        if (node.id === "image") await dialog.locator('img[alt="Fixture image"]').evaluate(image => (image as HTMLImageElement).decode());
        if (node.id === "image" || node.id === "model") {
          const zoom = dialog.getByRole("button", { name: getMessages(locale).exhibitDialog.zoomIn, exact: true });
          await page.waitForFunction(() => Array.from(document.querySelectorAll('dialog [role="group"] button')).some(button => !button.hasAttribute("disabled")));
          await zoom.click(); assert.notEqual(await dialog.locator("output").textContent(), "100%");
        }
        if (node.id === "video") {
          const exhibitVideo = dialog.locator("video");
          await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("dialog video")!.readyState >= 2);
          assert.ok((await exhibitVideo.boundingBox())!.height < 800, "lesson fullscreen sizing must not stretch the nested Exhibit video");
          await exhibitVideo.evaluate(element => (element as HTMLVideoElement).play());
          await page.waitForFunction(() => !document.querySelector<HTMLVideoElement>("dialog video")!.paused);
          assert.equal(await lesson.evaluate(element => (element as HTMLVideoElement).paused), true);
          assert.equal(await dialog.locator(".la-video-controls").getByRole("button", { name: lessonMessages(locale).videoFullscreen, exact: true }).count(), 0, "the already fullscreen Exhibit does not expose a competing fullscreen toggle");
        }
        if (node.id === "text") await dialog.getByText("Fullscreen text Exhibit.").waitFor();
        if (node.id === "missing") await dialog.getByRole("alert").waitFor();
        await page.keyboard.press("Tab");
        assert.equal(await dialog.evaluate(element => element.contains(document.activeElement)), true, "focus stays in the viewer");
        if (node.id === "model" && fallback) await page.setViewportSize({ width: 844, height: 390 });
        if (node.id === "image" || node.id === "model") await page.screenshot({ path: `test-results/fullscreen-exhibit/${locale}-${fallback ? "fallback" : "native"}-${node.id}.png`, fullPage: true });
        if (node.id === "image") await page.keyboard.press("Escape");
        else await dialog.getByRole("button", { name: node.id === "text" ? lessonMessages(locale).close : getMessages(locale).exhibitDialog.close, exact: true }).click();
        assert.equal(await dialog.count(), 0);
        assert.equal(await retained(), true, "closing the viewer keeps the lesson fullscreen");
        assert.equal(await lesson.evaluate((element, time) => (element as HTMLVideoElement).currentTime === time, node.triggerTime), true);
        if (fallback) await page.setViewportSize(viewport);
      }
      const surfaceBox = (await surface.boundingBox())!;
      await page.mouse.move(1, 1);
      await page.mouse.move(surfaceBox.x + Math.min(120, surfaceBox.width / 2), surfaceBox.y + Math.min(80, surfaceBox.height / 2));
      await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-fullscreen-owner="lesson"] > .la-video-controls')!).opacity === "1");
      assert.deepEqual(await fullscreenControls(), { opacity: "1", pointer: "auto", hit: true, inViewport: true, separate: true, fillsFrame: true }, "fullscreen controls remain visible, separate and clickable after hover");
      await fullscreen.click();
      await page.waitForFunction(fallback => {
        const element = document.querySelector('[data-fullscreen-owner="lesson"]');
        return fallback ? !element?.classList.contains("la-video-expanded") : document.fullscreenElement === null;
      }, fallback);
      assert.equal(await retained(), false, "the learner can still explicitly exit fullscreen");
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
