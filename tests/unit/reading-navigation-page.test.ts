import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";
import type { LessonBookmark, LessonBookmarkInput, LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

test("text reading navigation preserves anchors and silently attempts to save before leaving", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PortalLanguageLink} from './components/portal/PortalLanguageLink';import {getMessages} from './lib/i18n/messages';import {PreviewLessonView} from './components/portal/PreviewLessonView';const root=createRoot(document.getElementById('root'));window.mount=props=>flushSync(()=>root.render(<PreviewLessonView languageSwitch={<PortalLanguageLink locale={props.locale} label={getMessages(props.locale).portal.navigation.language}/>} key={props.fixtureKey} {...props}/>));` },
    bundle: true, write: false, outfile: "reading.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        args.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : args.path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(){}});export const usePathname=()=>location.pathname;export const useSearchParams=()=>new URLSearchParams(location.search)"
          : args.path === "next/dynamic" ? "export default ()=>()=>null"
          : "import React from 'react';export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const output = "test-results/reading-navigation";
  await mkdir(output, { recursive: true });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try { for (const locale of ["en-GB", "zh-CN"] as const) {
    const copy = getMessages(locale).readingNavigation;
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    const saveFeedback: string[] = [];
    await page.exposeFunction("recordSaveFeedback", (message: string) => saveFeedback.push(message));
    await page.addInitScript(() => {
      new MutationObserver(() => {
        const feedback = document.querySelector('[data-reading-toolbar] :is([role="status"],[role="alert"],button)');
        if (feedback) void (window as unknown as { recordSaveFeedback: (message: string) => Promise<void> }).recordSaveFeedback(feedback.textContent || "");
      }).observe(document, { childList: true, subtree: true });
    });
    const writes: LessonBookmarkInput[] = [];
    let saved: LessonBookmark | undefined, fail = false, conflict = false, release: (() => void) | undefined, hold: Promise<void> | undefined;
    const lessonUrl = `http://reading.test/${locale}/account/learn/lesson`, coursePath = `/${locale}/portal/courses/course`;
    await page.context().route("http://reading.test/**", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname === "/api/study/bookmarks") {
        if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, data: snapshot() } });
        const input = route.request().postDataJSON() as LessonBookmarkInput; writes.push(input);
        if (hold) await hold;
        if (fail) return route.fulfill({ status: 503, json: { ok: false } });
        if (conflict) {
          saved = { mode:"text", contentId:"t2", paragraphId:"t2:paragraph:4", contentVersion:"v1", revision:input.expectedRevision+1, clientEventId:"other-tab", updatedAt:"2026-11-19T00:00:00Z", lpNumber:"1.2" };
          return route.fulfill({ status:409, json:{ ok:false, error:"stale_bookmark" } });
        }
        saved = { ...input, contentId: input.contentId || "t1", mode: "text", paragraphId: input.paragraphId!, revision: input.expectedRevision + 1, updatedAt: "2026-11-19T00:00:00Z", lpNumber: input.contentId === "t2" ? "1.2" : "1.1" };
        return route.fulfill({ json: { ok: true, data: saved } });
      }
      if (pathname.startsWith("/api/")) return route.fulfill({ json: { ok: true } });
      if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", pathname)) });
      if (pathname.endsWith("/lesson")) return route.fulfill({ contentType: "text/html", body: `<main class="portal-page portal-public-lesson-page"><div id="root"></div></main>` });
      return route.fulfill({ contentType: "text/html", body: `<h1>Destination</h1><p data-saved>${saved?.paragraphId || "none"}</p>` });
    });
    const contents = ["First reading", "Second reading"].map((title, index) => ({ id: `t${index + 1}`, title, type: "text", mode: "lecture", html: Array.from({ length: 35 }, (_, paragraph) => `<p>Paragraph ${paragraph}. Reading a long Lesson should keep navigation available without losing the current place.</p>`).join(""), nodes: [] }));
    contents.push({ id: "video", title: "Video", type: "video", mode: "lecture", html: "", nodes: [] });
    const snapshot = (): LessonBookmarkSnapshot => ({ versions: { lesson: { text: "v1", video: "video-v1" } }, bookmarks: saved ? { lesson: { text: saved } } : {} });
    const mount = async (fixtureKey: string, extra: Record<string, unknown> = {}) => {
      await page.goto(lessonUrl);
      for (const file of ["app/styles.css", "app/portal-design.css", "components/portal/lesson-authoring.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
      await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith("css"))!.text });
      await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith("js"))!.text });
      await page.evaluate(props => (window as unknown as { mount: (props: unknown) => void }).mount(props), {
        fixtureKey, locale, courseId: "course", courseTitle: "Course", category: "Science", categoryLabel: locale === "zh-CN" ? "科学" : "Science", description: "Description", lesson: { id: "lesson", title: "A long Lesson title for reading navigation and narrow screen verification", durationMinutes: 10, body: "", contents },
        outline: [{ id: "lesson", number: "01", title: "Lesson", href: lessonUrl, modes: ["text", "video"] }, ...Array.from({length:24}, (_, index) => ({id:`other-${index}`, number:String(index+2).padStart(2,"0"), title:`Another long Lesson ${index+2}`, href:`${lessonUrl}?lessonId=other-${index}`, modes:["text"]}))],
        poster: "", entitled: true, tutorOnline: false, initialCompleted: false, nextHref: null,
        preferredMode: "text", initialContentId: "t1", bookmarkRestore: "position", bookmarkSnapshot: snapshot(), bookmarkOwnerId: "owner", ...extra,
      });
      if (extra.preferredMode !== "video") {
        await page.locator('[data-bookmark-ready="true"]').waitFor();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
      }
    };
    const bar = page.locator("[data-reading-toolbar]");
    const paragraph = (id: string, index: number) => page.locator(`[data-text-point-id="${id}"] .la-prose p`).nth(index);
    const scroll = (id: string, index: number) => paragraph(id, index).evaluate(element => {
      const height = document.querySelector("[data-reading-toolbar]")!.getBoundingClientRect().height;
      window.scrollTo(0, element.getBoundingClientRect().top + scrollY - height - 12);
    });
    await mount("start");
    // Design A §7.1: the immersive header is always visible; it replaces the
    // hidden scroll-triggered ReadingNavigation bar and the site PortalHeader.
    assert.equal(await bar.getAttribute("data-visible"), "true");
    assert.equal(await bar.getAttribute("aria-hidden"), null);
    assert.equal(await bar.evaluate(element => element.getBoundingClientRect().top), 0);
    assert.equal(await page.locator(".portal-header").count(), 0);
    assert.equal(await page.locator(".portal-language").count(), 0);
    assert.equal(await page.locator("nav.portal-nav").count(), 0);
    await page.screenshot({path:`${output}/${locale}-text-entry.png`});
    const crumb = page.locator("[data-lesson-breadcrumb]");
    assert.equal(await crumb.evaluate(element => element.getBoundingClientRect().top >= document.querySelector("[data-learning-header]")!.getBoundingClientRect().bottom - 0.5), true, "the styled breadcrumb sits below the sticky LearningHeader");
    const categoryCrumb = crumb.locator("a").nth(1);
    assert.equal(await categoryCrumb.textContent(), locale === "zh-CN" ? "科学" : "Science", "the breadcrumb displays the localized category label");
    assert.equal(await categoryCrumb.getAttribute("href"), `/${locale}/portal/courses?category=Science`, "the category link keeps the catalogue id");
    const crumbStyle = await crumb.evaluate(element => { const style = getComputedStyle(element), link = getComputedStyle(element.querySelector("a")!); return { minHeight: style.minHeight, color: style.color, background: style.backgroundColor, borderBottom: style.borderBottomWidth, textDecoration: link.textDecorationLine, linkColor: link.color }; });
    assert.deepEqual(crumbStyle, { minHeight: "58px", color: "rgb(100, 116, 139)", background: "rgb(255, 255, 255)", borderBottom: "1px", textDecoration: "none", linkColor: "rgb(100, 116, 139)" }, "the Lesson breadcrumb keeps its restored styles instead of default link styling");
    const documentY = await paragraph("t1", 8).evaluate(element => element.getBoundingClientRect().top + scrollY);
    await scroll("t1", 8);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.waitForFunction(() => document.querySelector('[data-reading-toolbar][data-visible="true"]'));
    assert.equal(await paragraph("t1", 8).evaluate(element => element.getBoundingClientRect().top + scrollY), documentY, "showing the bar does not shift the document");
    assert.equal(await bar.evaluate(element => element.getBoundingClientRect().top), 0);
    assert.ok(await page.locator("[data-reading-outline]").evaluate(element => element.getBoundingClientRect().top >= document.querySelector("[data-reading-toolbar]")!.getBoundingClientRect().bottom), "sticky outline clears the bar");
    for (const width of [1536, 1440, 1401, 1400, 1399, 1366, 1280, 1200, 1199, 1024, 1023, 901, 900, 768, 701, 700, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const size = `${locale}/${width}`;
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width, `${size}: reading fits without horizontal scrolling`);
      const [layout, outlineBox, article, panel] = await page.locator("[data-reading-outline]").evaluate(left => {
        const grid = left.parentElement!;
        return [grid, left, grid.querySelector("article")!, grid.querySelector("[data-reading-tools]")!].map(element => {
          const { left, right, top, bottom, width } = element.getBoundingClientRect();
          return { left, right, top, bottom, width };
        });
      });
      assert.equal(layout.width, Math.min(width, 1440), `${size}: reading fills the available width up to 1440px`);
      assert.equal(layout.left, (width - layout.width) / 2, `${size}: reading stays centered`);
      for (const box of [outlineBox, article, panel]) {
        assert.ok(box.width > 0 && box.left >= layout.left && box.right <= layout.right, `${size}: content stays inside the frame ${JSON.stringify(box)}`);
      }
      if (width > 900) {
        const leftWidth = width >= 1200 ? 304 : Math.min(260, width * .22);
        const rightWidth = width >= 1200 ? 160 : 144;
        assert.ok(Math.abs(outlineBox.width - leftWidth) < 1, `${size}: outline width follows the desktop breakpoint`);
        assert.equal(panel.width, rightWidth, `${size}: tools keep their column width`);
        assert.ok(Math.abs(article.width - (layout.width - leftWidth - rightWidth - 12)) < 1, `${size}: article fills the remaining space`);
        assert.ok(outlineBox.right <= article.left && article.right <= panel.left, `${size}: sidebars flank the article without overlap`);
        const toolbarBottom = await bar.evaluate(element => element.getBoundingClientRect().bottom);
        assert.ok([outlineBox, panel].every(box => box.top >= toolbarBottom && box.bottom <= 900), `${size}: both sidebars stay within the viewport below navigation`);
      } else {
        assert.equal(article.width, layout.width, `${size}: stacked article fills the frame`);
        assert.ok(article.bottom <= panel.top, `${size}: tools follow the article`);
        if (width > 700) assert.ok(panel.bottom <= outlineBox.top, `${size}: tablet outline follows the tools`);
        else {
          assert.ok(outlineBox.bottom <= article.top, `${size}: mobile outline precedes the article`);
          const mobileEdges = await page.locator("[data-reading-outline] nav").evaluate(nav => {
            const root = nav.closest("[data-course-id]")!;
            const outline = nav.getBoundingClientRect(), heading = root.querySelector("article > header")!.getBoundingClientRect();
            return { outlineLeft: outline.left, outlineRight: outline.right, headingLeft: heading.left, headingRight: heading.right };
          });
          assert.ok(Math.abs(mobileEdges.outlineLeft - mobileEdges.headingLeft) <= 1, `${size}: mobile outline aligns with the article left edge`);
          assert.ok(Math.abs(mobileEdges.outlineRight - mobileEdges.headingRight) <= 1, `${size}: mobile outline spans the article width instead of shrinking to its content`);
        }
      }
      const frame = await page.locator('[data-course-id="course"]').evaluate(root => {
        const layout=root.querySelector('[data-reading-outline]')!.parentElement!,toolbar=root.querySelector('[data-reading-toolbar]')!,crumb=root.querySelector('[data-lesson-breadcrumb]')!;
        return {shell:root.closest(".portal-public-lesson-page")!.getBoundingClientRect().right,outer:root.getBoundingClientRect().right,layout:layout.getBoundingClientRect().right,toolbar:toolbar.getBoundingClientRect().right,crumb:crumb.getBoundingClientRect().right,header:document.querySelector("[data-learning-header]")!.getBoundingClientRect().right};
      });
      assert.ok(frame.outer >= frame.layout && frame.toolbar >= frame.layout && frame.shell >= frame.layout, `${locale}/${width}: text frame covers the content ${JSON.stringify(frame)}`);
      assert.deepEqual(await bar.getByRole("link").allTextContents(), [copy.backToCourse, copy.myLearning], "the immersive learning header carries no language switch");
      assert.equal(await bar.locator('details,summary,[title]').count(), 0, "reading bar contains no title or overflow menu");
      if ([1440, 1024, 768, 390].includes(width)) await page.screenshot({ path: `${output}/${locale}-${width}.png` });
      // Trial clicks check for disabled or obscured controls without leaving the lesson.
      const y = await page.evaluate(() => scrollY);
      const readingTools = page.locator("[data-reading-tools]");
      for (const control of [readingTools.getByRole("link"), readingTools.getByRole("button"), page.locator("[data-reading-point]").first()]) {
        await control.click({ trial: true });
        assert.equal(await page.evaluate(() => scrollX), 0, `${size}: tools and outline need no horizontal scroll`);
      }
      if (width > 900) assert.equal(await page.evaluate(() => scrollY), y, `${size}: desktop controls are reachable in place`);
      else await page.evaluate(top => window.scrollTo(0, top), y);
    }
    assert.equal(await bar.getByRole("button", {name:copy.outline,exact:true}).count(), 0, "compact navigation has no Outline entry");
    assert.equal(await page.getByRole("dialog").count(), 0);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator('[data-reading-outline] [data-reading-point]').nth(1).click();
    await page.waitForFunction(() => Math.abs(document.querySelector('[data-text-point-id="t2"]')!.getBoundingClientRect().top - document.querySelector('[data-reading-toolbar]')!.getBoundingClientRect().bottom - 12) < 2);
    const sidebar = page.locator('[data-reading-outline]');
    assert.ok(await sidebar.evaluate(element => element.getBoundingClientRect().bottom <= innerHeight), "long lesson list stays inside the viewport");
    const outline = sidebar.locator('nav');
    assert.ok(await outline.locator('[data-reading-point]').last().evaluate(element => element.closest('nav')!.firstElementChild!.getBoundingClientRect().bottom >= element.getBoundingClientRect().bottom + 10), "long outlines preserve each Lesson card's content height");
    assert.ok(await outline.evaluate(element => element.scrollHeight > element.clientHeight), "long lesson lists scroll internally");
    const pageScroll = await page.evaluate(() => scrollY);
    await outline.evaluate(element => { element.scrollTop = element.scrollHeight; });
    assert.equal(await page.evaluate(() => scrollY), pageScroll, "scrolling the lesson list does not move the reading page");
    await outline.evaluate(element => { element.scrollTop = 0; });
    // A tall exhibit/tool list must also remain available beside the reading surface.
    await page.locator('[data-reading-tools]').evaluate(element => { const fixture = document.createElement('div'); fixture.dataset.tallTools = 'true'; fixture.style.height = '1200px'; fixture.style.flexShrink = '0'; element.appendChild(fixture); });
    await scroll('t2', 15);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const tools = page.locator('[data-reading-tools]');
    assert.ok(await tools.evaluate(element => element.getBoundingClientRect().top >= document.querySelector('[data-reading-toolbar]')!.getBoundingClientRect().bottom && element.getBoundingClientRect().bottom <= innerHeight), "tall Deep Learning remains visible below navigation");
    assert.ok(await tools.evaluate(element => element.scrollHeight > element.clientHeight));
    await tools.locator('[data-tall-tools]').evaluate(element => element.remove());
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.equal(await bar.isVisible(), true);
    assert.equal(await bar.getAttribute("data-visible"), "true", "the immersive header stays visible at the top");
    assert.equal(await bar.evaluate(element => element.getBoundingClientRect().top), 0);
    await scroll("t2", 9);
    hold = new Promise(resolve => { release = resolve; });
    const request = page.waitForRequest(request => request.url().endsWith("/api/study/bookmarks"));
    await bar.getByRole("link", { name: copy.backToCourse, exact: true }).click();
    await request;
    assert.equal(page.url(), lessonUrl, "navigation waits for the checkpoint");
    assert.equal(await bar.locator('[role="status"], [role="alert"], button').count(), 0);
    release!(); hold = undefined;
    await page.waitForURL(`http://reading.test${coursePath}`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t2:paragraph:9");
    const count = writes.length;
    await mount("restore");
    const restored = await paragraph("t2", 9).boundingBox();
    assert.ok(restored && Math.abs(restored.y - (await bar.boundingBox())!.height - 12) < 2, "restored paragraph clears navigation");
    assert.equal(writes.length, count, "restoring a position does not write it again");
    await paragraph("t2", 9).evaluate(anchor => {
      const top = anchor.getBoundingClientRect().top;
      const spacer = document.createElement("div"); spacer.dataset.layoutShift = "true"; spacer.style.height = "300px";
      document.querySelector('[data-text-point-id="t1"]')!.prepend(spacer);
      window.scrollBy(0, anchor.getBoundingClientRect().top - top);
      window.dispatchEvent(new Event("scroll"));
    });
    await page.waitForTimeout(900);
    assert.equal(writes.length, count, "layout anchoring while restoring does not replace the saved paragraph with the LP heading");
    await paragraph("t2", 9).evaluate(anchor => {
      const top = anchor.getBoundingClientRect().top;
      document.querySelector('[data-layout-shift]')!.remove();
      window.scrollBy(0, anchor.getBoundingClientRect().top - top);
    });
    const modifiedClickIntercepted = await bar.getByRole("link", { name: copy.backToCourse, exact: true }).evaluate(anchor => {
      let intercepted = true;
      anchor.addEventListener("click", event => { intercepted = event.defaultPrevented; event.preventDefault(); }, { once: true });
      anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, metaKey: true }));
      return intercepted;
    });
    assert.equal(modifiedClickIntercepted, false, "modified clicks are left to the browser");
    await mount("header-navigation");
    await scroll("t2", 17);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.locator("[data-lesson-breadcrumb] a").first().click();
    await page.waitForURL(`http://reading.test/${locale}/portal/courses`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t2:paragraph:17", "in-lesson navigation also saves the latest reading point");
    await mount("overview-navigation");
    await scroll("t1", 12);
    await bar.getByRole("link", { name: copy.myLearning, exact: true }).first().click();
    await page.waitForURL(`http://reading.test/${locale}/account/my-learning`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t1:paragraph:12");
    await mount("conflicting-tab");
    await scroll("t2", 15); conflict = true;
    const revalidated = page.waitForResponse(response => response.url().includes("/api/study/bookmarks?") && response.ok());
    await bar.getByRole("link", {name:copy.backToCourse,exact:true}).click();
    await revalidated;
    await page.waitForURL(`http://reading.test${coursePath}`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t2:paragraph:4", "the destination sees the accepted position from the other tab");
    conflict = false;
    await mount("failed-save");
    await scroll("t2", 12); fail = true;
    const rejected = page.waitForResponse(response => response.url().endsWith("/api/study/bookmarks") && response.status() === 503);
    await bar.getByRole("link", { name: copy.backToCourse, exact: true }).click();
    await rejected;
    await page.waitForURL(`http://reading.test${coursePath}`);
    assert.equal(await page.locator("[data-saved]").textContent(), "t2:paragraph:4", "failed saves leave the last accepted position available at the destination");
    fail = false;
    // BRIEF #15 + upstream compact navigation: the visitor trial route keeps the
    // upstream outer frame — no LearningHeader and no site PortalHeader, and the
    // compact ReadingNavigation is visible from the first render.
    await mount("preview", { entitled: false, learningHeader: false, bookmarkSnapshot: undefined, bookmarkOwnerId: undefined });
    const previewCount = writes.length;
    assert.equal(await page.locator(".portal-header").count(), 0, "the visitor trial keeps upstream's headerless lesson frame");
    assert.equal(await page.locator("[data-learning-header]").count(), 0, "the visitor trial does not render the immersive header");
    assert.equal(await page.locator("[data-lesson-breadcrumb]").count(), 0, "the visitor trial keeps the compact navigation without a breadcrumb");
    assert.equal(await bar.count(), 1, "the visitor text trial keeps the compact ReadingNavigation");
    assert.equal(await bar.getAttribute("data-visible"), "true", "the compact navigation shows from the first render");
    assert.equal(await bar.evaluate(element => element.getBoundingClientRect().top), 0, "the compact navigation sits at the top");
    assert.deepEqual(await bar.getByRole("link").allTextContents(), [copy.backToCourse, copy.myLearning, getMessages(locale).portal.navigation.language], "upstream's compact navigation keeps the visitor language switch");
    await bar.getByRole("link", { name: copy.backToCourse, exact: true }).click();
    await page.waitForURL(`http://reading.test${coursePath}`);
    assert.equal(writes.length, previewCount, "preview navigation does not create formal history");
    await mount("preview-language", { entitled: false, learningHeader: false, bookmarkSnapshot: undefined, bookmarkOwnerId: undefined });
    const opposite = locale === "en-GB" ? "zh-CN" : "en-GB";
    const [preference] = await Promise.all([
      page.waitForRequest(request => request.url().endsWith("/api/me/locale") && request.method() === "POST"),
      bar.locator("[data-reading-language] a").click(),
    ]);
    assert.deepEqual(preference.postDataJSON(), { locale: opposite });
    await page.waitForURL(url => url.pathname === `/${opposite}/account/learn/lesson`);
    await mount("video", { preferredMode: "video", initialContentId: "video" });
    assert.equal(await bar.count(), 1, "video uses the immersive learning header");
    assert.equal(await bar.evaluate(element => element.getBoundingClientRect().top), 0);
    assert.deepEqual(await bar.getByRole("link").allTextContents(), [copy.backToCourse, copy.myLearning]);
    assert.deepEqual(saveFeedback, []);
    assert.deepEqual(errors, []);
    await page.close();
  } } finally { await browser.close(); }
});
