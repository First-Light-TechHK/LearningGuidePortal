import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("lesson playback respects exhibit pauses and recovers a stalled connection", { timeout: 65000 }, async t => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {LessonContentPlayer} from "./components/portal/LessonContentPlayer";
      const trial = location.pathname === "/trial";
      const film = location.pathname === "/slow" ? "/slow.webm" : location.pathname === "/cut" ? "/cut.webm" : "/film.webm";
      const locale = location.pathname === "/zh" ? "zh-CN" : "en-GB";
      createRoot(document.querySelector("main")).render(<LessonContentPlayer locale={locale}
        trialGate={trial ? {pricingHref:"/buy",recommendations:[],videoLimitSeconds:2.5} : undefined}
        contents={[{id:"lesson", type:"video", mode:"lecture", title:"Lesson", url:trial?"/trial.webm":film, exhibitMode:"authored",
          nodes:[{id:"photo",type:"image",title:"Photo",triggerTime:0,url:"/photo.png"},
            {id:"second-photo",type:"image",title:"Second photo",triggerTime:0.4,url:"/photo.png"}]},
          {id:"next",type:"video",title:"Next",startSeconds:1.2,url:"/next.webm?locale="+locale,nodes:[]}]}/>);
    `, loader: "tsx" },
    bundle: true, write: false, outfile: "lesson.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css" }, define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "exclude-unrelated-previews", setup(builder) {
      builder.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "preview" }));
      builder.onLoad({ filter: /.*/, namespace: "preview" }, () => ({ contents: "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null;" }));
    } }],
  });
  let attempts = 0, nextAttempts = 0, chineseAttempts = 0, releaseTrial = false;
  let cutAttempts = 0, slowAttempts = 0;
  let cutConnection: (() => void) | undefined;
  let finishSlowResponse: (() => void) | undefined;
  let sendFirstFrame!: () => void;
  const firstFrame = new Promise<void>(resolve => { sendFirstFrame = resolve; });
  const server = createServer((req, res) => {
    const next = req.url === "/next.webm?locale=en-GB";
    const chinese = req.url === "/next.webm?locale=zh-CN";
    if (chinese && ++chineseAttempts === 1) return res.writeHead(502).end();
    if (next && ++nextAttempts === 2) return res.writeHead(502).end();
    const trial = req.url === "/trial.webm";
    const cut = req.url === "/cut.webm";
    const slow = req.url === "/slow.webm";
    if (!trial && !next && !chinese && !cut && !slow && req.url !== "/film.webm") return res.writeHead(200, { "Content-Type": "text/html" }).end("<main></main>");
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = Number(range?.[1] || 0), end = range?.[2] ? Number(range[2]) : bytes.length - 1;
    res.writeHead(range ? 206 : 200, {
      "Content-Type": "video/webm", "Accept-Ranges": "bytes", "Cache-Control": "no-store",
      "Content-Length": end - start + 1,
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}),
    });
    // Leave the first socket open without finishing the response. No error or close event.
    if (trial) {
      if (releaseTrial) return res.end(bytes.subarray(start, end + 1));
      // Include metadata but withhold the tail, including any separate range probe.
      res.flushHeaders();
      res.write(bytes.subarray(start, Math.min(end + 1, Math.floor(bytes.length / 2))));
      return;
    }
    if (next && nextAttempts === 1) return res.flushHeaders();
    if (cut && ++cutAttempts === 1) {
      res.write(bytes.subarray(start, Math.floor(bytes.length / 2)));
      cutConnection = () => res.destroy();
      return;
    }
    if (slow) {
      slowAttempts++;
      res.write(bytes.subarray(start, start + 64));
      finishSlowResponse = () => res.end(bytes.subarray(start + 64, end + 1));
      return;
    }
    if (!next && !chinese && !cut && ++attempts === 1) void firstFrame.then(() => res.write(bytes.subarray(0, Math.floor(bytes.length / 2))));
    else res.end(bytes.subarray(start, end + 1));
  });
  const browser = await chromium.launch();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors: string[] = [];
    page.on("pageerror", err => errors.push(err.message));
    const open = async (path: string) => {
      await page.goto(`http://127.0.0.1:${address.port}${path}`);
      await page.addScriptTag({ content: "window.__name=value=>value" });
      await page.addStyleTag({ content: await readFile("components/portal/lesson-authoring.css", "utf8") });
      await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
    };
    await open("/");
    const video = page.locator("video.la-lesson-video");
    const spinner = page.locator(".la-video-buffering");
    const legacyRetry = page.getByRole("button", { name: /retry playback|视频加载中断/iu });
    await video.evaluate(el => {
      const v = el as HTMLVideoElement;
      v.muted = true;
      v.playbackRate = 1.5;
      v.addEventListener("playing", () => v.dataset.positions = (v.dataset.positions || "") + "," + v.currentTime);
    });
    await t.test("closing a zero-second exhibit cancels the pending play request", async () => {
      await page.locator(".la-content-nav button").first().click();
      await page.locator('[data-video-exhibit="inline"]').getByRole("button", { name: "View exhibit", exact: true }).click();
      await page.getByRole("button", { name: "Close exhibit", exact: true }).click();
      sendFirstFrame();
      await page.waitForFunction(() => document.querySelector("video")!.readyState >= 3);
      assert.equal(await video.evaluate(v => (v as HTMLVideoElement).paused), true);
      assert.equal(await video.getAttribute("data-positions"), null);
    });
    await t.test("playback continues after an exhibit and automatically recovers a silent open socket", async () => {
      await page.locator(".la-video-surface").click();
      const prompt = page.locator('[data-video-exhibit="inline"]');
      await prompt.getByText("Second photo").waitFor();
      await prompt.getByRole("button", { name: "View exhibit", exact: true }).click();
      const exhibit = page.getByRole("dialog");
      const beforeContinue = await video.evaluate(v => (v as HTMLVideoElement).currentTime);
      assert.equal(await video.evaluate(v => (v as HTMLVideoElement).paused), true);
      assert.equal(await spinner.count(), 0);
      await exhibit.getByRole("button", { name: "Close exhibit", exact: true }).click();
      assert.equal(await video.evaluate(v => (v as HTMLVideoElement).paused), true);
      await page.locator(".la-video-controls").getByRole("button", { name: "Play", exact: true }).click();
      await page.waitForFunction(position => document.querySelector("video")!.currentTime > position + 0.05, beforeContinue);
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return v.currentTime > 0.5 && v.readyState < 3 && !v.paused;
      }, null, { timeout: 8000 });
      const stalled = await video.evaluate(v => (v as HTMLVideoElement).currentTime);
      await spinner.waitFor({ timeout: 1500 });
      assert.equal(await spinner.innerText(), "");
      await page.waitForFunction(() => document.querySelector("video")!.ended, null, { timeout: 15000 });
      assert.equal(await spinner.count(), 0);
      assert.equal(await legacyRetry.count(), 0);
      const result = await video.evaluate(v => ({
        rate: (v as HTMLVideoElement).playbackRate,
        positions: (v.getAttribute("data-positions") || "").split(",").slice(1).map(Number),
      }));
      assert.ok(attempts > 1);
      assert.equal(result.rate, 1.5);
      assert.ok(result.positions.length >= 2);
      assert.ok(result.positions.at(-1)! >= stalled - 0.1, JSON.stringify(result));
    });
    await t.test("a first-frame freeze retries automatically and returns control to Play after a 502", async () => {
      await page.locator(".la-content-nav button").last().click();
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return v.currentTime >= 1.19 && v.readyState === 0;
      });
      const controls = page.locator(".la-video-controls");
      assert.match(await controls.innerText(), /0:00 \/ 0:00/);
      await spinner.waitFor();
      assert.equal(await spinner.innerText(), "");
      assert.equal(await nextAttempts, 1);
      const play = controls.getByRole("button", { name: "Play", exact: true });
      await play.waitFor({ timeout: 10000 });
      await spinner.waitFor({ state: "hidden" });
      assert.equal(await legacyRetry.count(), 0);
      assert.equal(nextAttempts, 2, "the initial attempt and one automatic recovery exhausted this cycle");
      await play.click();
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return !v.paused && v.currentTime > 1.3 && v.readyState >= 2;
      });
      assert.equal(await legacyRetry.count(), 0);
      assert.equal(await spinner.count(), 0);
      assert.ok(nextAttempts >= 3);
    });
    await t.test("a first-frame 502 automatically resumes in Chinese without a retry overlay", async () => {
      await open("/zh");
      await page.locator(".la-content-nav button").last().click();
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return !v.paused && v.currentTime > 1.3 && v.readyState >= 2;
      });
      assert.ok(chineseAttempts >= 2);
      assert.equal(await legacyRetry.count(), 0);
      assert.equal(await spinner.count(), 0);
    });
    await t.test("a stalled tail returns control to Play and stops at the trial limit after a retry", async () => {
      await open("/trial");
      await video.evaluate(el => { (el as HTMLVideoElement).muted = true; });
      await page.locator(".la-video-surface").click();
      const play = page.locator(".la-video-controls").getByRole("button", { name: "Play", exact: true });
      await play.waitFor({ timeout: 25000 });
      await spinner.waitFor({ state: "hidden" });
      assert.equal(await legacyRetry.count(), 0);
      releaseTrial = true;
      await play.click();
      await page.locator(".la-trial-modal").waitFor();
      assert.equal(await spinner.count(), 0);
      assert.deepEqual(await video.evaluate(el => {
        const v = el as HTMLVideoElement;
        return [v.paused, v.currentTime];
      }), [true, 2.5]);
    });
    await t.test("a slow but healthy first frame shows a spinner without reloading", async () => {
      await open("/slow");
      await page.locator(".la-video-surface").click();
      await spinner.waitFor();
      assert.equal(await video.getAttribute("aria-busy"), "true");
      assert.equal(await spinner.evaluate(node => getComputedStyle(node).pointerEvents), "none");
      assert.equal(await spinner.evaluate(node => getComputedStyle(node.querySelector("svg")!).animationDuration), "0.8s");
      assert.equal(slowAttempts, 1);
      assert.ok(finishSlowResponse);
      finishSlowResponse();
      await page.waitForFunction(() => document.querySelector("video")!.currentTime > 0.3);
      assert.equal(await spinner.count(), 0);
      assert.equal(slowAttempts, 1);
    });
    await t.test("a severed media socket recovers and advances past the interrupted position", async () => {
      await open("/cut");
      await page.locator(".la-video-surface").click();
      await page.waitForFunction(() => document.querySelector("video")!.currentTime > 0.5);
      const interruptedAt = await video.evaluate(node => (node as HTMLVideoElement).currentTime);
      assert.ok(cutConnection);
      cutConnection();
      await page.waitForFunction(position => document.querySelector("video")!.currentTime > position + 1, interruptedAt, { timeout: 12000 });
      assert.ok(cutAttempts >= 2);
      assert.equal(await legacyRetry.count(), 0);
      assert.equal(await spinner.count(), 0);
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
