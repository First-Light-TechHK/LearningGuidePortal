import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("no-progress recovery depends on media time, even with idle network or misleading browser events", async () => {
  const { outputFiles } = await build({ entryPoints: ["lib/lessonVideoRecovery.ts"], bundle: true,
    platform: "browser", format: "iife", globalName: "recovery", write: false });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.clock.install();
    await page.setContent("<video></video>");
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.evaluate(() => {
      const media = document.querySelector("video")!;
      // Reproduce reports that cannot be forced reliably using bandwidth limits.
      for (const [key, value] of Object.entries({ currentTime: 0, paused: false, ended: false,
        readyState: HTMLMediaElement.HAVE_ENOUGH_DATA, networkState: HTMLMediaElement.NETWORK_IDLE })) {
        Object.defineProperty(media, key, { configurable: true, writable: true, value });
      }
      const api = (window as unknown as { recovery: typeof import("../../lib/lessonVideoRecovery") }).recovery;
      const stop = api.watchLessonVideo(media, action => { media.dataset.retry = String(!!action); },
        () => { media.dataset.reloads = String(Number(media.dataset.reloads || 0) + 1); });
      media.addEventListener("detach", stop);
      media.dispatchEvent(new Event("play"));
      media.currentTime = 3;
      media.dispatchEvent(new Event("timeupdate"));
    });
    const video = page.locator("video");
    const tick = async () => {
      await page.clock.fastForward(1050);
      await video.evaluate(media => {
        for (const name of ["playing", "progress", "waiting", "timeupdate"]) media.dispatchEvent(new Event(name));
      });
    };
    for (let i = 0; i < 5; i++) await tick();
    assert.equal(await video.getAttribute("data-reloads"), "1");
    for (let i = 0; i < 6; i++) await tick();
    assert.equal(await video.getAttribute("data-reloads"), "1", "same stalled position must not loop");
    assert.equal(await video.getAttribute("data-retry"), "true");
    await video.evaluate(node => {
      (node as HTMLVideoElement).currentTime = 6;
      node.dispatchEvent(new Event("timeupdate"));
    });
    assert.equal(await video.getAttribute("data-retry"), "false");
    await video.evaluate(node => {
      Object.defineProperty(node, "paused", { value: true, configurable: true });
      node.dispatchEvent(new Event("pause"));
    });
    await page.clock.fastForward(15_000);
    assert.equal(await video.getAttribute("data-reloads"), "1");
    await video.evaluate(node => {
      Object.defineProperty(node, "paused", { value: false });
      node.dispatchEvent(new Event("play"));
      node.dispatchEvent(new Event("detach"));
    });
    await page.clock.fastForward(15_000);
    assert.equal(await video.getAttribute("data-reloads"), "1");
  } finally { await browser.close(); }
});
