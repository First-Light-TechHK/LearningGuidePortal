import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";

test("video checkpoints every 10 seconds and on pause; text saves on leave and 3-minute fallback, never on scroll; v2 text anchors restore the visible line after reflow; preview saves nothing", async () => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import React,{useRef} from 'react'; import {createRoot} from 'react-dom/client'; import {flushSync} from 'react-dom';
    import {useLessonBookmarks} from './components/portal/useLessonBookmarks';
    function Harness(p){const root=useRef(null);const resume=useLessonBookmarks({root,courseId:'course',lessonId:p.lessonId||'lesson',mode:p.mode,enabled:p.enabled!==false,ownerId:'owner',initial:p.initial,contents:[],restorePolicy:p.restorePolicy,onRestoreContent:()=>{}});
      window.flushBookmark=resume.flush;
      return <div ref={root} style={{paddingTop:80}}>{p.mode==='video'?<video className="la-lesson-video" data-bookmark-content-id="v1"/>:
      <div data-text-reader data-bookmark-ready="true" style={{overflowY:'visible'}}><section data-text-point-id="t1"><div className="la-prose">{Array.from({length:12},(_,i)=><p key={i} data-paragraph={i} style={{minHeight:160,margin:0,lineHeight:'24px'}}>{i===5?<>{'Reading the first part of a long paragraph. '.repeat(20)}<strong data-line-marker="first">First marker</strong>{' More words for reflow at different widths. '.repeat(20)}<strong data-line-marker="second">Second marker</strong>{' More words after the markers. '.repeat(10)}</>:<>Paragraph {i}</>}</p>)}</div></section></div>}
      <output>{JSON.stringify(resume.bookmarks)}</output>{resume.error&&<div role="alert">Save failed</div>}</div>}
    const root=createRoot(document.getElementById('root'));window.mount=p=>flushSync(()=>root.render(<Harness key={p.key} {...p}/>));`,
  }, bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    const requests: any[] = []; let fail = false;
    await page.route("http://bookmark.test/**", route => {
      if (route.request().method() === "POST") {
        const body = route.request().postDataJSON(); requests.push(body);
        return route.fulfill({ status: fail ? 503 : 200, json: { ok: !fail, data: { ...body, revision: body.expectedRevision + 1, lpNumber: "1.1", updatedAt: new Date().toISOString() } } });
      }
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    });
    await page.goto("http://bookmark.test"); await page.addScriptTag({ content: bundle.outputFiles[0].text });
    const initial = { bookmarks: {}, versions: { lesson: { video: "video-version", text: "text-version" } } };
    const mount = (props: any) => page.evaluate(props => (window as any).mount(props), { initial, ...props });
    const video = async (time: number, event: string, paused = false) => page.locator("video").evaluate((element, args) => {
      for (const [key, value] of Object.entries({ currentTime: args.time, duration: 300, readyState: 4, paused: args.paused, seeking: false })) Object.defineProperty(element, key, { configurable: true, writable: true, value });
      element.dispatchEvent(new Event(args.event));
    }, { time, event, paused });
    await mount({ key: "video", mode: "video" });
    await page.clock.install();
    await video(1, "loadedmetadata", true);
    assert.equal(requests.length, 0);
    await video(12.345, "playing");
    await page.clock.runFor(9_999); assert.equal(requests.length, 0, "video saves at 10 seconds, not 30");
    await page.clock.runFor(1); await page.waitForFunction(() => document.querySelector("output")!.textContent!.includes('"revision":1'));
    assert.equal(requests[0].positionMs, 12_345);
    await video(8.123, "pause", true); await page.waitForFunction(() => document.querySelector("output")!.textContent!.includes('"revision":2'));
    assert.equal(requests.at(-1).positionMs, 8_123);
    const before = requests.length; await page.clock.runFor(60_000); assert.equal(requests.length, before);
    fail = true; await video(9.25, "playing"); await video(9.25, "pause", true); await page.getByRole("alert").waitFor();
    const failedId = requests.at(-1).clientEventId;
    fail = false; await page.evaluate(() => (window as any).flushBookmark());
    assert.equal(requests.at(-1).clientEventId, failedId, "failed writes retry idempotently");

    await mount({ key: "text", mode: "text" }); await page.clock.runFor(100);
    const paragraph = page.locator('[data-paragraph="5"]');
    const paragraphAt = (index: number) => page.locator(`[data-paragraph="${index}"]`);
    const scrollToTop = (locator: any, offset = 10) => locator.evaluate((element: Element, offset: number) => {
      window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY + offset);
    }, offset);
    const readLine = async (marker: string) => {
      const count = requests.length;
      await paragraph.locator(`[data-line-marker="${marker}"]`).evaluate(element => {
        window.scrollTo(0, element.getBoundingClientRect().top + window.scrollY + 4);
      });
      await page.clock.runFor(1000);
      assert.equal(requests.length, count, "text scrolling does not save on its own");
      await page.evaluate(() => (window as any).flushBookmark());
    };
    await readLine("first");
    assert.equal(requests.at(-1).anchorVersion, 2);
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:5");
    const first = requests.at(-1);
    await readLine("second");
    const second = requests.at(-1);
    assert.equal(second.paragraphId, first.paragraphId);
    assert.equal(second.anchorVersion, 2);
    assert.ok(first.textOffset > 0 && second.textOffset > first.textOffset, "scrolling within a paragraph advances its character offset");
    const text = { ...second, revision: 2, updatedAt: new Date().toISOString(), lpNumber: "1.1" };
    const savedScroll = await page.evaluate(() => scrollY);
    await mount({ key: "away", mode: "video" });
    await page.evaluate(() => window.scrollTo(0, 0));
    await mount({ key: "text-restored", mode: "text", initial: { ...initial, bookmarks: { lesson: { text } } } });
    await page.clock.runFor(100);
    assert.ok(Math.abs(await page.evaluate(() => scrollY) - savedScroll) <= 1, "same layout restores the original position within the line");
    await page.evaluate(() => (window as any).flushBookmark());
    await mount({ key: "away-before-reflow", mode: "video" });
    await page.setViewportSize({ width: 390, height: 680 });
    await page.waitForFunction(() => window.innerWidth === 390);
    await page.evaluate(() => window.scrollTo(0, 0));
    await mount({ key: "text-reflowed", mode: "text", initial: { ...initial, bookmarks: { lesson: { text } } } });
    await page.clock.runFor(100);
    const reflowedLine = await paragraph.evaluate((element, index: number) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
        if (index >= node.length) { index -= node.length; continue; }
        const range = document.createRange();
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        return range.getBoundingClientRect().top;
      }
      throw new Error("Saved character is missing from the paragraph");
    }, text.textOffset);
    assert.ok(Math.abs(reflowedLine + text.lineOffsetPx) <= 1, "the saved character's line stays at the reader top after wrapping");
    const legacyText = { mode: "text", contentId: text.contentId, paragraphId: text.paragraphId, contentVersion: text.contentVersion, revision: text.revision };
    await mount({ key: "legacy-text", mode: "text", initial: { ...initial, bookmarks: { lesson: { text: legacyText } } } });
    await page.clock.runFor(100);
    assert.ok(Math.abs(await paragraph.evaluate(element => element.getBoundingClientRect().top) - 12) < 2, "an older bookmark still restores the paragraph beginning");
    await paragraph.evaluate(element => window.scrollTo(0, scrollY + element.getBoundingClientRect().top - 8));
    await page.clock.runFor(1000);
    await page.evaluate(() => (window as any).flushBookmark());
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:5", "spacing after the previous paragraph belongs to the next visible text line");
    assert.equal(requests.at(-1).textOffset, 0);
    await mount({ key: "text-lp", mode: "text", restorePolicy: "lp", initial: { ...initial, bookmarks: { lesson: { text } } } });
    await page.clock.runFor(100);
    assert.ok(Math.abs(await page.locator('[data-text-point-id="t1"]').evaluate(element => element.getBoundingClientRect().top) - 12) < 2, "text resumes at the LP heading");

    // Text saves every 3 minutes as a fallback and on visibility changes, page hide, and teardown.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await mount({ key: "text-fallback", mode: "text" });
    await page.clock.runFor(100);
    const fallbackStart = requests.length;
    await scrollToTop(paragraphAt(1));
    await page.clock.runFor(179_899);
    assert.equal(requests.length, fallbackStart, "text does not save before the 3-minute fallback");
    const fallbackResponse = page.waitForResponse(response => response.url().endsWith("/api/study/bookmarks") && response.request().method() === "POST");
    await page.clock.runFor(1);
    await fallbackResponse;
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:1");
    assert.equal(requests.at(-1).anchorVersion, 2);
    const afterFallback = requests.length;
    await scrollToTop(paragraphAt(2));
    await page.clock.runFor(1000);
    assert.equal(requests.length, afterFallback, "scrolling a second time still does not save");
    const visibilityResponse = page.waitForResponse(response => response.url().endsWith("/api/study/bookmarks") && response.request().method() === "POST");
    await page.evaluate(() => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await visibilityResponse;
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:2", "hiding the page flushes the current reading position");
    await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" }); });
    const afterVisibility = requests.length;
    await scrollToTop(paragraphAt(3));
    await page.clock.runFor(1000);
    assert.equal(requests.length, afterVisibility);
    const pagehideResponse = page.waitForResponse(response => response.url().endsWith("/api/study/bookmarks") && response.request().method() === "POST");
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await pagehideResponse;
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:3", "pagehide flushes the current reading position");
    await scrollToTop(paragraphAt(4));
    await page.evaluate(() => window.dispatchEvent(new Event("scroll")));
    await page.clock.runFor(1000);
    const cleanupSave = page.waitForResponse(response => response.url().endsWith("/api/study/bookmarks") && response.request().method() === "POST");
    await mount({ key: "away-cleanup", mode: "video" });
    await cleanupSave;
    assert.equal(requests.at(-1).paragraphId, "t1:paragraph:4", "leaving the Lesson flushes the current reading position");

    await mount({ key: "completed-start", mode: "video", restorePolicy: "start", initial: { ...initial, bookmarks: { lesson: { video: { mode: "video", contentId: "v1", positionMs: 88000, contentVersion: "video-version", revision: 1 } } } } });
    await video(10, "loadedmetadata", true);
    assert.equal(await page.locator('video').evaluate(element => (element as HTMLVideoElement).currentTime), 0, "an explicit start policy ignores saved positions");
    await mount({ key: "preview", mode: "video", enabled: false });
    const previewCount = requests.length;
    await video(88, "playing"); await page.clock.runFor(30_000); await video(90, "pause", true);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    assert.equal(requests.length, previewCount);
  } finally { await browser.close(); }
});
