import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import { resolveLessonEntry } from "../../services/lessonEntryPolicy";
import type { LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

// After switching language on a detail/My Learning page, entering the Lesson
// loads that locale's progress track. Each language keeps its own saved mode
// and checkpoint; completion still resumes the checkpoint.
test("entering a Lesson after a language switch resumes that locale's own mode checkpoint", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
      import {PreviewLessonView} from './components/portal/PreviewLessonView';
      const root=createRoot(document.getElementById('root'));
      window.mount=props=>flushSync(()=>root.render(<PreviewLessonView key={props.fixtureKey} {...props}/>));` },
    bundle: true, write: false, outfile: "lesson-language-resume.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        args.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : args.path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(){}})"
          : args.path === "next/dynamic" ? "export default ()=>()=>null"
          : "import React from 'react';export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try { for (const locale of ["en-GB", "zh-CN"] as const) for (const mode of ["video", "text"] as const) for (const completed of [false, true]) {
    const positionMs = locale === "en-GB" ? 57_123 : 42_123;
    const versions = { lesson: { video: "v", text: "t" } };
    const selected = mode === "video"
      ? { mode: "video" as const, contentId: "video", positionMs, contentVersion: "v", revision: 1, clientEventId: `${locale}-video`, lpNumber: "1.1", updatedAt: "2026-02-01T00:00:00Z" }
      : { mode: "text" as const, contentId: "t2", paragraphId: "t2:paragraph:3", contentVersion: "t", revision: 1, clientEventId: `${locale}-text`, lpNumber: "1.2", updatedAt: "2026-02-01T00:00:00Z" };
    const other = mode === "video"
      ? { mode: "text" as const, contentId: "t1", paragraphId: "t1:paragraph:0", contentVersion: "t", revision: 1, clientEventId: "old-text", lpNumber: "1.1", updatedAt: "2026-01-01T00:00:00Z" }
      : { mode: "video" as const, contentId: "video", positionMs: 5_000, contentVersion: "v", revision: 1, clientEventId: "old-video", lpNumber: "1.1", updatedAt: "2026-01-01T00:00:00Z" };
    const snapshot: LessonBookmarkSnapshot = { versions, bookmarks: { lesson: { [selected.mode]: selected, [other.mode]: other } } };
    const entry = resolveLessonEntry({ lessonId: "lesson", snapshot, completed, courseMode: null });
    assert.equal(entry.preferredMode, mode);
    assert.equal(entry.bookmarkRestore, mode === "text" ? "position" : "lp");
    assert.equal(entry.initialContentId, mode === "text" ? "t2" : "video");
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.route("http://resume.test/**", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/study/bookmarks") {
        if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, data: snapshot } });
        return route.fulfill({ json: { ok: true, data: {} } });
      }
      if (pathname.startsWith("/api/")) return route.fulfill({ json: { ok: true, record: {} } });
      if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", pathname)) });
      if (pathname.endsWith(".mp4")) return route.fulfill({ status: 404, body: "" });
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    });
    const contents = [
      { id: "video", title: "Video", type: "video", mode: "lecture", url: "/fixture.mp4", nodes: [] },
      ...["First reading", "Second reading"].map((title, index) => ({ id: `t${index + 1}`, title, type: "text", mode: "lecture", html: Array.from({ length: 24 }, (_, paragraph) => `<p>Paragraph ${paragraph}. The locale track restores its own reading position.</p>`).join(""), nodes: [] })),
    ];
    const lessonUrl = `http://resume.test/${locale}/account/learn/course?lessonId=lesson`;
    await page.goto(lessonUrl);
    for (const file of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
    await page.evaluate(props => (window as unknown as { mount: (props: unknown) => void }).mount(props), {
      fixtureKey: `${locale}-${mode}-${completed}`, locale, learningLanguage: locale, courseId: "course", courseTitle: "Course", category: "Science", description: "",
      lesson: { id: "lesson", title: "Lesson", durationMinutes: 2, body: "", contents },
      outline: [{ id: "lesson", number: "01", title: "Lesson", href: lessonUrl, modes: ["video", "text"] }],
      poster: "", entitled: true, tutorOnline: false, initialCompleted: completed, nextHref: null,
      bookmarkSnapshot: snapshot, bookmarkOwnerId: "owner", ...entry,
    });
    const copy = getMessages(locale).readingNavigation;
    const header = page.locator("[data-learning-header]");
    await header.waitFor();
    assert.deepEqual(await header.getByRole("link").allTextContents(), [copy.backToCourse, copy.myLearning]);
    assert.equal(await page.locator(".portal-language").count(), 0);
    assert.equal(await page.locator("nav.portal-nav").count(), 0);
    if (mode === "video") {
      await page.locator("video").evaluate(element => {
        Object.defineProperty(element, "duration", { configurable: true, value: 200 });
        Object.defineProperty(element, "readyState", { configurable: true, value: 4 });
        element.dispatchEvent(new Event("loadedmetadata"));
      });
      await page.waitForFunction(expected => {
        const video = document.querySelector("video") as HTMLVideoElement | null;
        return video && Math.abs(video.currentTime - expected) < 0.001;
      }, positionMs / 1000);
    } else {
      await page.locator('[data-bookmark-ready="true"]').waitFor();
      const headerHeight = await header.evaluate(element => element.getBoundingClientRect().height);
      await page.waitForFunction(height => {
        const paragraph = document.querySelectorAll('[data-text-point-id="t2"] .la-prose p')[3];
        return paragraph && Math.abs(paragraph.getBoundingClientRect().top - height - 12) < 2;
      }, headerHeight);
    }
    assert.deepEqual(errors, []);
    await page.close();
  } } finally { await browser.close(); }
});

// Design A §4: in-Lesson mode switches read the other mode's checkpoint. Returning
// from text to video on the same page restores the saved video point AND its time.
test("switching from text back to video restores the saved video checkpoint time", { timeout: 120000 }, async () => {
  const fixtureVideo = await readFile("tests/fixtures/media/flower.webm");
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
      import {PreviewLessonView} from './components/portal/PreviewLessonView';
      import {getMessages} from './lib/i18n/messages';
      const root=createRoot(document.getElementById('root'));
      window.getMessages=getMessages;
      window.mountLesson=props=>flushSync(()=>root.render(<PreviewLessonView key="fixture" {...props}/>));` },
    bundle: true, write: false, outfile: "mode-switch-restore.js", platform: "browser", jsx: "automatic",
    external: ["/portal/*"], loader: { ".css": "local-css", ".woff2": "dataurl" },
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        args.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : args.path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(href){window.__destination=href}})"
          : args.path === "next/dynamic" ? "export default ()=>()=>null"
          : "import React from 'react';export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 1024 } });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      const snapshot: LessonBookmarkSnapshot = {
        versions: { third: { video: "v", text: "t" } },
        bookmarks: { third: {
          video: { mode: "video", contentId: "video-2", positionMs: 2400, contentVersion: "v", revision: 1, clientEventId: "saved-video", updatedAt: "2026-12-24T08:00:00Z", lpNumber: "3.2" },
          text: { mode: "text", contentId: "text-2", paragraphId: "text-2:paragraph:12", anchorVersion: 2, contentVersion: "t", revision: 1, clientEventId: "saved-text", updatedAt: "2026-12-24T08:00:00Z", lpNumber: "3.2" },
        } },
      };
      await page.route("http://mode-switch-restore.test/**", async route => {
        const url = new URL(route.request().url());
        const pathname = url.pathname;
        if (pathname === "/api/study/bookmarks") {
          if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, data: snapshot } });
          const input = route.request().postDataJSON();
          return route.fulfill({ json: { ok: true, data: { ...input, revision: input.expectedRevision + 1, updatedAt: new Date().toISOString(), lpNumber: "3.2" } } });
        }
        if (pathname.endsWith("/learning-mode")) {
          const body = route.request().postDataJSON();
          return route.fulfill({ json: { ok: true, data: { courseId: "course", mode: body.mode, position: { lessonId: "third", contentId: body.mode === "video" ? "video-2" : "text-2" } } } });
        }
        if (pathname.startsWith("/api/")) return route.fulfill({ json: { ok: true, record: {} } });
        if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", pathname)), contentType: pathname.endsWith(".svg") ? "image/svg+xml" : "image/png" });
        if (pathname === "/fixture.webm") {
          const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
          const start = range ? Number(range[1]) : 0;
          const end = range?.[2] ? Math.min(Number(range[2]), fixtureVideo.length - 1) : fixtureVideo.length - 1;
          return route.fulfill({ status: range ? 206 : 200, body: fixtureVideo.subarray(start, end + 1), contentType: "video/webm", headers: { "Accept-Ranges": "bytes", ...(range ? { "Content-Range": `bytes ${start}-${end}/${fixtureVideo.length}` } : {}) } });
        }
        return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
      });
      await page.goto(`http://mode-switch-restore.test/${locale}`);
      for (const file of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      const contents = [
        { id: "video-1", title: "First video", type: "video", mode: "lecture", url: "/fixture.webm", nodes: [] },
        { id: "video-2", title: "Light and shadow", type: "video", mode: "lecture", url: "/fixture.webm", nodes: [] },
        { id: "text-1", title: "First reading", type: "text", mode: "lecture", html: Array.from({ length: 16 }, (_, i) => `<p>First reading paragraph ${i}.</p>`).join(""), nodes: [] },
        { id: "text-2", title: "Read visual cues", type: "text", mode: "lecture", html: Array.from({ length: 40 }, (_, i) => `<p>Paragraph ${i}. Reading resumes at this saved block.</p>`).join(""), nodes: [] },
      ];
      await page.evaluate(props => (window as any).mountLesson(props), {
        locale, learningLanguage: locale, courseId: "course", courseTitle: "Course", category: "Science", description: "",
        lesson: { id: "third", title: "Lesson", durationMinutes: 10, body: "", contents },
        outline: [{ id: "third", number: "03", title: "Lesson", href: `/${locale}/account/learn/course?lessonId=third`, modes: ["video", "text"] }],
        poster: "", entitled: true, tutorOnline: false, initialCompleted: false, nextHref: null,
        preferredMode: "video", initialContentId: "video-2", bookmarkRestore: "position",
        bookmarkSnapshot: snapshot, bookmarkOwnerId: "owner", studyEndpoint: "/api/study/events",
      });
      const waitVideoReady = () => page.waitForFunction(() => { const video = document.querySelector<HTMLVideoElement>("video.la-lesson-video"); return video && video.readyState >= 2 && Number.isFinite(video.duration) && video.duration > 0; }, undefined, { timeout: 10000 });
      await waitVideoReady();
      await page.waitForFunction(() => { const video = document.querySelector<HTMLVideoElement>("video.la-lesson-video"); return video && Math.abs(video.currentTime - 2.4) < 0.08 && video.paused; }, undefined, { timeout: 10000 });
      const copy = getMessages(locale).previewVideoDesign;
      const modeSwitch = page.getByRole("combobox", { name: copy.learningMode });
      const popup = page.locator(".lg-ant-select-dropdown:visible");
      const setMode = async (mode: "text" | "video") => {
        await modeSwitch.click();
        await popup.getByRole("option", { name: mode === "text" ? copy.textMode : copy.videoMode, exact: true }).click();
      };
      await setMode("text");
      await page.locator("[data-text-point-id='text-2']").waitFor();
      await page.locator("[data-bookmark-ready='true']").waitFor();
      const textDestination = new URL(await page.evaluate(() => (window as any).__destination), "http://mode-switch-restore.test");
      assert.equal(textDestination.searchParams.get("viewMode"), "text");
      assert.equal(textDestination.searchParams.get("contentId"), "text-2");
      const headerHeight = await page.locator("[data-learning-header]").evaluate(element => element.getBoundingClientRect().height);
      await page.waitForFunction(height => {
        const paragraph = document.querySelectorAll("[data-text-point-id='text-2'] .la-prose p")[12];
        return paragraph && Math.abs(paragraph.getBoundingClientRect().top - height - 12) < 2;
      }, headerHeight, { timeout: 8000 });
      await setMode("video");
      await page.locator("video.la-lesson-video").waitFor();
      await waitVideoReady();
      await page.waitForFunction(() => {
        const video = document.querySelector<HTMLVideoElement>("video.la-lesson-video");
        return video && video.dataset.bookmarkContentId === "video-2" && Math.abs(video.currentTime - 2.4) < 0.08 && video.paused;
      }, undefined, { timeout: 8000 });
      const videoDestination = new URL(await page.evaluate(() => (window as any).__destination), "http://mode-switch-restore.test");
      assert.equal(videoDestination.searchParams.get("viewMode"), "video");
      assert.equal(videoDestination.searchParams.get("contentId"), "video-2");
      assert.equal(videoDestination.searchParams.get("modeSwitch"), "1");
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally { await browser.close(); }
});
