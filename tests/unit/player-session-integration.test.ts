import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("language switches replace the playback session, signature refreshes retain it and completion uses the full timeline", { timeout: 90_000 }, async () => {
  const bytes = await readFile("tests/fixtures/media/flower.webm");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { flushSync } from "react-dom";
      import { PreviewLessonView } from "./components/portal/PreviewLessonView";
      const root = createRoot(document.getElementById("root"));
      const tutor = Promise.withResolvers();
      const extras = Promise.withResolvers();
      const nextTutor = Promise.withResolvers();
      const nextExtras = Promise.withResolvers();
      // Published metadata only. Do not load a package or run an experiment.
      const refs = [{ id: "published", releaseId: "v1", manifest: { title: "Activity" } }];
      window.finishExtras = () => { tutor.resolve(true); extras.resolve(refs); };
      window.finishRefresh = () => { nextTutor.resolve(true); nextExtras.resolve(refs); };
      window.mount = (locale, signature) => {
        const clips = ["a", "b"].map((id, index) => ({
          id, type: "video", title: id, mode: "lecture", exhibitMode: "authored", nodes: [],
          url: "/" + locale + "/" + id + ".webm?X-Amz-Signature=" + signature,
          videoSegment: { id, index, offsetSeconds: 5 * index, durationSeconds: 5 }
        }));
        const lesson = { id: "l", title: "Lesson", durationMinutes: 1, body: "",
          contents: [clips[0], { ...clips[0], id: "a-tail", startSeconds: 5 }, clips[1],
            { ...clips[1], id: "b-zero", startSeconds: 0 }] };
        flushSync(() => root.render(<PreviewLessonView locale={locale} courseId="course"
          courseTitle="Course" lesson={lesson} outline={[{id:"l",number:"01",title:"Lesson",href:"/l",modes:["video"]}]}
          entitled tutorOnline={signature === "old" ? tutor.promise : signature === "renewed" ? nextTutor.promise : false}
          courseware={signature === "old" ? extras.promise : signature === "renewed" ? nextExtras.promise : []} initialCompleted={false} preferredMode="video"
          category="" description="" poster="" nextHref={null} studyEndpoint="/api/study/events" />));
      };` },
    bundle: true, write: false, outfile: "player.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "host", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$|^next\// }, args => ({ path: args.path, namespace: "host" }));
      b.onLoad({ filter: /.*/, namespace: "host" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        args.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : args.path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(){}})"
          : args.path === "next/dynamic" ? "export default ()=>()=>null"
          : "import React from 'react';export default function Component({prefetch,unoptimized,fill,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12_000);
    const errors: string[] = [], completions: Array<{contentLanguage:string;contentId:string;seconds:number}> = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", route => {
      const request = route.request(), pathname = new URL(request.url()).pathname;
      if (pathname.endsWith(".webm")) {
        const range = request.headers().range?.match(/^bytes=(\d+)-(\d*)$/);
        const start = Number(range?.[1] || 0), end = Math.min(Number(range?.[2] || bytes.length - 1), bytes.length - 1);
        return route.fulfill({ status: range ? 206 : 200, body: bytes.subarray(start, end + 1), contentType: "video/webm",
          headers: { "Accept-Ranges":"bytes", ...(range ? { "Content-Range": "bytes " + start + "-" + end + "/" + bytes.length } : {}) } });
      }
      if (pathname.startsWith("/api/")) {
        const data = request.postDataJSON();
        if (data?.event === "complete") completions.push(data);
        return route.fulfill({json:{ ok:true, data:{} }});
      }
      return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    });
    await page.goto("http://session.test");
    await page.addScriptTag({content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text});
    const mount = async (locale: string, signature: string) => {
      await page.evaluate(([lang, sig]) => (window as unknown as {mount(lang:string,sig:string):void}).mount(lang, sig), [locale, signature]);
      await page.waitForFunction(lang => {
        const video = document.querySelector<HTMLVideoElement>("video.la-lesson-video");
        return video && video.readyState >= 2 && video.src.includes("/" + lang + "/a.webm");
      }, locale);
    };
    await mount("en-GB", "old");
    const video = page.locator("video.la-lesson-video");
    const old = await video.elementHandle();
    await video.evaluate(node => { (node as HTMLVideoElement).currentTime = 2; });
    await video.evaluate(async node => {
      const media = node as HTMLVideoElement;
      media.muted = true;
      await media.play();
    });
    await page.evaluate(() => (window as unknown as { finishExtras(): void }).finishExtras());
    await page.locator("[data-reading-tools] button[aria-expanded]").waitFor({ state: "attached" });
    await page.waitForFunction(() => (document.querySelector("video.la-lesson-video") as HTMLVideoElement).currentTime > 2.1);
    assert.ok(await old!.evaluate(node => node.isConnected && !(node as HTMLVideoElement).paused));
    await video.evaluate(node => {
      const media = node as HTMLVideoElement;
      media.pause();
      media.currentTime = 2;
    });
    const tutorButton = await page.locator("[data-reading-tools] button[aria-expanded]").elementHandle();
    const activity = await page.locator('section[aria-label="Activity"]').elementHandle();
    await mount("en-GB", "renewed");
    assert.ok(await tutorButton!.evaluate(node => node.isConnected), "a refresh must retain Tutor until the status arrives");
    assert.ok(await activity!.evaluate(node => node.isConnected), "a refresh must preserve the mounted activity");
    assert.equal(await old!.evaluate(node => node.isConnected && (node as HTMLVideoElement).currentTime), 2);
    await mount("zh-CN", "new");
    await page.evaluate(() => (window as unknown as { finishRefresh(): void }).finishRefresh());
    assert.equal(await page.locator("[data-reading-tools] button[aria-expanded]").count(), 0);
    assert.equal(await page.locator('section[aria-label="Activity"]').count(), 0);
    assert.equal(await old!.evaluate(node => node.isConnected), false);
    await old!.evaluate(node => node.dispatchEvent(new Event("ended")));
    assert.equal(await video.evaluate(node => (node as HTMLVideoElement).currentTime), 0);
    await video.evaluate(async node => {
      const media = node as HTMLVideoElement;
      media.muted = true;
      await media.play();
      media.currentTime = media.duration - 0.2;
    });
    await page.waitForFunction(() => {
      const video = document.querySelector<HTMLVideoElement>("video.la-lesson-video");
      return video?.src.includes("/zh-CN/b.webm") && video.currentTime > 0 && video.dataset.bookmarkContentId === "b-zero";
    });
    assert.equal(completions.length, 0);
    const done = page.waitForResponse(r => r.url().endsWith("/api/study/events") && r.request().postDataJSON()?.event === "complete");
    await video.evaluate(node => { const media = node as HTMLVideoElement; media.currentTime = media.duration - 0.04; });
    await done;
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("video.la-lesson-video")?.ended);
    await mount("en-GB", "back");
    assert.deepEqual(completions.map(c => [c.contentLanguage, c.contentId, c.seconds]), [["zh-CN", "b-zero", 10]]);
    // The browser can deliver ended before the final highlight has committed.
    // Use the real loaded clip and force just this ordering in one event turn.
    await video.evaluate(node => {
      const media = node as HTMLVideoElement;
      media.currentTime = media.duration;
      media.dispatchEvent(new Event("ended"));
    });
    await page.waitForFunction(() => document.querySelector<HTMLVideoElement>("video.la-lesson-video")?.src.includes("/en-GB/b.webm"),
      undefined, { timeout: 4000 });
    assert.equal(completions.length, 1);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
});
