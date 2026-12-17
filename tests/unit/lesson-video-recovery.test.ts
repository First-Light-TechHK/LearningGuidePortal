import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("lesson playback respects exhibit pauses and recovers a stalled connection", { timeout: 80000 }, async t => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {LessonContentPlayer} from "./components/portal/LessonContentPlayer";
      const trial = location.pathname === "/trial";
      const videoExhibit = location.pathname === "/exhibit";
      window.progress = [];
      const film = videoExhibit ? "/exhibit-main.webm" : location.pathname === "/slow" ? "/slow.webm" : location.pathname === "/cut" ? "/cut.webm" : "/film.webm";
      const locale = location.pathname === "/zh" ? "zh-CN" : "en-GB";
      createRoot(document.querySelector("main")).render(<LessonContentPlayer locale={locale} onVideoProgress={p=>window.progress.push(p)}
        trialGate={trial ? {pricingHref:"/buy",recommendations:[],videoLimitSeconds:2.5} : undefined}
        contents={[{id:"lesson", type:"video", mode:"lecture", title:"Lesson", url:trial?"/trial.webm":film, exhibitMode:"authored",
          nodes:videoExhibit ? [{id:"speech",type:"video",title:"Speech excerpt",triggerTime:0.45,url:"/exhibit-video.webm"}] : [{id:"photo",type:"image",title:"Photo",triggerTime:0,triggerEndTime:0.4,url:"/photo.png"},
            {id:"second-photo",type:"image",title:"Second photo",triggerTime:0.4,triggerEndTime:5,url:"/photo.png"}]},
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
  let finishFilm: (() => void) | undefined, finishExhibit: (() => void) | undefined;
  const finishTrial: Array<() => void> = [];
  let cutAttempts = 0, slowAttempts = 0, exhibitAttempts = 0;
  let cutConnection: (() => void) | undefined;
  let finishSlowResponse: (() => void) | undefined;
  let sendFirstFrame!: () => void;
  const firstFrame = new Promise<void>(resolve => { sendFirstFrame = resolve; });
  const server = createServer((req, res) => {
    const next = req.url === "/next.webm?locale=en-GB";
    const chinese = req.url === "/next.webm?locale=zh-CN";
    if (chinese && ++chineseAttempts === 1) return res.writeHead(502).end();
    if (next && ++nextAttempts <= 2) return res.writeHead(502).end();
    const trial = req.url === "/trial.webm";
    const cut = req.url === "/cut.webm";
    const exhibit = req.url === "/exhibit-video.webm";
    const exhibitMain = req.url === "/exhibit-main.webm";
    const slow = req.url === "/slow.webm";
    if (!trial && !next && !chinese && !cut && !slow && !exhibit && !exhibitMain && req.url !== "/film.webm") return res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><main></main>");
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
      // Let the trial play its opening briefly, then withhold a contiguous interval.
      if (start >= bytes.length / 2) return res.end(bytes.subarray(start, end + 1));
      const split = Math.max(start, Math.min(end + 1, Math.floor(bytes.length / 3)));
      res.flushHeaders();
      res.write(bytes.subarray(start, split));
      finishTrial.push(() => res.end(bytes.subarray(split, end + 1)));
      return;
    }
    if (exhibit && ++exhibitAttempts === 1) {
      res.flushHeaders();
      finishExhibit = () => res.end(bytes.subarray(start, end + 1));
      return;
    }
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
    if (!next && !chinese && !cut && !exhibit && !exhibitMain && ++attempts === 1) {
      const split = Math.floor(bytes.length / 2);
      void firstFrame.then(() => res.write(bytes.subarray(start, split)));
      finishFilm = () => res.end(bytes.subarray(split, end + 1));
    } else res.end(bytes.subarray(start, end + 1));
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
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
      for (const file of ["components/portal/lesson-authoring.css", "components/video-player/video-player.css"]) {
        await page.addStyleTag({ content: await readFile(file, "utf8") });
      }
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
    const clickControl = async (name: "Play" | "Pause") => {
      const surface = page.locator(".la-video-surface");
      await surface.hover({ position: { x: 20, y: 20 } });
      const button = page.locator(".la-video-controls").getByRole("button", { name, exact: true });
      const box = await button.boundingBox();
      assert.ok(box);
      // Move the pointer into the toolbar area after a modal closes. This also
      // refreshes Chromium's hover state when the pointer has not moved.
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      assert.equal(await button.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
      }), true, "visible control receives the click");
      await button.click();
    };
    await t.test("closing a zero-second exhibit respects an explicit pause before data arrives", async () => {
      await page.locator(".la-content-nav button").first().click();
      const surface = page.locator(".la-video-surface");
      await surface.click({ position: { x: 120, y: 80 } });
      const dialog = page.getByRole("dialog");
      await dialog.waitFor();
      assert.equal(await video.evaluate(v => (v as HTMLVideoElement).paused), true);
      await dialog.getByRole("button", { name: "Close exhibit", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      // Closing the exhibit requests playback. An explicit pause must cancel it.
      await clickControl("Pause");
      sendFirstFrame();
      await page.waitForFunction(() => document.querySelector("video")!.readyState >= 3);
      assert.equal(await video.evaluate(v => (v as HTMLVideoElement).paused), true);
      assert.equal(await video.getAttribute("data-positions"), null);
    });
    await t.test("playback continues after an exhibit and automatically recovers a silent open socket", async () => {
      await clickControl("Play");
      await page.waitForFunction(() => document.querySelector("video")!.currentTime >= .55);
      // A click can observe a slightly older frame than the native pause. Expose
      // that skew without sleeping, changing the native seek or stubbing playback.
      await video.evaluate(el => {
        const media = el as HTMLVideoElement;
        const clock = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "currentTime")!;
        Object.defineProperty(media, "currentTime", {
          configurable: true, set: clock.set,
          get: () => clock.get!.call(media) - (media.paused ? 0 : .06),
        });
        media.addEventListener("pause", () => Reflect.deleteProperty(media, "currentTime"), { once: true });
      });
      await page.locator('.la-video-surface[aria-label="Click to explore more"]').click({ position: { x: 120, y: 80 } });
      const exhibit = page.getByRole("dialog");
      await exhibit.waitFor();
      assert.equal(await video.evaluate(v => (v as HTMLVideoElement).paused), true);
      assert.equal(await spinner.count(), 0);
      const pausedAt = await video.evaluate(el => {
        const media = el as HTMLVideoElement;
        media.addEventListener("seeking", () => { media.dataset.exhibitSeek = "yes"; }, { once: true });
        return media.currentTime;
      });
      await exhibit.getByRole("button", { name: "Close exhibit", exact: true }).click();
      await page.waitForFunction(position => document.querySelector("video")!.currentTime > position + 0.05, pausedAt);
      assert.equal(await video.getAttribute("data-exhibit-seek"), null, "resuming an exhibit must not seek a partial response");
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return v.currentTime > 0.5 && v.readyState < 3 && !v.paused;
      }, null, { timeout: 8000 });
      const stalled = await video.evaluate(v => (v as HTMLVideoElement).currentTime);
      await spinner.waitFor({ timeout: 1500 });
      assert.equal(await spinner.innerText(), "");
      assert.ok(finishFilm);
      finishFilm();
      await page.waitForFunction(() => document.querySelector("video")!.ended, null, { timeout: 15000 });
      assert.equal(await spinner.count(), 0);
      assert.equal(await legacyRetry.count(), 0);
      const result = await video.evaluate(v => ({
        rate: (v as HTMLVideoElement).playbackRate,
        positions: (v.getAttribute("data-positions") || "").split(",").slice(1).map(Number),
      }));
      assert.equal(result.rate, 1.5);
      assert.ok(result.positions.length >= 2);
      assert.ok(result.positions.at(-1)! >= stalled - 0.1, JSON.stringify(result));
    });
    await t.test("transient first-frame 502 responses preserve requested play and recover automatically", async () => {
      await page.locator(".la-content-nav button").last().click();
      await page.waitForFunction(() => {
        const v = document.querySelector("video")!;
        return v.readyState === 0;
      });
      const controls = page.locator(".la-video-controls");
      assert.match(await controls.innerText(), /0:00 \/ 0:00/);
      await spinner.waitFor();
      assert.equal(await spinner.innerText(), "");
      assert.ok(nextAttempts >= 1);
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
      await spinner.waitFor({ state: "hidden" });
    });
    await t.test("a buffered trial resumes automatically and still stops at the exact limit", async () => {
      await open("/trial");
      await video.evaluate(el => { (el as HTMLVideoElement).muted = true; });
      await page.locator(".la-video-surface").click();
      await spinner.waitFor({ timeout: 12000 });
      assert.ok(finishTrial.length > 0);
      assert.equal(await legacyRetry.count(), 0);
      releaseTrial = true;
      for (const finish of finishTrial) finish();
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
    await t.test("an exhibit recovers independently and late events cannot change lesson progress", async () => {
      await open("/exhibit");
      const main = page.locator("video.la-lesson-video");
      const mainElement = await main.elementHandle();
      assert.ok(mainElement);
      await mainElement.evaluate(node => {
        const media = node as HTMLVideoElement;
        media.addEventListener("pause", function recordPause(event) {
          if (!event.isTrusted) return;
          media.dataset.exhibitPauseTime = String(media.currentTime);
          media.removeEventListener("pause", recordPause);
        });
      });
      await clickControl("Play");
      await page.waitForFunction(() => document.querySelector("video")!.currentTime >= .46);
      await page.locator('.la-video-surface[aria-label="Click to explore more"]').click({ position: { x: 120, y: 80 } });
      const dialog = page.getByRole("dialog");
      const clip = dialog.locator("video");
      const oldClip = await clip.elementHandle();
      // Chromium dispatches the lesson's final timeupdate before its queued pause.
      // Include that legitimate update in the baseline, even if the dialog is already visible.
      await page.waitForFunction(node => node.hasAttribute("data-exhibit-pause-time"), mainElement);
      const pausedAt = Number(await mainElement.getAttribute("data-exhibit-pause-time"));
      const readProgress = () => page.evaluate(() =>
        (window as unknown as { progress: Array<{ contentId: string; currentTime: number }> }).progress);
      const progress = await readProgress();
      assert.equal(progress.at(-1)?.contentId, "lesson");
      assert.equal(progress.at(-1)?.currentTime, pausedAt);
      const beforeExhibit = progress.length;
      const countProgress = async () => (await readProgress()).length;
      await dialog.locator(".la-video-surface").hover({ position: { x: 20, y: 20 } });
      await dialog.getByRole("button", { name: "Play", exact: true }).click();
      await dialog.locator("video[aria-busy=true]").waitFor();
      assert.equal(await main.getAttribute("aria-busy"), null);
      assert.ok(finishExhibit);
      finishExhibit();
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("dialog video")!.currentTime > .4, null, { timeout: 10000 });
      assert.ok(exhibitAttempts >= 1);
      assert.equal(await countProgress(), beforeExhibit, "exhibit time must not emit a lesson progress event");
      await main.evaluate(node => {
        node.addEventListener("playing", () => {
          (node as HTMLVideoElement).dataset.resumedAt = String((node as HTMLVideoElement).currentTime);
        }, { once: true });
      });
      await dialog.getByRole("button", { name: "Close exhibit", exact: true }).click();
      const afterClose = await video.evaluate(node => (node as HTMLVideoElement).currentTime);
      await oldClip?.evaluate(node => {
        for (const event of ["playing", "timeupdate", "ended", "error"]) node.dispatchEvent(new Event(event));
      });
      await page.waitForFunction(position => {
        const clip = document.querySelector<HTMLVideoElement>("video.la-lesson-video")!;
        return !clip.paused && clip.currentTime > position + .3;
      }, pausedAt);
      await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("video.la-lesson-video")?.dataset.resumedAt !== undefined);
      const firstPlaying = Number(await video.getAttribute("data-resumed-at"));
      assert.ok(Math.abs(firstPlaying - pausedAt) < .15, JSON.stringify({ firstPlaying, pausedAt }));
      const resumedAt = await video.evaluate(node => (node as HTMLVideoElement).currentTime);
      assert.ok(resumedAt >= afterClose && resumedAt < afterClose + 2, JSON.stringify({ pausedAt, afterClose, resumedAt }));
      await page.waitForFunction(count => (window as unknown as { progress: unknown[] }).progress.length > count, beforeExhibit);
      const resumedProgress = (await readProgress()).slice(beforeExhibit);
      assert.ok(resumedProgress.length > 0, "resumed lesson reports progress");
      assert.ok(resumedProgress.every(item => item.contentId === "lesson" && item.currentTime >= pausedAt - .1 && item.currentTime < pausedAt + 2));
    });
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
  }
});
