import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("lesson playback respects exhibit pauses and recovers a stalled connection", { timeout: 50000 }, async t => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {LessonContentPlayer} from "./components/portal/LessonContentPlayer";
      const trial = location.pathname === "/trial";
      createRoot(document.querySelector("main")).render(<LessonContentPlayer locale="en-GB"
        trialGate={trial ? {pricingHref:"/buy",recommendations:[],videoLimitSeconds:2.5} : undefined}
        contents={[{id:"lesson", type:"video", mode:"lecture", title:"Lesson", url:trial?"/trial.webm":"/film.webm", exhibitMode:"authored",
          nodes:[{id:"photo",type:"image",title:"Photo",triggerTime:0,url:"/photo.png"}]},
          {id:"next",type:"video",title:"Next",startSeconds:1.2,url:"/next.webm",nodes:[]}]}/>);
    `, loader: "tsx" },
    bundle: true, write: false, outfile: "lesson.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css" }, define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "exclude-unrelated-previews", setup(builder) {
      builder.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "preview" }));
      builder.onLoad({ filter: /.*/, namespace: "preview" }, () => ({ contents: "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null;" }));
    } }],
  });
  let attempts = 0, nextAttempts = 0, releaseTrial = false;
  let sendFirstFrame!: () => void;
  const firstFrame = new Promise<void>(resolve => { sendFirstFrame = resolve; });
  const server = createServer((req, res) => {
    const next = req.url === "/next.webm";
    if (next && ++nextAttempts === 2) return res.writeHead(502).end();
    const trial = req.url === "/trial.webm";
    if (!trial && !next && req.url !== "/film.webm") return res.writeHead(200, { "Content-Type": "text/html" }).end("<main></main>");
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
    if (!next && ++attempts === 1) void firstFrame.then(() => res.write(bytes.subarray(0, Math.floor(bytes.length / 2))));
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
    await page.goto(`http://127.0.0.1:${address.port}/`);
    await page.addScriptTag({ content: "window.__name=value=>value" });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
    const video = page.locator("video.la-lesson-video");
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
    await t.test("a silent open socket recovers at the same position and speed after manual play", async () => {
      await page.locator(".la-video-surface").click();
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return v.currentTime > 0.5 && v.readyState < 3 && !v.paused;
      }, null, { timeout: 8000 });
      const stalled = await video.evaluate(v => (v as HTMLVideoElement).currentTime);
      await page.waitForFunction(() => document.querySelector("video")!.ended, null, { timeout: 15000 });
      const result = await video.evaluate(v => ({
        rate: (v as HTMLVideoElement).playbackRate,
        positions: (v.getAttribute("data-positions") || "").split(",").slice(1).map(Number),
      }));
      assert.ok(attempts > 1);
      assert.equal(result.rate, 1.5);
      assert.ok(result.positions.length >= 2);
      assert.ok(result.positions.slice(1).every(time => time >= stalled - 0.1), JSON.stringify(result));
    });
    await t.test("the first frame can be retried after silence and a real HTTP failure", async () => {
      await page.locator(".la-content-nav button").last().click();
      const retry = page.getByRole("button", { name: /retry playback/i });
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return v.currentTime >= 1.19 && v.readyState === 0;
      });
      await retry.waitFor({ timeout: 10000 });
      assert.equal(nextAttempts, 1, "a slow start must not be restarted automatically");
      await retry.click();
      await page.waitForFunction(() => document.querySelector("video")!.error !== null);
      assert.equal(nextAttempts, 2);
      await retry.click();
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return !v.paused && v.currentTime > 1.3 && v.readyState >= 2;
      });
      assert.equal(await retry.count(), 0);
      assert.equal(nextAttempts, 3);
    });
    await t.test("a stalled tail range offers recovery even if the browser reports playing", async () => {
      await page.goto(`http://127.0.0.1:${address.port}/trial`);
      await page.addScriptTag({ content: "window.__name=value=>value" });
      await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text });
      await video.evaluate(el => { (el as HTMLVideoElement).muted = true; });
      await page.locator(".la-video-surface").click();
      const retry = page.getByRole("button", { name: /retry playback/i });
      await retry.waitFor({ timeout: 16000 });
      releaseTrial = true;
      await retry.click();
      await page.locator(".la-trial-modal").waitFor();
      assert.deepEqual(await video.evaluate(el => {
        const v = el as HTMLVideoElement;
        return [v.paused, v.currentTime];
      }), [true, 2.5]);
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
