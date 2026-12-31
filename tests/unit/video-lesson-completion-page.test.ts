import { getMessages } from "../../lib/i18n/messages";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";

test("video pages always offer entitled manual completion, isolate content, save explicitly and retry failures", async () => {
  const bundle = await build({
    stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PreviewLessonView} from './components/portal/PreviewLessonView';import {LearningRoom} from './components/portal/LearningRoom';import {getMessages} from './lib/i18n/messages';const root=createRoot(document.getElementById('root'));window.mount=props=>flushSync(()=>root.render(props.room ? <LearningRoom key={props.key} {...props} copy={getMessages(props.locale).learning}/> : <PreviewLessonView key={props.key} {...props}/>));`,resolveDir:process.cwd(),loader:"tsx"},
    bundle:true,write:false,outfile:"completion.js",platform:"browser",jsx:"automatic",external:["/portal/*"],loader:{".css":"local-css", ".woff2": "dataurl"},define:{"process.env.NODE_ENV":'"production"'},
    plugins:[{name:"next",setup(builder){
      builder.onResolve({filter:/Course(Model|Pdf)Preview$/},args=>({path:args.path,namespace:"unrelated"}));
      builder.onLoad({filter:/.*/,namespace:"unrelated"},()=>({contents:"export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null;"}));
      builder.onResolve({filter:/^next\/(image|link|navigation|dynamic)$/},args=>({path:args.path,namespace:"next"}));
      builder.onLoad({filter:/.*/,namespace:"next"},args=>({resolveDir:process.cwd(),loader:"tsx",contents:args.path === "next/navigation" ? "export function useRouter(){return {refresh(){window.refreshed=true},push(href){window.navigated=href}}}" : args.path === "next/dynamic" ? "export default function dynamic(){return ()=>null}" : args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...props}){return <a {...props}/>;}" : "import React from 'react';export default function Image({unoptimized,...props}){return <img {...props}/>;}"}));
    }}],
  });
  await mkdir("test-results/video-completion",{recursive:true});
  const browser = await chromium.launch();
  const lesson = {id:"lesson",title:"Looking closely",body:"Public lesson.",durationMinutes:2,contents:[{id:"video",title:"Observe composition",type:"video",mode:"lecture",url:"/video-fixture.mp4",nodes:[]},{id:"video-2",title:"Second video",type:"video",mode:"lecture",url:"/video-other.mp4",nodes:[]},{id:"text",title:"Read visual cues",type:"text",mode:"lecture",html:`${Array.from({length:15},(_,index)=>`<p>Text lesson paragraph ${index + 1}. ${"Reading visual cues carefully. ".repeat(8)}</p>`).join("")}`,nodes:[]}]};
  try {
    for (const locale of ["en-GB","zh-CN"] as const) {
      const page = await browser.newPage({viewport:{width:1440,height:1024}});
      let fail = false; const completions: unknown[] = [], outlineCompletions: unknown[] = [];
      const bookmarkWrites: any[] = [], order: string[] = [];
      const completionOwners: string[] = [];
      let bookmarkGate: Promise<void> | undefined, releaseBookmark: (() => void) | undefined;
      const assessments = new Map<string, unknown>();
      await page.route("http://completion.test/**",async route=>{
        const url = new URL(route.request().url());
        if (url.pathname === "/api/ai-tutor" && route.request().method() === "GET") {
          const mode = url.searchParams.get("mode") === "socratic" ? "socratic" : "lecture";
          return route.fulfill({ json: { ok: true, conversation: { id: "conversation-completion", mode, messages: [] }, welcome: "" } });
        }
        if(url.pathname.includes("/assessments/")) {
          if(route.request().method()==="PUT") {
            const body=route.request().postDataJSON();
            assessments.set(url.pathname,{version:body.expectedVersion+1,attempt:body.attempt,completedAt:null});
          }
          return route.fulfill({json:{ok:true,data:assessments.get(url.pathname)||null}});
        }
        if(url.pathname === "/api/study/bookmarks" && route.request().method() === "POST") {
          const body = route.request().postDataJSON(); bookmarkWrites.push(body); order.push("bookmark");
          if (bookmarkGate) await bookmarkGate;
          return route.fulfill({json:{ok:true,data:{...body,revision:body.expectedRevision+1,updatedAt:new Date().toISOString(),lpNumber:"1.2"}}});
        }
        if(url.pathname.startsWith("/api/study/")) {
          const body=route.request().postDataJSON();if(body.event === "complete"){completionOwners.push(route.request().headers()["x-lg-expected-user"]);order.push("complete");(body.completeLesson ? outlineCompletions : completions).push(body);}
          return route.fulfill({status:body.event === "complete" && fail ? 403 : 200,contentType:"application/json",body:'{"record":{}}'});
        }
        if(url.pathname.startsWith("/portal/"))return route.fulfill({body:await readFile(path.join("public",url.pathname)),contentType:url.pathname.endsWith(".svg") ? "image/svg+xml" : "image/jpeg"});
        if(url.pathname.endsWith("mp4"))return route.fulfill({status:404,body:""});
        return route.fulfill({contentType:"text/html",body:'<div id="root"></div>'});
      });
      await page.goto(`http://completion.test/${locale}/portal/courses/course/public-lesson`);
      for(const file of ["app/styles.css","app/portal-design.css"])await page.addStyleTag({content:await readFile(file,"utf8")});
      await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
      for(const weight of [400,500,600,700]){const font=(await readFile(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`)).toString("base64");await page.addStyleTag({content:`@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font});font-weight:${weight}}`});}
      await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
      const mount=(key:string,entitled=true,room=false,initialCompleted=false,nextHref:string|null=null,completedContentIds?:string[],extra:Record<string,unknown>={})=>page.evaluate(props=>(window as unknown as {mount:(props:unknown)=>void}).mount(props),{locale,key,room,lesson,initialCompleted,completedContentIds,courseId:"course",courseTitle:"The Art of Seeing",category:"Art",description:"Observe with attention, curiosity and confidence.",poster:"/portal/course-study.jpg",outline:[{id:"lesson",number:"01",title:lesson.title,href:"/lesson"}],nextHref,entitled,...extra,trialGate:entitled ? undefined : {pricingHref:"/subscription",recommendations:[],videoLimitSeconds:60}});
      const progress=async (time:number,duration=100)=>{await page.locator("video").waitFor();await page.locator("video").evaluate((element,{time,duration})=>{Object.defineProperty(element,"duration",{configurable:true,value:duration});Object.defineProperty(element,"currentTime",{configurable:true,writable:true,value:time});element.dispatchEvent(new Event("timeupdate",{bubbles:true}));},{time,duration});};
      const bar=page.getByRole("region",{name:locale === "zh-CN" ? "课时完成提示" : "Lesson completion"});
      await mount("early-manual");await bar.waitFor();
      const markComplete=()=>bar.getByRole("button",{name:getMessages(locale).videoCompletion.markComplete,exact:true});
      assert.equal(await markComplete().isEnabled(),true,"manual completion is available before metadata or playback");
      assert.equal(completions.length,0,"showing the button must not save completion");
      assert.equal(await bar.locator('img').count(),0,"incomplete Lessons show no completion icon");
      assert.equal(await page.locator('[data-text-completion]').count(),0,'video has no duplicate action below the player');
      assert.equal(await markComplete().locator('xpath=ancestor::header').count(),1,'manual completion is inside the lesson header');
      assert.equal((await bar.textContent())!.includes('%'),false,'video header hides progress');
      await page.screenshot({path:`test-results/video-completion/${locale}-initial.png`,fullPage:true});
      await markComplete().click();await page.getByRole("dialog").waitFor();
      assert.equal(await bar.locator('img[src$="check-filled.svg"]').count(),1,"successful manual completion shows the completed icon");
      assert.equal((completions[0] as {seconds:number}).seconds,0);
      assert.equal((completions[0] as {contentId:string}).contentId,"video");
      await page.keyboard.press("Escape");completions.length=0;
      await mount("entitled");await progress(97.99);assert.equal(await bar.count(),1);
      assert.equal(await bar.locator('img').count(),0,"playback below completion does not show a check icon");
      assert.equal(await page.locator('a[href*="/understanding?"]').getAttribute("href"),`/${locale}/portal/courses/course/understanding?lessonId=lesson&from=preview`);
      assert.equal(await page.locator('a[href="/en-GB/subscription?courseId=course"],a[href="/zh-CN/subscription?courseId=course"]').count(),0);
      await page.evaluate(`(()=>{let fullscreen=document.body;Object.defineProperty(document,"fullscreenElement",{configurable:true,get:()=>fullscreen});document.exitFullscreen=async()=>{fullscreen=null;window.fullscreenExited=true;};})()`);
      await progress(98);await bar.waitFor();assert.equal(await page.evaluate(()=>Boolean((window as unknown as {fullscreenExited:boolean}).fullscreenExited)),false,"button visibility must not exit fullscreen");await page.waitForFunction(() => document.querySelector("[data-completed=true]"));assert.equal(completions.length,1,"98 percent saves Lesson completion silently");
      assert.equal(await bar.locator('img[src$="check-filled.svg"]').count(),1,"accepted automatic completion shows the completed icon");
      const box=(await bar.boundingBox())!;assert.ok(box.height < 60);
      const headingBox=(await page.getByRole("heading",{name:lesson.title,exact:true}).boundingBox())!;assert.ok(box.x > headingBox.x);assert.ok(Math.abs(box.y-headingBox.y)<20);
      await page.screenshot({path:`test-results/video-completion/${locale}-98.png`,fullPage:true});
      assert.equal(await bar.getByRole("button").count(),0);
      await progress(100); assert.equal(await page.getByRole("dialog").count(),0,"seeking to the end must not complete a lesson");
      await page.locator("video").evaluate(element=>{element.dispatchEvent(new Event("ended"));element.dispatchEvent(new Event("ended"));});
      await page.getByRole("dialog").waitFor(); assert.equal(completions.length,1,"ended after Keep watching saves once");
      await page.waitForFunction(()=> (window as unknown as {fullscreenExited:boolean}).fullscreenExited===true);
      await page.getByRole("dialog").getByRole("heading",{name:getMessages(locale).lessonCompleted.nextActionTitle,exact:true}).waitFor();
      assert.equal(await page.getByRole("dialog").getByRole("button",{name:getMessages(locale).lessonCompleted.nextLesson,exact:true}).count(),0);
      await page.screenshot({path:`test-results/video-completion/${locale}-complete-course.png`,fullPage:true});
      assert.equal((completions[0] as {learningMode:string}).learningMode,"video");
      assert.ok((completions[0] as {contentId:string}).contentId);
      await page.getByRole("dialog").getByRole("button",{name:new RegExp(getMessages(locale).lessonCompleted.completeCourse)}).click();
      await page.waitForFunction(expected=>(window as unknown as {navigated:string}).navigated===expected,`/${locale}/account/my-learning`);
      completions.length=0;
      await mount("retry",true,false,false,`/${locale}/account/learn/course?lessonId=next`);await progress(20);await bar.waitFor();fail=true;
      assert.equal(await page.locator(`a[href="/${locale}/account/learn/course?lessonId=next"]`).count(),0,"video playback omits the standalone continuation link");
      const complete=bar.getByRole("button",{name:getMessages(locale).videoCompletion.markComplete,exact:true});
      await complete.click();await bar.getByRole("alert").waitFor();assert.equal(await complete.isEnabled(),true);
      fail=false;await complete.click();
      await page.getByRole("dialog").waitFor();
      assert.equal(await bar.getAttribute("data-completed"),"true");
      assert.equal(await markComplete().count(),0);
      const modal=page.getByRole("dialog");
      await modal.getByRole("heading",{name:getMessages(locale).lessonCompleted.nextActionTitle,exact:true}).waitFor();
      assert.equal(await modal.getByRole("button",{name:getMessages(locale).lessonCompleted.nextLesson,exact:true}).count(),1);
      assert.equal(await modal.getByRole("button").count(),4);
      assert.equal(await modal.locator("#lesson-completed-description").evaluate(element=>getComputedStyle(element).backgroundColor),"rgba(0, 0, 0, 0)");
      const modalBox=(await modal.boundingBox())!;assert.equal(modalBox.width,720);assert.ok(modalBox.height>0 && modalBox.height<=1024-32);
      for(const [file,width] of [["knowledge-v2",26],["application-v2",24],["arrow-right",18],["close-v2",18]] as const) {
        const icons=modal.locator(`img[src$="/${file}.svg"]`);
        for(const icon of await icons.all())assert.equal((await icon.boundingBox())!.width,width);
      }
      await page.screenshot({path:`test-results/video-completion/${locale}-completed-dialog.png`,fullPage:true});
      assert.equal(await page.getByRole("dialog").locator("img").evaluateAll(images=>images.every(image=>(image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth>0)),true);
      await page.getByRole("dialog").getByRole("button",{name:new RegExp(getMessages(locale).lessonCompleted.application)}).click(); await page.getByRole("dialog").getByRole("textbox").waitFor(); await page.getByRole("dialog").getByRole("button").first().click(); await page.getByRole("dialog").getByRole("heading",{name:getMessages(locale).lessonCompleted.nextActionTitle,exact:true}).waitFor();
      await page.setViewportSize({width:390,height:844}); await page.screenshot({path:`test-results/video-completion/${locale}-completed-mobile.png`,fullPage:true});
      assert.equal(await page.getByRole("dialog").evaluate(element=>element.scrollWidth>element.clientWidth || element.getBoundingClientRect().right>innerWidth),false);
      fail=true;
      await page.getByRole("dialog").getByRole("button").last().click();
      await bar.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("dialog").count(),0,"a failed continuation returns to the video with a retry action");
      fail=false;await bar.getByRole("button",{name:getMessages(locale).assessmentRecords.retry,exact:true}).click();
      await page.waitForFunction(expected=>(window as unknown as {navigated:string}).navigated===expected,`/${locale}/account/learn/course?lessonId=next`);
      await page.setViewportSize({width:1440,height:1024});
      assert.equal(await page.evaluate(()=>(window as unknown as {navigated:string}).navigated),`/${locale}/account/learn/course?lessonId=next`);
      assert.equal(completions.length,2);assert.equal((completions[0] as {clientEventId:string}).clientEventId,(completions[1] as {clientEventId:string}).clientEventId);
      assert.equal((outlineCompletions.at(-1) as {learningMode:string}).learningMode,"video");
      assert.deepEqual(outlineCompletions.at(-1),outlineCompletions.at(-2),"video continuation retries the same whole-lesson operation");
      await mount("ended-retry"); fail=true; await progress(98); await bar.getByRole("alert").waitFor();
      assert.equal(await bar.locator('img').count(),0,"failed completion does not show a success icon");
      await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended")));
      await page.getByRole("alert").waitFor(); assert.equal(await page.getByRole("dialog").count(),0);
      fail=false; await bar.getByRole("button").click(); await page.getByRole("dialog").waitFor();
      await page.keyboard.press("Escape"); assert.equal(await page.getByRole("dialog").count(),0);
      await mount("switch");await progress(98);await page.waitForFunction(() => document.querySelector("[data-completed=true]"));
      await page.getByRole("button",{name:"1.2 Second video",exact:true}).click();await bar.waitFor();assert.equal(await bar.getAttribute("data-completed"),"true");
      await progress(98);await bar.waitFor();await page.setViewportSize({width:390,height:844});
      await page.screenshot({path:`test-results/video-completion/${locale}-mobile.png`,fullPage:true});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      await mount("preview",false);await page.getByRole('button',{name:getMessages(locale).previewAccess.choosePlan,exact:true}).waitFor();await progress(58,59);assert.equal(await bar.count(),0);
      await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended"))); assert.equal(await page.getByRole("dialog").count(),0,"unentitled previews never show completion dialog");
      const savedCount=completions.length;
      await mount("completed",true,false,true);await progress(36.749,37.5);assert.equal(await bar.count(),1);await progress(36.75,37.5);await bar.waitFor();
      assert.equal(await markComplete().count(),0);assert.equal(await bar.getAttribute("data-completed"),"true");await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended")));await page.getByRole("dialog").waitFor();assert.equal(completions.length,savedCount);await page.keyboard.press("Escape");
      await mount("per-content",true,false,true,null,["video"]);
      await bar.waitFor();assert.equal(await bar.getAttribute("data-completed"),"true");
      await page.getByRole("button",{name:"1.2 Second video",exact:true}).click();
      await bar.waitFor();assert.equal(await bar.getAttribute("data-completed"),"true","Lesson completion is shared across points");
      assert.equal(await markComplete().count(),0);
      await progress(30);assert.equal(await bar.count(),1);
      await progress(98);await bar.waitFor();assert.equal(await bar.getAttribute("data-completed"),"true");
      await mount("text-only-completed",true,false,true,null,["text"]);
      await progress(10);assert.equal(await bar.getAttribute("data-completed"),"true","text completion is shared with video");
      await page.setViewportSize({width:1440,height:1024}); await mount("room",true,true,false,`/${locale}/account/learn/course?lessonId=next`);await bar.waitFor();assert.equal(await markComplete().isEnabled(),true);
      await bar.getByRole("button",{name:getMessages(locale).videoCompletion.markComplete,exact:true}).click();
      await page.getByRole("dialog").waitFor();
      assert.ok((await bar.textContent())!.includes(getMessages(locale).learning.completed));
      assert.equal(await bar.getByRole("button").count(),0);
      const roomModal=page.getByRole("dialog");
      assert.equal(await roomModal.getByRole("button").count(),4);
      const roomModalBox=(await roomModal.boundingBox())!;assert.equal(roomModalBox.width,720);assert.ok(roomModalBox.height>0 && roomModalBox.height<=1024-32);
      for(const [file,width] of [["knowledge-v2",26],["application-v2",24],["arrow-right",18],["close-v2",18]] as const) {
        const icons=roomModal.locator(`img[src$="/${file}.svg"]`);
        for(const icon of await icons.all())assert.equal((await icon.boundingBox())!.width,width);
      }
      await page.screenshot({path:`test-results/video-completion/${locale}-room-completed-dialog.png`,fullPage:true});
      assert.equal(await page.getByRole("dialog").locator("img").evaluateAll(images=>images.every(image=>(image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth>0)),true);
      await page.getByRole("dialog").getByRole("button",{name:new RegExp(getMessages(locale).lessonCompleted.application)}).click(); await page.getByRole("dialog").getByRole("textbox").waitFor(); await page.getByRole("dialog").getByRole("button").first().click(); await page.getByRole("dialog").getByRole("heading",{name:getMessages(locale).lessonCompleted.nextActionTitle,exact:true}).waitFor();
      await page.setViewportSize({width:390,height:844}); await page.screenshot({path:`test-results/video-completion/${locale}-room-completed-mobile.png`,fullPage:true});
      assert.equal(await page.getByRole("dialog").evaluate(element=>element.scrollWidth>element.clientWidth || element.getBoundingClientRect().right>innerWidth),false);
      await page.getByRole("dialog").getByRole("button").last().click();
      await page.setViewportSize({width:1440,height:1024});
      assert.equal(await page.evaluate(()=>(window as unknown as {navigated:string}).navigated),`/${locale}/account/learn/course?lessonId=next`);
      await mount("last"); await progress(98); await page.waitForFunction(() => document.querySelector("[data-completed=true]")); await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended"))); await page.getByRole("dialog").waitFor(); await page.getByRole("dialog").getByRole("button").last().click(); await page.waitForFunction(expected=>(window as unknown as {navigated:string}).navigated===expected,`/${locale}/account/my-learning`);
      const effectiveLanguage = locale === "en-GB" ? "zh-CN" : "en-GB";
      await page.evaluate(()=>{(window as unknown as {navigated?:string}).navigated=undefined;});
      completions.length=0; bookmarkWrites.length=0; order.length=0;
      await mount("ended-next",true,false,false,`/${locale}/account/learn/course?lessonId=next`,undefined,{learningLanguage:effectiveLanguage});
      await progress(50);
      await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended")));
      await page.waitForFunction(expected=>(window as unknown as {navigated:string}).navigated===expected,`/${locale}/account/learn/course?lessonId=next`);
      assert.equal(completions.length,1);
      assert.equal(await page.getByRole("dialog").count(),0,"ended on a non-final Lesson advances without a completion dialog");
      assert.equal((completions[0] as {contentLanguage:string}).contentLanguage,effectiveLanguage,"completion records the effective learning language");
      assert.match((completions[0] as {clientEventId:string}).clientEventId,new RegExp(`_${effectiveLanguage}_`));
      await page.evaluate(()=>{(window as unknown as {navigated?:string}).navigated=undefined;});
      completions.length=0; bookmarkWrites.length=0; order.length=0;
      await mount("ended-failed",true,false,false,`/${locale}/account/learn/course?lessonId=next`);
      await progress(30); fail=true;
      await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended")));
      await bar.getByRole("alert").waitFor();
      assert.equal(await page.getByRole("dialog").count(),0);
      assert.equal(await page.evaluate(()=>(window as unknown as {navigated?:string}).navigated),undefined,"a failed ended completion must not navigate");
      fail=false;
      await markComplete().click();
      await page.getByRole("dialog").waitFor();
      assert.equal(await page.evaluate(()=>(window as unknown as {navigated?:string}).navigated),undefined,"manual completion still opens the completion dialog");
      await page.keyboard.press("Escape");
      await page.evaluate(()=>{(window as unknown as {navigated?:string}).navigated=undefined;});
      completions.length=0; bookmarkWrites.length=0; order.length=0;
      await mount("98-ended-next",true,false,false,`/${locale}/account/learn/course?lessonId=next`,undefined,{learningLanguage:effectiveLanguage});
      await progress(98); await page.waitForFunction(() => document.querySelector("[data-completed=true]"));
      assert.equal(completions.length,1);
      await page.locator("video").evaluate(element=>element.dispatchEvent(new Event("ended")));
      await page.waitForFunction(expected=>(window as unknown as {navigated:string}).navigated===expected,`/${locale}/account/learn/course?lessonId=next`);
      assert.equal(completions.length,1,"98 percent completion is not saved twice");
      assert.equal(await page.getByRole("dialog").count(),0);
      completions.length=0; outlineCompletions.length=0; bookmarkWrites.length=0; order.length=0;
      bookmarkGate = new Promise<void>(resolve => { releaseBookmark = resolve; });
      completionOwners.length = 0;
      await mount("manual-flush",true,false,false,null,undefined,{learningLanguage:effectiveLanguage,bookmarkOwnerId:"owner",bookmarkSnapshot:{bookmarks:{},versions:{lesson:{video:"video-version",text:"text-version"}}}});
      await page.locator("video").waitFor();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      await page.locator("video").evaluate(element=>element.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true})));
      await progress(20);
      const bookmarkRequest = page.waitForRequest(request=>request.url().endsWith("/api/study/bookmarks") && request.method()==="POST");
      await markComplete().click();
      await bookmarkRequest;
      assert.equal(order.join(","),"bookmark","manual completion waits for the checkpoint flush");
      assert.equal(completions.length,0,"the complete event waits until the checkpoint is acknowledged");
      releaseBookmark!(); bookmarkGate = undefined;
      await page.getByRole("dialog").waitFor();
      assert.equal(completions.length,1);
      assert.equal((completions[0] as {contentLanguage:string}).contentLanguage,effectiveLanguage);
      assert.equal(bookmarkWrites[0].language,effectiveLanguage);
      assert.equal(bookmarkWrites[0].positionMs,20000);
      assert.equal(order.join(","),"bookmark,complete");
      await page.keyboard.press("Escape");
      completions.length=0; outlineCompletions.length=0; bookmarkWrites.length=0; order.length=0;
      bookmarkGate = new Promise<void>(resolve => { releaseBookmark = resolve; });
      await mount("text-flush",true,false,false,null,undefined,{preferredMode:"text",initialContentId:"text",learningLanguage:effectiveLanguage,bookmarkOwnerId:"owner",bookmarkSnapshot:{bookmarks:{},versions:{lesson:{video:"video-version",text:"text-version"}}}});
      await page.locator('[data-text-reader][data-bookmark-ready="true"]').waitFor();
      await page.locator('[data-text-completion][data-on-surface="true"]').waitFor();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
      await page.evaluate(() => { window.scrollTo(0, 700); return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); });
      const textBookmarkRequest = page.waitForRequest(request=>request.url().endsWith("/api/study/bookmarks") && request.method()==="POST");
      await page.locator('[data-text-completion] button').click();
      await textBookmarkRequest;
      assert.equal(order.join(","),"bookmark","text completion waits for the checkpoint flush");
      assert.equal(outlineCompletions.length,0);
      releaseBookmark!(); bookmarkGate = undefined;
      await page.getByRole("dialog").waitFor();
      assert.equal(outlineCompletions.length,1);
      assert.equal((outlineCompletions[0] as {contentLanguage:string}).contentLanguage,effectiveLanguage);
      assert.equal((outlineCompletions[0] as {learningMode:string}).learningMode,"text");
      assert.equal(bookmarkWrites[0].contentId,"text");
      assert.equal(bookmarkWrites[0].anchorVersion,2);
      assert.equal(order.join(","),"bookmark,complete");
      await page.keyboard.press("Escape");
      assert.deepEqual(completionOwners, ["owner", "owner"]);
      await page.close();
    }
  } finally {await browser.close();}
});
