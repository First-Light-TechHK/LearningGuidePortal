import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { getMessages } from "../../lib/i18n/messages";
import { resolveLessonEntry } from "../../services/lessonEntryPolicy";
import type { LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

test("entitled Lesson restores video and paragraph positions without video or text position labels", async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PreviewLessonView} from './components/portal/PreviewLessonView';import {LearningRoom} from './components/portal/LearningRoom';import {getMessages} from './lib/i18n/messages';const root=createRoot(document.getElementById('root'));window.mount=props=>flushSync(()=>root.render(props.room?<LearningRoom key={props.key} {...props} copy={getMessages(props.locale).learning}/>:<PreviewLessonView key={props.key} {...props}/>));` },
    bundle: true, write: false, outfile: "progress.js", platform: "browser", jsx: "automatic", loader: { ".css": "local-css", ".woff2": "dataurl" }, external: ["/portal/*"],
    plugins: [{ name: "next", setup(b) {
      b.onResolve({ filter: /Course(Model|Pdf)Preview$/ }, args => ({ path: args.path, namespace: "mock" }));
      b.onResolve({ filter: /^next\// }, args => ({ path: args.path, namespace: "mock" }));
      b.onLoad({ filter: /.*/, namespace: "mock" }, a => ({ loader: "tsx", resolveDir: process.cwd(), contents:
        a.path.endsWith("Preview") ? "export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null"
          : a.path === "next/navigation" ? "export const useRouter=()=>({refresh(){},push(url){window.destination=url}})"
          : a.path === "next/dynamic" ? "export default ()=>()=>null"
          : "import React from 'react';export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
    } }],
  });
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try { for (const locale of ["en-GB", "zh-CN"] as const) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    const writes: any[] = [];
    const owners: { path: string; owner: string }[] = [];
    let bookmarkFailure: number | undefined;
    let resync: LessonBookmarkSnapshot | undefined;
    await page.route("http://progress.test/**", async route => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith("/api/study/") || pathname.endsWith("/learning-mode")) {
        owners.push({ path: pathname, owner: route.request().headers()["x-lg-expected-user"] });
      }
      if (pathname === "/api/study/bookmarks") {
        if (route.request().method() === "GET") return route.fulfill({ json: { ok: true, data: resync } });
        const input = route.request().postDataJSON(); writes.push(input);
        if (bookmarkFailure) return route.fulfill({ status: bookmarkFailure, json: { ok: false, error: "stale_bookmark" } });
        return route.fulfill({ json: { ok: true, data: { ...input, revision: input.expectedRevision + 1, updatedAt: new Date().toISOString(), lpNumber: input.mode === "video" && input.positionMs >= 30_000 ? "1.2" : "1.1" } } });
      }
      if (pathname.includes("learning-mode")) return route.fulfill({json:{ok:true,data:{courseId:"course",mode:route.request().postDataJSON().mode,position:{lessonId:"lesson",contentId:"t1"}}}});
      if (pathname.startsWith("/api/")) return route.fulfill({json:{ok:true,record:{}}});
      if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join("public", pathname)), contentType: pathname.endsWith(".svg") ? "image/svg+xml" : "image/jpeg" });
      if (pathname.endsWith(".mp4")) return route.fulfill({status:404,body:""});
      return route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' });
    });
    await page.goto("http://progress.test");
    for (const file of ["app/styles.css", "app/portal-design.css"]) await page.addStyleTag({ content: await readFile(file, "utf8") });
    await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
    await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
    const contents = [
      {id:"v1",type:"video",title:"First video LP",mode:"lecture",url:"/video.mp4",startSeconds:10,nodes:[]},
      {id:"v2",type:"video",title:"Second video LP",mode:"lecture",url:"/video.mp4",startSeconds:30,nodes:[]},
      {id:"t1",type:"text",title:"Reading",mode:"lecture",html:Array.from({length:60},(_,i)=>`<p>Paragraph ${i}. Reading resumes at the same paragraph across devices and display widths.</p>`).join(""),exhibitMode:"authored",nodes:[]},
    ];
    contents.push({ ...contents[2], id: "t2", title: "Next chapter" });
    const bookmarkSnapshot: LessonBookmarkSnapshot = {versions:{lesson:{video:"v",text:"t"}},bookmarks:{lesson:{
      video:{mode:"video",contentId:"v2",positionMs:45555,contentVersion:"v",revision:1,clientEventId:"previous-video",updatedAt:"2026-01-02T00:00:00Z",lpNumber:"1.2"},
      text:{mode:"text",contentId:"t1",paragraphId:"t1:paragraph:15",contentVersion:"t",revision:1,clientEventId:"previous-text",updatedAt:"2026-01-01T00:00:00Z",lpNumber:"1.1"},
    }}};
    const props={key:"lesson",locale,courseId:"course",courseTitle:"Course",category:"Science",description:"",lesson:{id:"lesson",title:"Lesson",durationMinutes:10,body:"",contents},outline:[{id:"lesson",number:"01",title:"Lesson",href:"/lesson",modes:["video","text"]}],poster:"",entitled:true,bookmarkRestore:"lp",initialCompleted:false,nextHref:null,preferredMode:"video",initialContentId:"v2",bookmarkSnapshot,bookmarkOwnerId:"owner"};
    await page.evaluate(props=>(window as any).mount(props),props);
    await page.locator("video").evaluate(element=>{Object.defineProperty(element,"duration",{configurable:true,value:100});Object.defineProperty(element,"readyState",{configurable:true,value:4});element.dispatchEvent(new Event("loadedmetadata"));});
    await page.waitForFunction(()=>Math.abs(document.querySelector('video')!.currentTime-45.555)<.001);
    assert.equal(await page.locator('[data-lesson-bookmark]').count(),0,"saved video positions do not add a sidebar label");
    assert.equal(await page.getByText(getMessages(locale).lessonBookmark.video.replace("{lp}","1.2"),{exact:true}).count(),0);
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await page.waitForTimeout(100);
    assert.equal(writes.length, 0, "restoring a saved video position does not send a duplicate checkpoint");
    const select=page.getByRole('combobox',{name:getMessages(locale).previewVideoDesign.learningMode});
    await select.click();await page.getByTitle(getMessages(locale).previewVideoDesign.textMode,{exact:true}).last().click();
    const paragraph=page.locator('[data-text-point-id="t1"]');
    await paragraph.waitFor();
    // Switching modes resumes that mode's saved paragraph, even when the
    // initial video entry used an LP-level restore.
    await page.waitForFunction(() => {
      const saved = document.querySelectorAll('[data-text-point-id="t1"] .la-prose p')[15];
      const top = Math.max(0, ...Array.from(document.querySelectorAll("[data-learning-header], [data-reading-toolbar]"), element => element.getBoundingClientRect().bottom));
      return saved && Math.abs(saved.getBoundingClientRect().top - top - 12) < 3;
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
    assert.equal(writes.filter(write => write.mode === "text").length, 0, "restoring the saved paragraph does not issue another write");
    const textCheckpoint = page.waitForResponse(response => response.url().endsWith('/api/study/bookmarks') && response.request().postDataJSON()?.mode === 'text');
    await paragraph.locator(".la-prose p").nth(23).evaluate(element => window.scrollTo(0, element.getBoundingClientRect().top + scrollY - Math.max(0, ...Array.from(document.querySelectorAll("[data-learning-header], [data-reading-toolbar]"), bar => bar.getBoundingClientRect().bottom)) + 2));
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    const savedText = (await (await textCheckpoint).json()).data;
    assert.equal(savedText.lpNumber, '1.1', 'text position still saves without a sidebar label');
    assert.equal(savedText.anchorVersion, 2, 'text checkpoints use v2 block anchors');

    assert.equal(writes.at(-1).paragraphId,"t1:paragraph:23");
    assert.equal(await page.locator('[data-lesson-bookmark]').count(),0);
    assert.equal(await page.getByText(getMessages(locale).lessonBookmark.text.replace('{lp}', '1.1'), { exact: true }).count(), 0);
    // A stale checkpoint must not interrupt Lesson browsing with a save/reload notice.
    resync = { ...bookmarkSnapshot, bookmarks: { lesson: { ...bookmarkSnapshot.bookmarks.lesson, text: {
      ...savedText, revision: savedText.revision + 1, paragraphId: "t1:paragraph:24", clientEventId: "newer-tab",
    } } } };
    bookmarkFailure = 409;
    const rejected = page.waitForResponse(response => response.url().endsWith('/api/study/bookmarks') && response.status() === 409);
    const revalidated = page.waitForResponse(response => response.url().includes('/api/study/bookmarks?courseId=course') && response.request().method() === "GET");
    await paragraph.locator('.la-prose p').last().evaluate(element => element.scrollIntoView());
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await rejected;
    await revalidated;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.getByText(getMessages(locale).lessonBookmark.saveError, { exact: true }).count(), 0);
    assert.equal(await page.getByRole('button', { name: getMessages(locale).lessonBookmark.reload, exact: true }).count(), 0);
    const rejectedWrite = writes.at(-1);
    bookmarkFailure = undefined;
    // Scrolling no longer saves by itself; a reflow after Shift must leave the newer device intact.
    const beforeShift = writes.length;
    await page.keyboard.press("Shift");
    await paragraph.locator(".la-prose p").nth(2).evaluate(element => {
      const placeholder = document.createElement("div");
      placeholder.style.height = "375px";
      element.before(placeholder);
    });
    await page.waitForTimeout(1100);
    assert.equal(writes.length, beforeShift, "reflow after Shift must leave the newer device intact");
    const nextSave = () => page.waitForResponse(response => response.url().endsWith('/api/study/bookmarks') && response.ok(), { timeout: 6000 });
    const afterConflict = nextSave();
    await page.getByRole("button", { name: /Next chapter/ }).click();
    await page.waitForFunction(() => {
      const point = document.querySelector('[data-text-point-id="t2"]');
      return point && point.getBoundingClientRect().top < innerHeight / 2;
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await afterConflict;
    assert.equal(writes.at(-1).contentId, "t2");
    assert.equal(writes.at(-1).expectedRevision, savedText.revision + 1);
    assert.equal(writes.at(-1).expectedLessonRevision, savedText.revision + 2);
    assert.notEqual(writes.at(-1).clientEventId, rejectedWrite.clientEventId);
    assert.equal(writes.filter(write => write.clientEventId === rejectedWrite.clientEventId).length, 1, "a rejected older position is never replayed");
    const backToReading = nextSave();
    await paragraph.locator(".la-prose p").nth(27).evaluate(element => window.scrollTo(0, element.getBoundingClientRect().top + scrollY - Math.max(0, ...Array.from(document.querySelectorAll("[data-learning-header], [data-reading-toolbar]"), bar => bar.getBoundingClientRect().bottom)) + 2));
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")));
    await backToReading;
    assert.equal(writes.at(-1).paragraphId, "t1:paragraph:27");
    await mkdir('test-results/lesson-bookmarks',{recursive:true});
    await page.screenshot({path:`test-results/lesson-bookmarks/${locale}-text-desktop.png`});
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await page.screenshot({path:`test-results/lesson-bookmarks/${locale}-text-mobile.png`});
    const reviewEntry = resolveLessonEntry({lessonId:'lesson',snapshot:bookmarkSnapshot,completed:true,courseMode:'text'});
    await page.evaluate(props=>(window as any).mount(props),{...props,...reviewEntry,key:'completed-reentry',initialCompleted:true});
    await page.locator('video').evaluate(element=>{Object.defineProperty(element,'duration',{configurable:true,value:100});Object.defineProperty(element,'readyState',{configurable:true,value:4});element.dispatchEvent(new Event('loadedmetadata'));});
    await page.waitForFunction(()=>Math.abs(document.querySelector('video')!.currentTime-45.555)<.001);
    assert.equal(await page.locator('video').getAttribute('data-bookmark-content-id'),'v2');
    assert.equal(await page.locator('[data-lesson-bookmark]').count(),0,"completed re-entry also omits the video position label");
    // Restoration suppresses writes until the next frame; seek only after that guard clears.
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
    const checkpoint = page.waitForResponse(response=>response.url().endsWith('/api/study/bookmarks')&&response.request().postDataJSON()?.positionMs===50_555);
    await page.locator('video').evaluate(element=>{(element as HTMLVideoElement).currentTime=50.555;element.dispatchEvent(new Event('timeupdate'));element.dispatchEvent(new Event('pause'));});
    const savedReview = (await (await checkpoint).json()).data;
    const reviewSnapshot = {...bookmarkSnapshot,bookmarks:{lesson:{...bookmarkSnapshot.bookmarks.lesson,video:savedReview}}};
    const reentry = resolveLessonEntry({lessonId:'lesson',snapshot:reviewSnapshot,completed:true,courseMode:'text'});
    await page.evaluate(props=>(window as any).mount(props),{...props,...reentry,key:'completed-saved-reentry',initialCompleted:true,bookmarkSnapshot:reviewSnapshot});
    await page.locator('video').evaluate(element=>{Object.defineProperty(element,'duration',{configurable:true,value:100});Object.defineProperty(element,'readyState',{configurable:true,value:4});element.dispatchEvent(new Event('loadedmetadata'));});
    await page.waitForFunction(()=>Math.abs(document.querySelector('video')!.currentTime-50.555)<.001);
    assert.equal(await page.locator('video').getAttribute('data-bookmark-content-id'),'v2');

    const targetSnapshot = { ...reviewSnapshot, bookmarks: { lesson: { ...reviewSnapshot.bookmarks.lesson,
      text: { ...bookmarkSnapshot.bookmarks.lesson.text!, updatedAt: "2099-01-01T00:00:00Z" },
    } } };
    const targetPath = `/${locale}/account/learn/course?lessonId=lesson`;
    const outline = [{ ...props.outline[0], href: targetPath }, { id: "second", number: "02", title: "Second lesson", href: `/${locale}/account/learn/course?lessonId=second`, modes: ["video", "text"] }, { id: "text-only", number: "03", title: "Text only", href: `/${locale}/account/learn/course?lessonId=text-only`, modes: ["text"] }];
    await page.evaluate(props => (window as any).mount(props), { ...props, key: "second-video", lesson: { ...props.lesson, id: "second" }, outline, bookmarkSnapshot: targetSnapshot });
    const target = page.getByRole("link", { name: /^01\s*Lesson$/ });
    const expectedTarget = `${targetPath}&viewMode=video&modeSwitch=1`;
    assert.equal(await target.getAttribute("href"), expectedTarget);
    assert.equal(await page.getByRole("link", { name: /^03\s*Text only$/ }).getAttribute("href"), `/${locale}/account/learn/course?lessonId=text-only&viewMode=text&modeSwitch=1`);
    await target.click();
    await page.waitForFunction(url => (window as any).destination === url, expectedTarget);
    const entryUrl = new URL(expectedTarget, "http://progress.test");
    const selectedEntry = resolveLessonEntry({ lessonId: "lesson", snapshot: targetSnapshot, completed: false,
      courseMode: "text", requestedMode: entryUrl.searchParams.get("viewMode") as "video", switchingMode: entryUrl.searchParams.get("modeSwitch") === "1" });
    assert.equal(selectedEntry.preferredMode, "video");
    assert.equal(selectedEntry.initialContentId, "v2", "the same-mode bookmark beats the newer text bookmark");
    assert.ok(owners.some(({ path }) => path.endsWith("/learning-mode")));
    assert.ok(owners.some(({ path }) => path.endsWith("/bookmarks")));
    assert.ok(owners.some(({ path }) => path.endsWith("/preview")));
    for (const { path, owner } of owners) assert.equal(owner, "owner", path);
    await page.close();
  }} finally { await browser.close(); }
});
