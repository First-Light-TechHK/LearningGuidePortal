import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { VideoSession } from "../../components/video-player/video-session";
import { LessonPlaybackPolicy } from "../../components/portal/lessonPlaybackPolicy";

function interruptedVideo() {
  let attempts = 0;
  const media = {
    paused: true, ended: false, readyState: 1, HAVE_CURRENT_DATA: 2, seeking: false,
    play: async () => {
      attempts++;
      if (attempts === 1) throw new DOMException("interrupted seek", "AbortError");
      media.paused = false;
    },
    pause: () => { media.paused = true; },
  };
  return { video: media as unknown as HTMLVideoElement, attempts: () => attempts };
}

test("a delayed pause from the last command cannot erase a new chapter request", async () => {
  const { video, attempts } = interruptedVideo();
  const intent: boolean[] = [];
  const session = new VideoSession(value => intent.push(value));
  session.attach(video);
  session.pause(video);
  await session.play(video, false, true);
  session.observePause(video);
  assert.deepEqual(intent, [true]);
  session.pause(video);
  session.resumeWhenReady(video);
  assert.equal(attempts(), 1);
  assert.deepEqual(intent, [true, false]);
});

test("replacing the owner invalidates a never-settling play, even before old cleanup", async () => {
  const session = new VideoSession(() => {});
  const a = interruptedVideo(), b = interruptedVideo();
  a.video.play = () => new Promise<void>(() => {});
  const dispose = session.attach(a.video);
  const stale = session.play(a.video);
  session.attach(b.video);
  dispose();
  const current = session.play(b.video);
  assert.equal(b.attempts(), 1);
  assert.notEqual(current, stale);
  assert.equal(await Promise.race([stale, Promise.resolve("still pending")]), false);
});

for (const result of ["resolve", "reject"] as const) {
  test(`a late play ${result} on a detached source cannot change the current play request`, async () => {
    const intent: boolean[] = [];
    const session = new VideoSession(value => intent.push(value));
    const old = interruptedVideo().video;
    const replacement = interruptedVideo().video;
    let settleOld!: () => void;
    const nativeOld = new Promise<void>((resolve, reject) => {
      settleOld = result === "resolve" ? resolve : () => reject(new DOMException("Old source", "NotAllowedError"));
    });
    old.play = () => nativeOld;
    replacement.play = () => Promise.resolve();
    session.attach(old);
    const previous = session.play(old);
    session.attach(replacement);
    const current = session.play(replacement);
    settleOld();
    assert.equal(await previous, false);
    await current;
    assert.deepEqual(intent, [true, false, true]);
    assert.equal(session.wantsPlayback(replacement), true);
  });
}

test("releasing an exhibit cannot allow playback with a trial restriction, or vice versa", () => {
  for (const reasons of [["trial", "exhibit"], ["exhibit", "trial"]] as const) {
    let pauses = 0;
    const lesson = new LessonPlaybackPolicy(() => { pauses++; });
    lesson.suspend(reasons[0]);
    lesson.suspend(reasons[1]);
    lesson.release(reasons[1]);
    assert.equal(lesson.canPlay(), false, reasons.join(" then "));
    assert.equal(pauses, 2);
  }
});

test("the access dialog cancels an interrupted seek, including when native pause emits nothing", async () => {
  const bundle = await build({
    stdin: { loader: "tsx", resolveDir: process.cwd(), contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {PreviewLessonView} from "./components/portal/PreviewLessonView";
      const lesson = {id:"l",title:"One",body:"",durationMinutes:1,contents:[
        {id:"v",title:"Point",type:"video",url:"/hold.webm",mode:"lecture",nodes:[],exhibitMode:"authored"}
      ]};
      createRoot(document.getElementById("root")).render(<PreviewLessonView locale="en-GB"
        courseId="c" courseTitle="Course" lesson={lesson} initialCompleted={false} preferredMode="video"
        outline={[{id:"l",number:"01",title:"One",href:"/l",modes:["video"]}]}
        entitled={false} tutorOnline={false} category="" description="" poster="" nextHref={null}
        trialGate={{videoLimitSeconds:8,pricingHref:"/plans",recommendations:[]}}/>);
    ` }, bundle: true, write: false, outfile: "ui.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "host", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$|^next\// }, a => ({ path: a.path, namespace: "host" }));
      b.onLoad({ filter: /.*/, namespace: "host" }, a => ({ contents:
        a.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : "export const useRouter=()=>({});export default ()=>null" }));
    } }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route("**/*", route => route.request().resourceType() === "document"
      ? route.fulfill({contentType:"text/html",body:'<div id="root"></div>'}) : route.fulfill({json:{}}));
    await page.goto("http://boundary.test");
    await page.addScriptTag({content: bundle.outputFiles.find(f => f.path.endsWith(".js"))!.text});
    const video = page.locator("video.la-lesson-video");
    await video.evaluate(node => {
      const clip = node as HTMLVideoElement;
      Object.defineProperty(clip, "readyState", {configurable:true, value:1});
      Object.defineProperty(clip, "error", {configurable:true, value:null});
      clip.play = async () => {
        clip.dataset.calls = String(Number(clip.dataset.calls || 0) + 1);
        throw new DOMException("aborted","AbortError");
      };
    });
    await page.locator("[data-reading-point]").first().click();
    assert.equal(await video.getAttribute("data-calls"), "1");
    await page.locator('header button[aria-haspopup="dialog"]').first().click();
    await page.getByRole("dialog").waitFor();
    await video.evaluate(node => {
      Object.defineProperty(node, "readyState", {configurable:true, value:4});
      node.dispatchEvent(new Event("canplay"));
      node.dispatchEvent(new Event("seeked"));
    });
    assert.equal(await video.getAttribute("data-calls"), "1");
  } finally { await browser.close(); }
});
