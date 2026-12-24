import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import type { LessonBookmark, LessonBookmarkInput, LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

let holdResolve: (() => void) | undefined;

test("learning pages show the immersive header instead of site navigation and save before leaving", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PreviewLessonView} from './components/portal/PreviewLessonView';const root=createRoot(document.getElementById('root'));window.mount=props=>flushSync(()=>root.render(<PreviewLessonView key={props.fixtureKey} {...props}/>));` },
    bundle: true, write: false, outfile: "learning-header.js", platform: "browser", jsx: "automatic",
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
  const output = "test-results/learning-header";
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try { for (const locale of ["en-GB", "zh-CN"] as const) {
    const copy = getMessages(locale).readingNavigation;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    const writes: LessonBookmarkInput[] = [];
    let saved: LessonBookmark | undefined, hold: Promise<void> | undefined;
    const lessonUrl = `http://header.test/${locale}/account/learn/course?lessonId=lesson`;
    const coursePath = `/${locale}/portal/courses/course`;
    const accountPath = `/${locale}/account/my-learning`;
    await page.context().route("http://header.test/**", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/study/bookmarks") {
        if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, data: snapshot() } });
        const input = route.request().postDataJSON() as LessonBookmarkInput; writes.push(input);
        if (hold) await hold;
        saved = { ...input, contentId: input.contentId || "t1", mode: "text", paragraphId: input.paragraphId!, revision: input.expectedRevision + 1, updatedAt: "2026-11-19T00:00:00Z", lpNumber: input.contentId === "t2" ? "1.2" : "1.1" };
        return route.fulfill({ json: { ok: true, data: saved } });
      }
      if (pathname.startsWith("/api/")) return route.fulfill({ json: { ok: true, record: {} } });
      if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", pathname)) });
      if (pathname.endsWith("/learn/course")) return route.fulfill({ contentType: "text/html", body: `<main class="portal-page portal-public-lesson-page"><div id="root"></div></main>` });
      return route.fulfill({ contentType: "text/html", body: `<h1>Destination</h1><p data-saved>${saved?.paragraphId || "none"}</p>` });
    });
    const contents = ["First reading", "Second reading"].map((title, index) => ({ id: `t${index + 1}`, title, type: "text", mode: "lecture", html: Array.from({ length: 40 }, (_, paragraph) => `<p>Paragraph ${paragraph}. A long Lesson keeps the immersive header available while reading.</p>`).join(""), nodes: [] }));
    contents.push({ id: "video", title: "Video", type: "video", mode: "lecture", html: "", nodes: [] });
    const snapshot = (): LessonBookmarkSnapshot => ({ versions: { lesson: { text: "v1", video: "video-v1" } }, bookmarks: saved ? { lesson: { text: saved } } : {} });
    const mount = async (fixtureKey: string, extra: Record<string, unknown> = {}) => {
      await page.goto(lessonUrl);
      for (const file of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      await page.evaluate(props => (window as unknown as { mount: (props: unknown) => void }).mount(props), {
        fixtureKey, locale, courseId: "course", courseTitle: "Course", category: "Science", categoryLabel: locale === "zh-CN" ? "科学" : "Science", description: "Description",
        lesson: { id: "lesson", title: "A long Lesson title for header verification", durationMinutes: 10, body: "", contents },
        outline: [{ id: "lesson", number: "01", title: "Lesson", href: lessonUrl, modes: ["text", "video"] }, ...Array.from({ length: 12 }, (_, index) => ({ id: `other-${index}`, number: String(index + 2).padStart(2, "0"), title: `Another Lesson ${index + 2}`, href: `${lessonUrl}?lessonId=other-${index}`, modes: ["text"] }))],
        poster: "", entitled: true, tutorOnline: false, initialCompleted: false, nextHref: null,
        preferredMode: "text", initialContentId: "t1", bookmarkRestore: "position", bookmarkSnapshot: snapshot(), bookmarkOwnerId: "owner", ...extra,
      });
      if (extra.preferredMode !== "video") {
        await page.locator('[data-bookmark-ready="true"]').waitFor();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
      }
    };
    const header = page.locator("[data-learning-header]");
    const paragraph = (id: string, index: number) => page.locator(`[data-text-point-id="${id}"] .la-prose p`).nth(index);
    const scroll = (id: string, index: number) => paragraph(id, index).evaluate(element => {
      const height = document.querySelector("[data-learning-header]")!.getBoundingClientRect().height;
      window.scrollTo(0, element.getBoundingClientRect().top + scrollY - height - 12);
    });
    const assertChrome = async () => {
      assert.equal(await header.count(), 1, "the learning header is rendered exactly once");
      assert.equal(await header.getAttribute("data-visible"), "true");
      assert.equal(await page.locator(".portal-header").count(), 0, "learning pages do not render the site header");
      assert.equal(await page.locator("nav.portal-nav").count(), 0, "learning pages do not render the site navigation");
      assert.equal(await page.locator(".portal-language").count(), 0, "learning pages do not render a language switch");
      const headerHrefs = await header.getByRole("link").evaluateAll(links => links.map(link => link.getAttribute("href") || ""));
      assert.ok(headerHrefs.every(href => href.startsWith(`/${locale}/`)), "header links keep the current site language");
      assert.deepEqual(await header.getByRole("link").allTextContents(), [copy.backToCourse, copy.myLearning]);
      assert.equal(await header.getByRole("link").nth(0).getAttribute("href"), coursePath);
      assert.equal(await header.getByRole("link").nth(1).getAttribute("href"), accountPath);
      assert.equal(await header.locator("svg").first().getAttribute("aria-hidden"), "true");
      assert.equal(await header.evaluate(element => getComputedStyle(element).position), "sticky");
      const crumb = page.locator("[data-lesson-breadcrumb]");
      assert.equal(await crumb.locator("a").nth(1).textContent(), locale === "zh-CN" ? "科学" : "Science", "the breadcrumb displays the localized category label");
      assert.equal(await crumb.locator("a").nth(1).getAttribute("href"), `/${locale}/portal/courses?category=Science`, "the category link keeps the catalogue id");
    };

    await mount("text");
    await assertChrome();
    await mount("category-fallback", { categoryLabel: undefined });
    assert.equal(await page.locator("[data-lesson-breadcrumb] a").nth(1).textContent(), "Science", "without a localized label the breadcrumb falls back to the stored category id");
    await mount("text");
    await assertChrome();
    await scroll("t1", 8);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.ok(await header.evaluate(element => element.getBoundingClientRect().top === 0 && element.getBoundingClientRect().bottom > 0), "the header stays sticky while reading");
    assert.ok(await paragraph("t1", 8).evaluate(element => element.getBoundingClientRect().top >= document.querySelector("[data-learning-header]")!.getBoundingClientRect().bottom - 1), "reading content clears the sticky header");
    const modifiedClickIntercepted = await header.getByRole("link", { name: copy.backToCourse, exact: true }).evaluate(anchor => {
      let intercepted = true;
      anchor.addEventListener("click", event => { intercepted = event.defaultPrevented; event.preventDefault(); }, { once: true });
      anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      return intercepted;
    });
    assert.equal(modifiedClickIntercepted, false, "modified clicks are left to the browser");

    // Both header entries wait for the live reading checkpoint before navigating.
    hold = new Promise(resolve => { holdResolve = resolve; });
    const backRequest = page.waitForRequest(request => request.url().endsWith("/api/study/bookmarks") && request.method() === "POST");
    await header.getByRole("link", { name: copy.backToCourse, exact: true }).click();
    await backRequest;
    assert.equal(page.url(), lessonUrl, "Back to course waits for the checkpoint");
    assert.equal(await header.locator('[role="status"], [role="alert"], button').count(), 0, "the header shows no save feedback");
    holdResolve!(); hold = undefined;
    await page.waitForURL(`http://header.test${coursePath}`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t1:paragraph:8");

    await mount("my-learning");
    await assertChrome();
    await scroll("t2", 12);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    hold = new Promise(resolve => { holdResolve = resolve; });
    const accountRequest = page.waitForRequest(request => request.url().endsWith("/api/study/bookmarks") && request.method() === "POST");
    await header.getByRole("link", { name: copy.myLearning, exact: true }).click();
    await accountRequest;
    assert.equal(page.url(), lessonUrl, "My Learning waits for the checkpoint");
    holdResolve!(); hold = undefined;
    await page.waitForURL(`http://header.test${accountPath}`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t2:paragraph:12");

    // Video and text share the same immersive header.
    await mount("video", { preferredMode: "video", initialContentId: "video" });
    await page.locator("[data-reading-outline] .lg-ant-select").waitFor();
    await assertChrome();

    // Restoring a reading anchor keeps it clear of the sticky header.
    await mount("restore");
    await assertChrome();
    const headerBox = (await header.boundingBox())!;
    const restored = await paragraph("t2", 12).boundingBox();
    assert.ok(restored && Math.abs(restored.y - headerBox.height - 12) < 2, `restored paragraph clears the header: ${JSON.stringify({ restored, headerBox })}`);

    // Without a navigation checkpoint the header is a plain link and writes nothing.
    await mount("preview", { entitled: false, bookmarkSnapshot: undefined, bookmarkOwnerId: undefined });
    await assertChrome();
    const previewCount = writes.length;
    await scroll("t1", 8);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    await header.getByRole("link", { name: copy.backToCourse, exact: true }).click();
    await page.waitForURL(`http://header.test${coursePath}`);
    assert.equal(writes.length, previewCount, "preview navigation does not create formal history");

    // The public trial route keeps the site header for visitors, so it opts out.
    await mount("visitor-preview", { entitled: false, learningHeader: false, bookmarkSnapshot: undefined, bookmarkOwnerId: undefined });
    assert.equal(await header.count(), 0, "the visitor trial preview does not render the immersive header");
    assert.equal(await page.locator(".portal-language").count(), 0, "the component itself never adds a language switch");

    if (locale === "en-GB") {
      await mount("screenshot");
      await page.screenshot({ path: `${output}/${locale}-text.png` });
      await mount("screenshot-video", { preferredMode: "video", initialContentId: "video" });
      await page.locator("[data-reading-outline] .lg-ant-select").waitFor();
      await page.screenshot({ path: `${output}/${locale}-video.png` });
    }
    assert.deepEqual(errors, []);
    await page.close();
  } } finally { await browser.close(); }
});
