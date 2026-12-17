import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium, type Page } from "playwright";

test("a Lesson video session keeps its controls and isolates playback across segments", { timeout: 60_000 }, async t => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React, { useState } from "react";
      import {createRoot} from "react-dom/client";
      import {LessonContentPlayer} from "./components/portal/LessonContentPlayer";
      const mode = new URLSearchParams(location.search).get("mode");
      const tail = mode.startsWith("tail");
      const lastTime = tail ? 5.059 : 0.3;
      const interruptTail = mode === "tail-interrupt" || mode === "tail-window";
      const finalTail = [{id:"final",type:"exercise",title:"Final exercise",triggerTime:5.059,url:"/art.png"}];
      const segments = [
        {id:"a", type:"video", title:"First", mode:tail && !interruptTail ? "interactive" : "lecture", exhibitMode:"authored", url:"/a.webm",
          videoSegment:{id:"A", index:0, offsetSeconds:0, durationSeconds:5.059}, nodes:[
            {id:"first",type:tail && !interruptTail ? "exercise" : "image",title:"First exhibit",triggerTime:interruptTail ? 4 : lastTime,triggerEndTime:interruptTail ? 5.059 : tail ? undefined : 0.8,url:"/art.png"},
            {id:"second",type:tail && !interruptTail ? "exercise" : "image",title:"Second exhibit",triggerTime:interruptTail ? 4 : lastTime,triggerEndTime:interruptTail ? 5.059 : tail ? undefined : 1.5,url:"/art.png"}
          ]},
        {id:"b", type:"video", title:"Second", mode:tail && !interruptTail ? "interactive" : "lecture", exhibitMode:"authored", url:mode==="retry-switch"?"/stalled.webm":mode==="pending"?"/pending.webm":"/b.webm",
          videoSegment:{id:"B", index:1, offsetSeconds:5.059, durationSeconds:5.059}, nodes:tail ? finalTail : []},
      ];
      function Fixture() {
        const [selected,setSelected]=useState("a");
        const [navigation,setNavigation]=useState(undefined);
        const [replacement,setReplacement]=useState(false);
        const contents = mode==="legacy"
          ? segments.map((clip,index)=>({...clip,videoSegment:undefined,url:"/a.webm",startSeconds:index?1.5:undefined}))
          : replacement ? segments.map((clip,index)=>index===1?{...clip,url:"/replacement.webm"}:clip) : segments;
        const request = (id) => {setSelected(id);setNavigation(old=>({id,request:(old?.request||0)+1}));};
        window.replaceSource=()=>setReplacement(true);
        window.events ||= [];
        return <LessonContentPlayer locale="en-GB" contents={contents} selectedContentId={selected}
          onContentChange={setSelected} videoNavigationRequest={navigation}
          trialGate={mode==="trial"||mode==="tail-trial"?{videoLimitSeconds:tail?5.059:7.559,pricingHref:"/subscribe",recommendations:[]}:undefined}
          onVideoProgress={progress=>window.events.push(["progress",progress])}
          onVideoEnded={progress=>{window.events.push(["ended", progress]);if(progress.contentId==="a"){request("b");return true;}}}/>;
      }
      createRoot(document.querySelector("main")).render(<Fixture/>);
    ` },
    bundle: true, write: false, outfile: "lesson-session.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css" }, define: { "process.env": "{}", "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "exclude-unrelated-previews", setup(builder) {
      builder.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "preview" }));
      builder.onLoad({ filter: /.*/, namespace: "preview" }, () => ({ contents: "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null;" }));
    } }],
  });
  const browser = await chromium.launch();
  const base = "http://lesson-session.test";
  const video = (page: Page) => page.locator("video.la-lesson-video");
  const control = (page: Page) => page.locator(".la-video-controls > button").first();
  const fullname = (page: Page) => page.locator(".la-video-controls > button").last();
  const prompt = (page: Page) => page.locator('[data-video-exhibit="inline"]');
  const readEnds = (page: Page) => page.evaluate(() => (
    window as unknown as { events: Array<[string, { contentId: string }]> }
  ).events.filter(([event]) => event === "ended").map(([, progress]) => progress.contentId));
  const fullscreenButtonReady = async (page: Page) => { await page.locator(".la-video-surface").hover(); };
  let stalledRequests = 0;
  let releaseStalled = () => {};
  const stalled = new Promise<void>(resolve => { releaseStalled = resolve; });
  let releasePending = () => {};
  const pending = new Promise<void>(resolve => { releasePending = resolve; });

  async function open(mode: string) {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ contentType: "text/html", body: "<!doctype html><main></main>" });
      if (path === "/pending.webm") await pending;
      if (path === "/stalled.webm") { stalledRequests += 1; await stalled; }
      if (!path.endsWith(".webm")) return route.fulfill({ status: 404 });
      const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(range?.[1] || 0), end = range?.[2] ? Number(range[2]) : bytes.length - 1;
      return route.fulfill({
        status: range ? 206 : 200, contentType: "video/webm", body: bytes.subarray(start, end + 1),
        headers: { "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${bytes.length}` } : {}) },
      });
    });
    await page.goto(`${base}/?mode=${mode}`);
    await page.addScriptTag({ content: "window.__name=value=>value" });
    await page.addStyleTag({ content: await readFile("components/portal/lesson-authoring.css", "utf8") });
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text });
    return page;
  }

  async function approachEnd(page: Page) {
    await video(page).evaluate(media => {
      const clip = media as HTMLVideoElement;
      clip.currentTime = 4.85;
      void clip.play();
    });
  }

  async function playToEnd(page: Page, source: string) {
    const ended = page.locator(`video[src="${source}"]`).evaluate(media => new Promise<void>(resolve => {
      media.addEventListener("ended", () => resolve(), { once: true });
    }));
    await approachEnd(page);
    await ended;
  }

  try {
    await t.test("an interrupted chapter request cannot wait forever for a missing seek event", async () => {
      const page = await open("interrupted");
      try {
        await page.clock.install();
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        await video(page).evaluate(node => {
          const clip = node as HTMLVideoElement;
          Object.defineProperty(clip, "readyState", { configurable: true, value: 1 });
          clip.play = async () => { throw new DOMException("Seek interrupted", "AbortError"); };
        });
        await page.locator(".la-content-nav button").first().click();
        await page.clock.fastForward(1000);
        const spinner = page.locator(".la-video-buffering");
        assert.equal(await spinner.count(), 1, "paused native media still has a pending play request");
        await page.locator(".la-video-surface").click({ position: { x: 24, y: 24 } });
        await page.clock.fastForward(11000);
        assert.equal(await spinner.count(), 0, "explicit pause cancels the unresolved request");
        assert.equal(await control(page).getAttribute("aria-label"), "Play");
      } finally { await page.close(); }
    });

    await t.test("a manual replay takes priority over the last automatic segment change", async () => {
      const page = await open("replay-after-advance");
      try {
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        await playToEnd(page, "/a.webm");
        await page.waitForFunction(() => document.querySelector("video")?.getAttribute("src") === "/b.webm");
        await video(page).evaluate(media => {
          const clip = media as HTMLVideoElement;
          clip.pause();
          clip.currentTime = 3;
        });
        await page.locator(".la-content-nav button").nth(1).click();
        await page.waitForFunction(() => {
          const clip = document.querySelector("video");
          return clip && !clip.paused && clip.currentTime > 0 && clip.currentTime < 2;
        });
      } finally { await page.close(); }
    });

    await t.test("same-time exhibits at the exact end delay transition and final completion", async () => {
      const page = await open("tail");
      try {
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        await approachEnd(page);
        const dialog = page.getByRole("dialog");
        await dialog.getByText("First exhibit").first().waitFor();
        assert.deepEqual(await readEnds(page), []);
        await dialog.getByRole("button", { name: "Continue", exact: true }).click();
        await dialog.getByText("Second exhibit").first().waitFor();
        assert.deepEqual(await readEnds(page), []);
        await dialog.getByRole("button", { name: "Continue", exact: true }).click();
        await page.locator('video[src="/b.webm"]').waitFor();
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        assert.deepEqual(await readEnds(page), ["a"]);
        await approachEnd(page);
        await dialog.getByText("Final exercise").first().waitFor();
        assert.deepEqual(await readEnds(page), ["a"]);
        await dialog.getByRole("button", { name: "Continue", exact: true }).click();
        await page.waitForFunction(() => (window as unknown as { events: Array<[string, { contentId: string }]> }).events
          .some(([event, progress]) => event === "ended" && progress.contentId === "b"));
        assert.deepEqual(await readEnds(page), ["a", "b"]);
      } finally { await page.close(); }
    });

    for (const interruption of ["replay", "another segment"]) {
      await t.test(`user chooses ${interruption} before the tail window ends`, async () => {
        const page = await open("tail-interrupt");
        try {
          await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
          await video(page).evaluate(media => { const clip = media as HTMLVideoElement; clip.pause(); clip.currentTime = 4.2; });
          await page.waitForFunction(() => { const clip = document.querySelector("video"); return !!clip && !clip.seeking && clip.currentTime >= 4.2; });
          assert.equal(await page.locator(".la-video-surface").getAttribute("aria-label"), "Click to explore more");
          await video(page).evaluate(media => { void (media as HTMLVideoElement).play(); });
          if (interruption === "replay") {
            await video(page).evaluate(media => { (media as HTMLVideoElement).currentTime = 0; });
          } else {
            await page.getByRole("button", { name: "2 Second" }).click();
          }
          await page.waitForFunction(() => {
            const clip = document.querySelector("video");
            return clip && !clip.paused && clip.currentTime < 4;
          });
          await video(page).evaluate(media => (media as HTMLVideoElement).pause());
          assert.deepEqual(await readEnds(page), []);
          assert.notEqual(await page.locator(".la-video-surface").getAttribute("aria-label"), "Click to explore more");
          assert.equal(await prompt(page).count(), 0);
          assert.equal(await video(page).getAttribute("src"), interruption === "replay" ? "/a.webm" : "/b.webm");
        } finally { await page.close(); }
      });
    }

    await t.test("ordinary exhibits at the end do not block the next segment", async () => {
      const page = await open("tail-window");
      try {
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        await video(page).evaluate(media => { const clip = media as HTMLVideoElement; clip.currentTime = 4.2; });
        await page.waitForFunction(() => { const clip = document.querySelector("video"); return !!clip && !clip.seeking && clip.currentTime >= 4.2; });
        assert.equal(await page.locator(".la-video-surface").getAttribute("aria-label"), "Click to explore more");
        await video(page).evaluate(media => { void (media as HTMLVideoElement).play(); });
        await page.waitForFunction(() => document.querySelector("video")?.getAttribute("src") === "/b.webm");
        assert.deepEqual(await readEnds(page), ["a"]);
        assert.equal(await page.getByRole("dialog").count(), 0);
      } finally { await page.close(); }
    });

    await t.test("a trial cutoff exactly at the end takes priority over tail exhibits and switching segments", async () => {
      const page = await open("tail-trial");
      try {
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        await approachEnd(page);
        await page.getByRole("dialog").waitFor();
        assert.equal(await prompt(page).count(), 0);
        assert.deepEqual(await readEnds(page), []);
        assert.equal(await video(page).getAttribute("src"), "/a.webm");
      } finally { await page.close(); }
    });

    for (const presentation of ["native", "fallback"]) {
      await t.test(`automatic segment changes preserve ${presentation} fullscreen and playback settings`, async () => {
        const page = await open("trial");
        try {
          await page.locator(".la-controlled-video").evaluate((container, fallback) => {
            container.setAttribute("data-test-fullscreen-owner", "lesson");
            if (fallback) Object.defineProperty(container, "requestFullscreen", { value: undefined });
          }, presentation === "fallback");
          await video(page).evaluate(media => {
            const clip = media as HTMLVideoElement;
            clip.muted = true;
            clip.volume = 0.3;
            clip.playbackRate = 2;
          });
          await fullname(page).click();
          await page.waitForFunction(fallback => {
            const container = document.querySelector(".la-controlled-video");
            return fallback ? container?.classList.contains("la-video-expanded") : document.fullscreenElement === container;
          }, presentation === "fallback");
          await control(page).click();
          await video(page).evaluate(media => { (media as HTMLVideoElement).currentTime = 4.8; });
          await page.waitForFunction(() => {
            const clip = document.querySelector<HTMLVideoElement>("video");
            return clip?.getAttribute("src") === "/b.webm" && clip.currentTime > .05 && !clip.paused;
          });
          const state = await video(page).evaluate((media, fallback) => {
            const clip = media as HTMLVideoElement;
            const owner = clip.closest('[data-test-fullscreen-owner="lesson"]');
            return { muted: clip.muted, volume: clip.volume, rate: clip.playbackRate,
              fullscreen: !!owner && (fallback ? owner.classList.contains("la-video-expanded") : document.fullscreenElement === owner) };
          }, presentation === "fallback");
          assert.deepEqual(state, { muted: true, volume: 0.3, rate: 2, fullscreen: true });
          await page.getByRole("dialog").waitFor();
          assert.deepEqual(await video(page).evaluate(media => {
            const clip = media as HTMLVideoElement;
            return [clip.currentTime, clip.paused, !!document.fullscreenElement, !!clip.closest(".la-video-expanded")];
          }), [2.5, true, false, false]);
        } finally { await page.close(); }
      });
    }

    await t.test("a rejected fullscreen request cannot expand the player after the trial gate opens", async () => {
      const page = await open("trial");
      try {
        await page.getByRole("button", { name: "2 Second" }).click();
        await page.waitForFunction(() => {
          const clip = document.querySelector<HTMLVideoElement>("video");
          return clip?.getAttribute("src") === "/b.webm" && !clip.paused && clip.readyState >= 2;
        });
        await page.locator(".la-controlled-video").evaluate(container => {
          Object.defineProperty(container, "requestFullscreen", { value: () => new Promise<void>((_, reject) => {
            (window as unknown as { rejectFullscreen: () => void }).rejectFullscreen = () => reject(new DOMException("Fullscreen was denied", "NotAllowedError"));
          }) });
        });
        await fullscreenButtonReady(page);
        await fullname(page).click();
        await video(page).evaluate(media => { (media as HTMLVideoElement).currentTime = 2.5; });
        await page.getByRole("dialog").waitFor();
        await page.evaluate(async () => {
          (window as unknown as { rejectFullscreen: () => void }).rejectFullscreen();
          await new Promise(resolve => requestAnimationFrame(resolve));
        });
        assert.equal(await page.locator(".la-video-expanded").count(), 0);
      } finally { await page.close(); }
    });

    await t.test("legacy points on the same URL seek within the current native video", async () => {
      const page = await open("legacy");
      try {
        await video(page).evaluate(media => { media.setAttribute("data-test-current-media", "yes"); });
        await page.getByRole("button", { name: "2 Second" }).click();
        await page.waitForFunction(() => {
          const clip = document.querySelector<HTMLVideoElement>("video");
          return clip?.getAttribute("data-bookmark-content-id") === "b" && clip.currentTime >= 1.5 && !clip.paused;
        });
        assert.equal(await video(page).getAttribute("data-test-current-media"), "yes");
      } finally { await page.close(); }
    });

    await t.test("pausing a loading segment cancels pending play and stale media events", async () => {
      const page = await open("pending");
      try {
        const previous = await video(page).elementHandle();
        await page.getByRole("button", { name: "2 Second" }).click();
        await page.waitForFunction(() => {
          const clip = document.querySelector<HTMLVideoElement>("video");
          return clip?.getAttribute("src") === "/pending.webm" && !clip.paused;
        });
        await page.locator(".la-video-surface").click();
        await previous?.evaluate(media => {
          for (const type of ["play", "timeupdate", "ended"]) media.dispatchEvent(new Event(type));
        });
        releasePending();
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        assert.deepEqual(await video(page).evaluate(media => {
          const clip = media as HTMLVideoElement;
          return [clip.getAttribute("src"), clip.currentTime, clip.paused];
        }), ["/pending.webm", 0, true]);
        await page.evaluate(() => (window as unknown as { replaceSource: () => void }).replaceSource());
        await page.waitForFunction(() => document.querySelector("video")?.getAttribute("src") === "/replacement.webm");
        assert.equal(await video(page).evaluate(media => (media as HTMLVideoElement).paused), true);
      } finally { releasePending(); await page.close(); }
    });

    await t.test("retry and late events from a replaced source cannot resume the new media", async () => {
      const page = await open("retry-switch");
      try {
        await page.getByRole("button", { name: "2 Second" }).click();
        const oldMedia = await video(page).elementHandle();
        const spinner = page.locator(".la-video-buffering");
        await spinner.waitFor();
        assert.equal(stalledRequests, 1);
        const surface = page.locator(".la-video-surface");
        await surface.click();
        await spinner.waitFor({ state: "hidden" });
        assert.equal(await video(page).evaluate(media => (media as HTMLVideoElement).paused), true);
        await surface.click();
        await spinner.waitFor();
        await page.clock.install();
        await page.clock.fastForward(12000);
        assert.equal(stalledRequests, 1, "the active request can still deliver data");
        await page.evaluate(() => (window as unknown as { replaceSource: () => void }).replaceSource());
        await page.waitForFunction(() => {
          const clip = document.querySelector<HTMLVideoElement>("video");
          return clip?.getAttribute("src") === "/replacement.webm" && clip.readyState >= 2;
        });
        releaseStalled();
        await oldMedia?.evaluate(media => {
          for (const type of ["loadedmetadata", "playing", "timeupdate", "ended"]) media.dispatchEvent(new Event(type));
        });
        assert.deepEqual(await video(page).evaluate(media => {
          const clip = media as HTMLVideoElement;
          return [clip.getAttribute("src"), clip.currentTime, clip.paused];
        }), ["/replacement.webm", 0, true]);
        assert.equal(await spinner.count(), 0);
        const reportedEvents = await page.evaluate(() => (window as unknown as { events: Array<[string, { contentId: string }]> }).events);
        assert.equal(reportedEvents.some(([event]) => event === "ended"), false);
      } finally { releaseStalled(); await page.close(); }
    });

    await t.test("overlapping exhibit windows follow author order and reappear on backward seek", async () => {
      const page = await open("exhibits");
      try {
        await page.waitForFunction(() => (document.querySelector("video")?.readyState || 0) >= 2);
        const surface = page.locator('.la-video-surface[aria-label="Click to explore more"]');
        const seek = async (time: number) => {
          await video(page).evaluate((media, position) => { const clip = media as HTMLVideoElement; clip.pause(); clip.currentTime = position; }, time);
          await page.waitForFunction(position => { const clip = document.querySelector("video"); return !!clip && !clip.seeking && Math.abs(clip.currentTime - position) < .02; }, time);
        };
        await seek(.4);
        await surface.click({ position: { x: 20, y: 20 } });
        const modal = page.getByRole("dialog");
        await modal.getByText("First exhibit").first().waitFor();
        await modal.getByRole("button", { name: "Close exhibit", exact: true }).click();
        await seek(.9);
        await surface.click({ position: { x: 20, y: 20 } });
        await modal.getByText("Second exhibit").first().waitFor();
        await modal.getByRole("button", { name: "Close exhibit", exact: true }).click();
        await seek(.4);
        await surface.click({ position: { x: 20, y: 20 } });
        await modal.getByText("First exhibit").first().waitFor();
        await modal.getByRole("button", { name: "Close exhibit", exact: true }).click();
      } finally { await page.close(); }
    });
  } finally { await browser.close(); }
});
