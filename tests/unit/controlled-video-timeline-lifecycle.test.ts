import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium, expect, type Page } from "playwright/test";

type FixtureWindow = Window & { mount(key: string | null): void; frameSchedules: number; background(hidden: boolean): void };

test("the progress clock runs only for visible, advancing video and clears media-specific controls on replacement", { timeout: 55_000 }, async t => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {flushSync} from "react-dom";
      import {VideoPlayer} from "./components/video-player/VideoPlayer"; import {videoPlayerLabels} from "./components/portal/videoPlayerLabels";
      const root=createRoot(document.getElementById("root"));
      window.mount=key=>flushSync(()=>root.render(key ? <div className="la" style={{width:"800px"}}>
        <VideoPlayer sourceKey={key} src={"/"+key+".webm"} preload="auto" muted/>
      </div> : null));
    ` },
    bundle: true, write: false, outfile: "video-test.js", platform: "browser", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const browser = await chromium.launch();
  try {
    async function openPlayer() {
      const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
      await page.route("http://player-lifecycle.test/**", route => {
        if (!new URL(route.request().url()).pathname.endsWith(".webm")) {
          return route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root"></div>' });
        }
        const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = Number(range?.[1] || 0), end = Math.min(Number(range?.[2] || bytes.length - 1), bytes.length - 1);
        return route.fulfill({ status: range ? 206 : 200, body: bytes.subarray(start, end + 1), contentType: "video/webm",
          headers: { "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}) } });
      });
      await page.goto("http://player-lifecycle.test");
      for (const path of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css", "components/video-player/video-player.css"]) {
        await page.addStyleTag({ content: await readFile(path, "utf8") });
      }
      await page.evaluate(() => {
        const fixture = window as unknown as FixtureWindow;
        const schedule = window.requestAnimationFrame;
        fixture.frameSchedules = 0;
        window.requestAnimationFrame = callback => {
          fixture.frameSchedules += 1;
          return schedule.call(window, callback);
        };
        fixture.background = hidden => {
          Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
          document.dispatchEvent(new Event("visibilitychange"));
        };
      });
      await page.addScriptTag({ content: "window.__name=value=>value" });
      await page.addScriptTag({ content: bundle.outputFiles[0].text });
      await mount(page, "first");
      return page;
    }

    async function mount(page: Page, key: string) {
      await page.evaluate(key => (window as unknown as FixtureWindow).mount(key), key);
      await expect.poll(() => page.locator("video").evaluate(node => (node as HTMLVideoElement).readyState)).toBeGreaterThan(2);
    }

    async function frameCount(page: Page) {
      return page.evaluate(() => new Promise<number>(resolve => {
        const fixture = window as unknown as FixtureWindow;
        const before = fixture.frameSchedules;
        window.setTimeout(() => resolve(fixture.frameSchedules - before), 160);
      }));
    }

    await t.test("hidden toolbar, background, waiting and drag schedule no progress frames", async () => {
      const page = await openPlayer();
      try {
        const video = page.locator("video");
        const seek = page.locator(".la-video-seek");
        const toolbar = page.locator(".la-video-controls");
        await video.evaluate(async node => { const media = node as HTMLVideoElement; media.loop = true; await media.play(); });
        await page.locator(".la-video-surface").hover();
        const visible = await frameCount(page);
        const idle: Record<string, number> = {};

        await page.mouse.move(950, 700);
        await expect(toolbar).toHaveCSS("opacity", "0");
        idle.hiddenToolbar = await frameCount(page);
        await page.locator(".la-video-surface").hover();
        await page.evaluate(() => (window as unknown as FixtureWindow).background(true));
        idle.background = await frameCount(page);
        await page.evaluate(() => (window as unknown as FixtureWindow).background(false));

        await video.evaluate(media => media.dispatchEvent(new Event("waiting")));
        idle.buffering = await frameCount(page);
        await video.evaluate(media => media.dispatchEvent(new Event("playing")));
        const box = (await seek.boundingBox())!;
        await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
        await page.mouse.down();
        await expect(page.locator(".la-video-seek-container")).toHaveAttribute("data-dragging", "true");
        idle.dragging = await frameCount(page);
        await page.mouse.up();
        await expect(page.locator(".la-video-seek-container")).toHaveAttribute("data-dragging", "false");
        await expect.poll(() => frameCount(page)).toBeGreaterThan(1);

        await video.evaluate(node => (node as HTMLVideoElement).pause());
        await expect(page.locator(".la-controlled-video")).toHaveAttribute("data-playing", "false");
        idle.paused = await frameCount(page);
        assert.ok(visible > 1, `visible playback needs progress frames; got ${visible}`);
        assert.deepEqual(idle, { hiddenToolbar: 0, background: 0, buffering: 0, dragging: 0, paused: 0 });
      } finally { await page.close(); }
    });

    await t.test("a recovery preserves the seek bar and a relative seek supersedes the saved position", async () => {
      const page = await openPlayer();
      try {
        const video = page.locator("video");
        const seek = page.getByRole("slider", { name: "Seek" });
        await video.evaluate(node => {
          const media = node as HTMLVideoElement;
          let duration = 120;
          let ready = 4;
          let seeking = false;
          let error: object | null = { code: 2 };
          Object.defineProperties(media, {
            duration: { get: () => duration },
            readyState: { get: () => ready },
            seeking: { get: () => seeking },
            error: { get: () => error },
            currentTime: {
              get: () => seeking ? 0 : 40,
              set: (position: number) => { media.dataset.lastSeek = String(position); },
            },
            paused: { get: () => false },
            play: { value: async () => {} },
            load: { value: () => {
              seeking = true;
              duration = Number.NaN;
              ready = 0;
              error = null;
              queueMicrotask(() => {
                for (const event of ["emptied", "durationchange", "timeupdate"]) media.dispatchEvent(new Event(event));
                media.dataset.waitingForMetadata = "true";
              });
            } },
          });
          media.dispatchEvent(new Event("loadedmetadata"));
        });
        await expect(seek).toHaveValue("40");
        const previous = await video.elementHandle();
        await page.getByRole("button", { name: "Play", exact: true }).click();

        await expect(video).toHaveAttribute("data-waiting-for-metadata", "true");
        await expect(seek).toHaveAttribute("max", "120");
        await expect(seek).toHaveValue("40");
        await seek.press("ArrowRight");
        await expect(video).toHaveAttribute("data-last-seek", "45");

        await mount(page, "replacement");
        await previous?.evaluate(media => {
          for (const event of ["emptied", "loadedmetadata", "seeked"]) media.dispatchEvent(new Event(event));
        });
        await expect(seek).toHaveValue("0");
        assert.ok(Number(await seek.getAttribute("max")) < 120);
      } finally { await page.close(); }
    });

    await t.test("advancing playback releases a zero-second recovery target without a seeked event", async () => {
      const page = await openPlayer();
      try {
        const video = page.locator("video");
        const seek = page.getByRole("slider", { name: "Seek" });
        await video.evaluate(node => {
          const media = node as HTMLVideoElement;
          let error: object | null = { code: 2 };
          Object.defineProperties(media, {
            error: { get: () => error },
            currentTime: {
              get: () => Number(media.dataset.clock || 0),
              set: (position: number) => { media.dataset.clock = String(position); },
            },
            paused: { get: () => false },
            play: { value: async () => {} },
            load: { value: () => {
              error = null;
              media.dataset.reopened = "true";
            } },
          });
        });
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await expect(video).toHaveAttribute("data-reopened", "true");
        await video.evaluate(node => {
          (node as HTMLVideoElement).dataset.clock = "2";
          node.dispatchEvent(new Event("timeupdate"));
        });
        await expect(seek).toHaveValue("2");
      } finally { await page.close(); }
    });

    await t.test("changing the clip clears picture-in-picture without dropping native fullscreen or playback settings", async () => {
      const page = await openPlayer();
      try {
        const picture = page.locator(".la-video-controls [aria-pressed]");
        const video = page.locator("video");
        await video.evaluate(node => {
          const media = node as HTMLVideoElement;
          media.volume = 0.3;
          media.playbackRate = 1.5;
          Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: media });
          Object.defineProperty(document, "exitPictureInPicture", { configurable: true, value: async () => {
            Object.defineProperty(document, "pictureInPictureElement", { configurable: true, value: null });
          } });
          media.dispatchEvent(new Event("enterpictureinpicture"));
        });
        await expect(picture).toHaveAttribute("aria-pressed", "true");
        await page.locator(".la-video-controls > button").last().click();
        await expect.poll(() => page.evaluate(() => document.fullscreenElement?.className)).toBe("la-controlled-video");
        const previous = await video.elementHandle();
        await mount(page, "next");
        assert.equal(await previous?.evaluate(media => media.isConnected), false);
        await expect(picture).toHaveAttribute("aria-pressed", "false", { timeout: 500 });
        assert.deepEqual(await video.evaluate(node => {
          const media = node as HTMLVideoElement;
          return { volume: media.volume, rate: media.playbackRate, muted: media.muted,
            fullscreen: document.fullscreenElement === media.parentElement };
        }), { volume: 0.3, rate: 1.5, muted: true, fullscreen: true });
      } finally { await page.close(); }
    });
    for (const lifecycle of ["switch", "unmount"] as const) {
      await t.test(`PiP rejection stays inline and a late request is cleaned after ${lifecycle}`, async () => {
        const page = await openPlayer();
        try {
          const picture = page.getByRole("button", { name: "Enter picture-in-picture", exact: true });
          const video = page.locator("video");
          await video.evaluate(node => {
            const clip = node as HTMLVideoElement;
            Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, value: true });
            clip.loop = true;
            let owner: HTMLVideoElement | null = null;
            Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: () => owner });
            Object.defineProperty(document, "exitPictureInPicture", { configurable: true, value: async () => {
              const leaving = owner;
              owner = null;
              leaving?.dispatchEvent(new Event("leavepictureinpicture"));
              document.documentElement.dataset.pipCleaned = leaving === clip ? "old" : "other";
            } });
            let attempts = 0;
            Object.defineProperty(clip, "requestPictureInPicture", { configurable: true, value: () => {
              clip.dataset.pipAttempts = String(++attempts);
              if (attempts === 1) return Promise.reject(new DOMException("Policy denied PiP", "NotAllowedError"));
              return new Promise(resolve => {
                (window as unknown as { finishPicture: () => void }).finishPicture = () => {
                  owner = clip;
                  clip.dispatchEvent(new Event("enterpictureinpicture"));
                  resolve({});
                };
              });
            } });
          });
          await page.getByRole("button", { name: "Play", exact: true }).click();
          await picture.click();
          assert.equal(await video.getAttribute("data-pip-attempts"), "1");
          assert.equal(await picture.getAttribute("aria-pressed"), "false");
          await page.waitForFunction(() => document.querySelector("video")!.currentTime > .3 && !document.querySelector("video")!.paused);
          await picture.click();
          assert.equal(await video.getAttribute("data-pip-attempts"), "2");
          if (lifecycle === "switch") await mount(page, "replacement");
          else await page.evaluate(() => (window as unknown as FixtureWindow).mount(null));
          await page.evaluate(() => (window as unknown as { finishPicture: () => void }).finishPicture());
          assert.equal(await page.locator("html").getAttribute("data-pip-cleaned"), "old");
          if (lifecycle === "switch") {
            assert.equal(await picture.getAttribute("aria-pressed"), "false");
            assert.equal(await video.evaluate(node => (node as HTMLVideoElement).paused), true);
          } else {
            assert.equal(await video.count(), 0);
            assert.equal(await page.evaluate(() => document.pictureInPictureElement), null);
          }
        } finally { await page.close(); }
      });
    }

    await t.test("Chromium's native PiP returns to inline playback", async subtest => {
      const page = await openPlayer();
      try {
        const picture = page.getByRole("button", { name: "Enter picture-in-picture", exact: true });
        if (await picture.isDisabled()) {
          subtest.skip("Chromium does not advertise PiP for this environment");
          return;
        }
        await page.getByRole("button", { name: "Play", exact: true }).click();
        await picture.click();
        await expect.poll(() => page.evaluate(() => document.pictureInPictureElement?.getAttribute("src")), { timeout: 3000 }).toBe("/first.webm");
        await page.getByRole("button", { name: "Exit picture-in-picture", exact: true }).click();
        await expect.poll(() => page.evaluate(() => document.pictureInPictureElement)).toBe(null);
        await page.waitForFunction(() => document.querySelector("video")!.currentTime > .25 && !document.querySelector("video")!.paused);
      } finally { await page.close(); }
    });

  } finally { await browser.close(); }
});
