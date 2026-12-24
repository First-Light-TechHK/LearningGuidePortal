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
