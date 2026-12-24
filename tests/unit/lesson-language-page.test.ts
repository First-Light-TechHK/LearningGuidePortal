import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import type { LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

// Design A §7.1 / BRIEF 16: the site language is switched on ordinary pages
// (course detail, My Learning, site header) and is only read from the URL when
// entering a lesson. Learning pages no longer render a language switch.
test("learning pages have no language switch; switching on a detail page keeps the selected Lesson query", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
      import {PortalLanguageLink} from './components/portal/PortalLanguageLink';
      import {PreviewLessonView} from './components/portal/PreviewLessonView';
      const root=createRoot(document.getElementById('root'));
      window.mount=props=>flushSync(()=>root.render(props.lessonPage
        ? <PreviewLessonView key={props.fixtureKey} {...props}/>
        : <main className="portal-page"><PortalLanguageLink locale={props.locale} label="Language"/></main>));` },
    bundle: true, write: false, outfile: "lesson-language.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        args.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : args.path === "next/navigation" ? "const router={refresh(){},push(href){window.location.assign(href)}};export const useRouter=()=>router;export const usePathname=()=>location.pathname;export const useSearchParams=()=>new URLSearchParams(location.search)"
          : args.path === "next/dynamic" ? "export default ()=>()=>null"
          : "import React from 'react';export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try { for (const locale of ["en-GB", "zh-CN"] as const) {
    const other = locale === "en-GB" ? "zh-CN" : "en-GB";
    const copy = getMessages(locale).readingNavigation;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    const localePosts: unknown[] = [], bookmarkWrites: unknown[] = [];
    await page.route("http://language.test/**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/me/locale") { localePosts.push(route.request().postDataJSON()); return route.fulfill({ json: { ok: true } }); }
      if (url.pathname === "/api/study/bookmarks") {
        if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, data: { versions: { lesson: { text: "v1", video: "v1" } }, bookmarks: {} } } });
        bookmarkWrites.push(route.request().postDataJSON());
        return route.fulfill({ json: { ok: true, data: {} } });
      }
      if (url.pathname.startsWith("/api/")) return route.fulfill({ json: { ok: true, record: {} } });
      if (url.pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", url.pathname)) });
      if (url.pathname.includes("/account/learn/")) return route.fulfill({ contentType: "text/html", body: `<main class="portal-page portal-public-lesson-page"><div id="root"></div></main>` });
      return route.fulfill({ contentType: "text/html", body: `<main id="destination"><div id="root"></div></main>` });
    });
    const mountDetail = async (pathname: string, search = "") => {
      await page.goto(`http://language.test${pathname}${search}`);
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      await page.evaluate(props => (window as unknown as { mount: (props: unknown) => void }).mount(props), { locale, lessonPage: false });
      await page.locator(".portal-language").waitFor();
    };
    await mountDetail(`/${locale}/portal/courses/course`, "?lessonId=lesson&viewMode=text");
    const link = page.locator(".portal-language");
    assert.equal(await link.getAttribute("href"), `/${other}/portal/courses/course?lessonId=lesson&viewMode=text`, "switching on the detail page is a plain locale URL");
    const localeRequest = page.waitForRequest(request => request.url().endsWith("/api/me/locale") && request.method() === "POST");
    await link.click();
    await localeRequest;
    await page.waitForURL(url => url.pathname === `/${other}/portal/courses/course` && url.search === "?lessonId=lesson&viewMode=text");
    assert.deepEqual(localePosts, [{ locale: other }]);
    assert.equal(bookmarkWrites.length, 0, "detail-page language switching does not touch lesson checkpoints");
    assert.equal(new URL(page.url()).searchParams.has("resume"), false, "learning pages no longer use resume handoff parameters");

    await mountDetail(`/${locale}/account/my-learning`, "");
    assert.equal(await page.locator(".portal-language").getAttribute("href"), `/${other}/account/my-learning`, "My Learning also switches by locale URL");

    // BRIEF #15: a signed-in visitor on the public trial still switches language
    // through the site header, and that switch resumes without stale playback.
    await mountDetail(`/${locale}/portal/courses/course/public-lesson`, "?lessonId=lesson&viewMode=video&contentId=old&modeSwitch=1&autoplay=1&foo=bar");
    const visitorLink = page.locator(".portal-language");
    assert.equal(await visitorLink.getAttribute("href"), `/${other}/portal/courses/course/public-lesson?lessonId=lesson&foo=bar&resume=1`, "the visitor trial language switch is a resume without stale playback parameters");
    const visitorLocaleRequest = page.waitForRequest(request => request.url().endsWith("/api/me/locale") && request.method() === "POST");
    await visitorLink.click();
    await visitorLocaleRequest;
    await page.waitForURL(url => url.pathname === `/${other}/portal/courses/course/public-lesson` && url.search === "?lessonId=lesson&foo=bar&resume=1");
    assert.deepEqual(localePosts.at(-1), { locale: other });
    assert.equal(bookmarkWrites.length, 0, "visitor trial language switching does not touch lesson checkpoints");

    // The learning page itself has no language switch, even with a saved checkpoint.
    const contents = [{ id: "t1", title: "Reading", type: "text", mode: "lecture", html: Array.from({ length: 30 }, (_, index) => `<p>Paragraph ${index}. A long reading section.</p>`).join(""), nodes: [] }];
    const snapshot: LessonBookmarkSnapshot = { versions: { lesson: { text: "v1", video: "v1" } }, bookmarks: {} };
    await page.goto(`http://language.test/${locale}/account/learn/course?lessonId=lesson`);
    for (const file of ["app/styles.css", "app/portal-design.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
    await page.evaluate(props => (window as unknown as { mount: (props: unknown) => void }).mount(props), {
      fixtureKey: "lesson", lessonPage: true, locale, learningLanguage: locale, courseId: "course", courseTitle: "Course", category: "Science", description: "",
      lesson: { id: "lesson", title: "Lesson", durationMinutes: 10, body: "", contents },
      outline: [{ id: "lesson", number: "01", title: "Lesson", href: `/${locale}/account/learn/course?lessonId=lesson`, modes: ["text", "video"] }],
      poster: "", entitled: true, tutorOnline: false, initialCompleted: false, nextHref: null, preferredMode: "text", initialContentId: "t1",
      bookmarkRestore: "position", bookmarkSnapshot: snapshot, bookmarkOwnerId: "owner",
    });
    await page.locator('[data-bookmark-ready="true"]').waitFor();
    assert.equal(await page.locator(".portal-language").count(), 0, "learning pages do not render a language switch");
    assert.equal(await page.locator(".portal-header").count(), 0);
    assert.equal(await page.locator("nav.portal-nav").count(), 0);
    assert.equal(await page.locator("[data-learning-header]").count(), 1);
    assert.deepEqual(await page.locator("[data-learning-header]").getByRole("link").allTextContents(), [copy.backToCourse, copy.myLearning]);
    const headerLinks = await page.locator("[data-learning-header] a").evaluateAll(links => links.map(link => link.getAttribute("href") || ""));
    assert.ok(headerLinks.every(href => href.startsWith(`/${locale}/`)), "header navigation stays in the lesson's site language");
    assert.equal(await page.locator(`a[href^="/${other}/"]`).count(), 0, "the learning page offers no route into the other language");
    assert.deepEqual(errors, []);
    await page.close();
  } } finally { await browser.close(); }
});
