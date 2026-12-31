import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { assertFlowerPicture } from "./helpers/video-picture";
import { locales } from "../../lib/i18n/config";
import { getMessages } from "../../lib/i18n/messages";
import { lessonMessages } from "../../messages/lesson-authoring";

test("video exhibit surfaces follow clip windows and preserve playback across dialogs", async () => {
  const bundle = await build({
    stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {PreviewLessonView} from './components/portal/PreviewLessonView';import {LearningRoom} from './components/portal/LearningRoom';import {getMessages} from './lib/i18n/messages';const root=createRoot(document.getElementById('root'));window.mount=props=>flushSync(()=>root.render(props.room ? <LearningRoom key={props.key} {...props} copy={getMessages(props.locale).learning}/> : <PreviewLessonView key={props.key} {...props}/>));`,resolveDir:process.cwd(),loader:"tsx"},
    bundle:true,write:false,outfile:"completion.js",platform:"browser",jsx:"automatic",external:["/portal/*"],loader:{".css":"local-css", ".woff2": "dataurl"},define:{"process.env.NODE_ENV":'"production"'},
    plugins:[{name:"next",setup(builder){
      builder.onResolve({filter:/Course(Model|Pdf)Preview$/},args=>({path:args.path,namespace:"unrelated"}));
      builder.onLoad({filter:/.*/,namespace:"unrelated"},()=>({contents:"export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null;"}));
      builder.onResolve({filter:/^next\/(image|link|navigation|dynamic)$/},args=>({path:args.path,namespace:"next"}));
      builder.onLoad({filter:/.*/,namespace:"next"},args=>({resolveDir:process.cwd(),loader:"tsx",contents:args.path === "next/navigation" ? "export function useRouter(){return {refresh(){window.refreshed=true},push(href){window.modeDestination=href}}}" : args.path === "next/dynamic" ? "export default function dynamic(){return ()=>null}" : args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...props}){return <a {...props}/>;}" : "import React from 'react';export default function Image({unoptimized,...props}){return <img {...props}/>;}"}));
    }}],
  });
  const videoFixture = await readFile("tests/fixtures/media/flower.webm");
  const browser = await chromium.launch({ args: ["--mute-audio", "--disable-audio-output"] });
  await mkdir("test-results/video-exhibit",{recursive:true});
  try {
    for(const locale of locales) {
      const page = await browser.newPage({viewport:{width:1440,height:1024}});
      const studyEvents: {path:string; body:{event:string;clientEventId?:string;contentId?:string;learningMode?:string}}[]=[];
      let openFailure: "http" | "network" | null = null;
      let modeFailure = false;
      let playableVideo = false;
      await page.route("http://exhibit.test/**",async route=>{
        const url=new URL(route.request().url());
        if (url.pathname === "/api/ai-tutor" && route.request().method() === "GET") {
          const mode = url.searchParams.get("mode") === "socratic" ? "socratic" : "lecture";
          return route.fulfill({ json: { ok: true, conversation: { id: "conversation-exhibit", mode, messages: [] }, welcome: "" } });
        }
        if(url.pathname.startsWith("/portal/")) return route.fulfill({body:await readFile(path.join("public",url.pathname)),contentType:url.pathname.endsWith(".svg")?"image/svg+xml":url.pathname.endsWith(".webm")?"video/webm":url.pathname.endsWith(".obj")?"text/plain":"image/png"});
        if(url.pathname.startsWith("/api/")) {
          if(url.pathname.endsWith("/learning-mode")) return route.fulfill({ status: modeFailure ? 503 : 200, json: { ok: !modeFailure } });
          if(url.pathname.startsWith("/api/study/")) {
            const body=route.request().postDataJSON();
            studyEvents.push({path:url.pathname,body});
            if(body.event==="open" && openFailure) return openFailure==="network" ? route.abort("failed") : route.fulfill({status:503,json:{error:"unavailable"}});
          }
          return route.fulfill({contentType:"application/json",body:'{"record":{}}'});
        }
        if (url.pathname === "/fixture.webm") {
          if (!playableVideo) return route.fulfill({ status: 404, body: "" });
          const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
          if (!range) return route.fulfill({
            body: videoFixture, contentType: "video/webm", headers: { "accept-ranges": "bytes" },
          });
          const start = Number(range[1]);
          const end = Math.min(range[2] ? Number(range[2]) : videoFixture.length - 1, videoFixture.length - 1);
          if (start > end) return route.fulfill({
            status: 416, headers: { "content-range": `bytes */${videoFixture.length}` },
          });
          return route.fulfill({
            status: 206, body: videoFixture.subarray(start, end + 1), contentType: "video/webm",
            headers: { "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${videoFixture.length}` },
          });
        }
        return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
      });
      await page.goto("http://exhibit.test");
      for(const file of ["app/styles.css","app/portal-design.css","components/portal/lesson-authoring.css", "components/video-player/video-player.css"])await page.addStyleTag({content:await readFile(file,"utf8")});
      await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
      for(const weight of [400,500,600,700]){const font=(await readFile(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`)).toString("base64");await page.addStyleTag({content:`@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font});font-weight:${weight}}`});}
      await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
      const lesson={id:"lesson",title:"Looking closely",body:"",durationMinutes:2,contents:[{id:"video",title:"Observe composition",type:"video",mode:"lecture",url:"/fixture.webm",nodes:[{id:"first",title:"Garden composition study",type:"model3d",url:"/garden.glb",triggerTime:10,triggerEndTime:undefined},{id:"second",title:"Second exhibit",type:"text",html:"<p>Configured exhibit content.</p>",triggerTime:20,triggerEndTime:undefined},{id:"picture",title:"Image exhibit",type:"image",url:"/portal/exh.jpg",triggerTime:25,triggerEndTime:undefined},{id:"inactive",title:"Hidden exhibit",type:"image",url:"/portal/exhibit-prompt/thumbnail.png",triggerTime:5,active:false}]}]};
      const mount=(key:string,entitled=true)=>page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,key,lesson,courseId:"course",courseTitle:"The Art of Seeing",category:"Art",description:"Observe with attention.",poster:"/portal/course-study.jpg",outline:[{id:"lesson",number:"01",title:lesson.title,href:"/lesson"}],nextHref:null,initialCompleted:false,entitled,trialGate:entitled?undefined:{pricingHref:"/subscription",recommendations:[],videoLimitSeconds:15}});
      lesson.contents.push({id:"text",title:"Read visual cues",type:"text",mode:"lecture",html:"<p>Mode switch reading content.</p>",nodes:[]} as unknown as typeof lesson.contents[number]);
      const entryProps={locale,key:"entry-mismatch",lesson:{...lesson,contents:lesson.contents.slice(0,1)},courseId:"course",courseTitle:"The Art of Seeing",category:"Art",description:"Observe with attention.",poster:"/portal/course-study.jpg",outline:[{id:"lesson",number:"01",title:lesson.title,href:"/lesson",modes:["video"]}],nextHref:null,initialCompleted:false,entitled:true,preferredMode:"text"};
      await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),entryProps);
      assert.equal(await page.locator('select:has(option[value="text"])').count(),0);
      const fixedMode = page.locator('[data-learning-mode]');
      assert.equal(await fixedMode.textContent(), getMessages(locale).previewVideoDesign.videoMode);
      assert.equal(await fixedMode.evaluate(e => getComputedStyle(e).color), "rgb(148, 163, 184)");
      assert.equal(await fixedMode.locator('..').locator('img, select, button').count(), 0);
      await page.screenshot({path:`test-results/video-exhibit/${locale}-single-video-mode.png`,fullPage:true});
      const lessonVideo = page.locator("video.la-lesson-video");
      assert.equal(await lessonVideo.getAttribute("poster"), null);
      assert.equal(await lessonVideo.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
      await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props), {...entryProps, key:"real-cover", poster:"/courses/cover.jpg"});
      assert.equal(await lessonVideo.getAttribute("poster"), "/courses/cover.jpg");
      assert.equal(await lessonVideo.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
      for (const contents of [lesson.contents.filter(item=>item.type==="text"), []]) {
        await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props), {...entryProps,lesson:{...lesson,body:contents.length ? "" : "Legacy reading",contents},outline:entryProps.outline.map(item=>({...item,modes:["text"]}))});
        assert.equal(await fixedMode.textContent(), getMessages(locale).previewVideoDesign.textMode);
        assert.equal(await page.locator('select:has(option[value="text"])').count(),0);
        assert.equal(await fixedMode.evaluate(e => e.matches('a,button,input,select,[tabindex]')),false);
        await page.setViewportSize({width:390,height:844});
        await page.screenshot({path:`test-results/video-exhibit/${locale}-single-text-mode-${contents.length}.png`,fullPage:true});
      }
      await page.setViewportSize({width:1440,height:1024});
      await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),entryProps);
      await page.locator("video.la-lesson-video").waitFor();
      await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{...entryProps,lesson,outline:[{...entryProps.outline[0],modes:["video","text"]}],preferredMode:"text",initialContentId:"video"});
      await page.getByText("Mode switch reading content.",{exact:true}).waitFor();
      assert.equal((await page.locator("[data-reading-outline] .lg-ant-select").innerText()).includes(getMessages(locale).previewVideoDesign.textMode),true);
      await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{...entryProps,lesson,outline:[{...entryProps.outline[0],modes:["video","text"]}],preferredMode:"video"});
      await page.locator("video.la-lesson-video").waitFor();
      assert.equal((await page.locator("[data-reading-outline] .lg-ant-select").innerText()).includes(getMessages(locale).previewVideoDesign.videoMode),true);
      await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,key:"mode-switch",lesson,courseId:"course",courseTitle:"The Art of Seeing",category:"Art",description:"Observe with attention.",poster:"/portal/course-study.jpg",outline:[{id:"lesson",number:"01",title:lesson.title,href:"/lesson",modes:["video","text"]},{id:"video-only",number:"02",title:"Video-only lesson",href:"/video-lesson",modes:["video"]},{id:"text-only",number:"03",title:"Text-only lesson",href:"/text-lesson",modes:["text"]},{id:"locked-text",number:"04",title:"Locked text lesson",href:null,modes:["text"]}],nextHref:null,initialCompleted:false,entitled:true,studyEndpoint:"/api/study/events"});
      const modeSwitch=page.getByRole("combobox",{name:locale==="en-GB"?"Learning mode":"学习模式"});
      await modeSwitch.waitFor();
      const modeControl=page.locator("[data-reading-outline] .lg-ant-select");
      const setMode=async(mode:"text"|"video")=>{await modeSwitch.click();await page.getByRole("option",{name:mode==="text"?getMessages(locale).previewVideoDesign.textMode:getMessages(locale).previewVideoDesign.videoMode,exact:true}).click();};
      await page.locator("[data-learning-header]").waitFor();
      assert.ok((await modeControl.boundingBox())!.width<=120);
      await page.waitForLoadState("networkidle");
      assert.notEqual(await page.evaluate(()=>(window as unknown as {refreshed?:boolean}).refreshed),true,"background open saves must not refresh and interrupt the mode dropdown");
      assert.equal(studyEvents.some(event=>event.path==="/api/study/events" && event.body.contentId==="video"),false,"selecting a video does not save course progress before playback");
      await Promise.all([page.waitForResponse(response=>response.url().endsWith('/api/study/events')&&response.request().postDataJSON()?.contentId==='video'),page.locator('video').evaluate(video=>video.dispatchEvent(new Event('play')))]);
      assert.ok(studyEvents.some(event=>event.path==="/api/study/events" && event.body.event==="open" && event.body.contentId==="video" && event.body.learningMode==="video" && event.body.clientEventId?.startsWith("open_")));
      assert.equal((await modeControl.innerText()).includes(getMessages(locale).previewVideoDesign.videoMode),true);
      modeFailure=true;await setMode("text");
      await page.getByRole("alert").filter({hasText:getMessages(locale).courseLearningMode.saveError}).waitFor();
      assert.equal((await modeControl.innerText()).includes(getMessages(locale).previewVideoDesign.videoMode),true,"failed mode saves retain the current presentation for retry");
      modeFailure=false;
      const textSaved=page.waitForRequest(request=>request.url().endsWith("/api/study/events")&&request.postDataJSON()?.contentId==="text");
      await setMode("text");
      await textSaved;
      assert.equal(await page.evaluate(()=>(window as unknown as {modeDestination:string}).modeDestination),"/lesson?viewMode=text&contentId=text&modeSwitch=1");
      assert.equal(await page.getByRole("link",{name:/Video-only lesson/}).getAttribute("href"),"/video-lesson?viewMode=video&modeSwitch=1");
      assert.equal(await page.getByRole("link",{name:/Text-only lesson/}).getAttribute("href"),"/text-lesson?viewMode=text&modeSwitch=1");
      assert.equal(await page.getByRole("link",{name:/Locked text lesson/}).count(),0);
      await page.getByText("Mode switch reading content.",{exact:true}).waitFor();
      assert.equal(await page.locator("video.la-lesson-video").count(),0);
      await setMode("video");
      await page.locator("video.la-lesson-video").waitFor();
      assert.equal(await page.getByRole("link",{name:/Text-only lesson/}).getAttribute("href"),"/text-lesson?viewMode=text&modeSwitch=1");
      assert.equal(await page.getByRole("link",{name:/Video-only lesson/}).count(),1);
      await page.locator("video.la-lesson-video").waitFor();
      const videoBounds=(await page.locator("video.la-lesson-video").boundingBox())!;
      assert.equal(videoBounds.width,900);
      assert.equal(videoBounds.height,506.25);
      const deepTools=page.getByRole("complementary",{name:locale==="en-GB"?"Deep Learning":"深度学习"});
      assert.equal((await deepTools.boundingBox())!.width,160);
      for(const action of await deepTools.locator("a,button").all()) {
        const bounds=(await action.boundingBox())!;assert.equal(bounds.width,160);assert.ok(bounds.height>=52);
        assert.deepEqual(await action.evaluate(e=>{const s=getComputedStyle(e),label=getComputedStyle(e.lastElementChild!);return {size:label.fontSize,weight:label.fontWeight,border:s.borderTopWidth,radius:s.borderTopLeftRadius};}),{size:"13px",weight:"500",border:"1px",radius:"12px"});
      }
      for(const [asset,width,height] of [["tutor",16,16],["understanding",16,16],["explore",16,16],["divider",940,1]] as const) {
        const icon=page.locator(`img[src="/portal/study/${asset}.svg"]`);await icon.evaluate(image=>(image as HTMLImageElement).decode());
        assert.deepEqual(await icon.evaluate(e=>({width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height})),{width,height});
        assert.ok((await readFile(`public/portal/study/${asset}.svg`)).length>0);
      }
      await page.screenshot({path:`test-results/video-exhibit/${locale}-study-layout.png`,fullPage:true});
      for(const width of [1280,1200,768,390,320]) {
        await page.setViewportSize({width,height:900});

        const canvasScrolls = false;
        assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),canvasScrolls,`video layout stage at ${width}px`);
        const canvas = await page.evaluate(()=>document.documentElement.scrollWidth);
        const videoBox=(await page.locator("video.la-lesson-video").boundingBox())!;
        assert.ok(Math.abs(videoBox.width/videoBox.height-16/9)<.01);
        for(const action of await deepTools.locator("a,button").all()) {
          const bounds=(await action.boundingBox())!;assert.ok(bounds.x>=0&&bounds.x+bounds.width<=canvas,`${width}: tool stays on the stage`);
        }
        if(width===390) await page.screenshot({path:`test-results/video-exhibit/${locale}-study-layout-mobile.png`,fullPage:true});
      }
      await page.setViewportSize({width:1440,height:1024});
      await page.getByRole("button",{name:new RegExp(locale==="en-GB"?"Ask AI Tutor":"AI")}).click();
      await page.locator(".tutor-panel textarea").waitFor();
      const sidebar=page.locator("aside").first();
      const titleBox=(await sidebar.locator("h2").boundingBox())!, switchBox=(await modeControl.boundingBox())!;
      const firstLessonBox=(await sidebar.locator("nav > div").first().boundingBox())!;
      assert.ok(switchBox.y>=titleBox.y+titleBox.height);
      assert.ok(switchBox.width>=28 && switchBox.height>=18);
      assert.ok(firstLessonBox.y>=switchBox.y+switchBox.height+20);
      assert.equal(await sidebar.getByRole('link',{name:/Back to course details|返回课程详情/}).count(),0);
      assert.equal(await sidebar.getByText('COURSE OUTLINE',{exact:true}).count(),0);
      assert.equal(await page.locator('.la-node-links').count(),0);
      assert.equal(await sidebar.locator('img[src="/portal/learning-mode/dropdown.svg"]').count(),0);
      assert.ok((await modeControl.innerText()).includes(getMessages(locale).previewVideoDesign.videoMode));
      await page.screenshot({path:`test-results/video-exhibit/${locale}-mode-switch.png`,fullPage:true});
      // The AI Tutor is a modal drawer: close it before interacting with the page behind it.
      await page.keyboard.press("Escape");
      await page.locator(".tutor-panel").waitFor({state:"detached"});
      await page.setViewportSize({width:390,height:844});
      await setMode("text");
      assert.ok((await modeSwitch.boundingBox())!.width>=28);
      await page.getByText("Mode switch reading content.",{exact:true}).waitFor();
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
      await page.screenshot({path:`test-results/video-exhibit/${locale}-mode-switch-mobile.png`,fullPage:true});
      await page.setViewportSize({width:1440,height:1024});
      lesson.contents.pop();
      const time=async(seconds:number,event="timeupdate")=>{await page.locator("video").waitFor();await page.locator("video").evaluate((element,{seconds,event})=>{Object.defineProperty(element,"duration",{configurable:true,value:120});Object.defineProperty(element,"currentTime",{configurable:true,writable:true,value:seconds});element.dispatchEvent(new Event(event));},{seconds,event});};
      const bar=page.getByRole("region",{name:locale==="en-GB"?"Exhibit Available":"\u53ef\u67e5\u770b\u5c55\u793a\u5185\u5bb9"});
      for (const entitled of [false,true]) {
        for (const failure of ["http","network"] as const) {
          openFailure=failure;
          await mount(`silent-${entitled}-${failure}`,entitled);
          await page.locator("video.la-lesson-video").waitFor();
          assert.equal(await lessonVideo.getAttribute("poster"), null);
          const beforeEvents=studyEvents.length;
          const saved=!entitled ? null : failure==="http"
            ? page.waitForEvent("response",event=>event.url().endsWith("/api/study/preview"))
            : page.waitForEvent("requestfailed",event=>event.url().endsWith("/api/study/preview"));
          await page.locator("video.la-lesson-video").evaluate(video=>{
            video.dispatchEvent(new Event("error"));
            video.dispatchEvent(new Event("play"));
          });
          if(saved)await saved;await page.waitForLoadState("networkidle");
          assert.equal(await page.getByText(lessonMessages(locale).mediaFailed,{exact:true}).count(),0,"unavailable media has no notice");
          assert.equal(await page.getByText(getMessages(locale).overviewDesign.previewSaveError,{exact:true}).count(),0,"failed background progress saves have no notice");
          assert.equal(await page.locator(".la-content-player [role=status],.la-content-player [role=alert],.preview-progress").count(),0,"no feedback block is rendered in or below the player");
          assert.equal(studyEvents.length>beforeEvents,entitled,"only entitled playback saves progress in the background");
        }
      }
      playableVideo = true;
      openFailure = null;
      lesson.contents[0].url = "/fixture.webm?playable=1";
      const firstTrigger = lesson.contents[0].nodes[0].triggerTime;
      lesson.contents[0].nodes[0].triggerTime = 0.1;
      await mount("playing-controls");
      lesson.contents[0].nodes[0].triggerTime = firstTrigger;
      const controls=page.locator(".la-video-controls");
      await page.waitForFunction(() => {
        const media = document.querySelector<HTMLVideoElement>("video.la-lesson-video");
        return media && media.readyState >= 2 && !media.seeking;
      });
      await page.locator("video.la-lesson-video").evaluate(media => {
        (media as HTMLVideoElement).muted = true;
        (media as HTMLVideoElement).loop = true;
      });
      await page.locator(".la-video-surface").click();
      try {
        await page.waitForFunction(() => {
          const media = document.querySelector<HTMLVideoElement>("video.la-lesson-video");
          return media && !media.paused && media.currentTime > 0.1 && media.getVideoPlaybackQuality().totalVideoFrames > 0;
        }, undefined, {timeout: 7000});
      } catch (error) {
        const state = await page.locator("video.la-lesson-video").evaluate(element => {
          const media=element as HTMLVideoElement;
          return {paused:media.paused,time:media.currentTime,ready:media.readyState,seeking:media.seeking,error:media.error?.code,frames:media.getVideoPlaybackQuality().totalVideoFrames,source:media.currentSrc};
        });
        throw new Error(`Playback did not start: ${JSON.stringify(state)}`, {cause:error});
      }
      await page.mouse.move(0,0);
      assert.equal(await controls.evaluate(element=>getComputedStyle(element).opacity),"0","playing video hides controls when the pointer leaves");
      const playingHint = page.locator(".la-video-explore-hint");
      await playingHint.waitFor();
      assert.equal(await playingHint.evaluate(el => getComputedStyle(el).bottom), "16px");
      const picture = page.locator("video.la-lesson-video");
      const surface = page.locator(".la-video-surface");
      await page.locator(".la-video-action-feedback").waitFor({state:"hidden"});
      await assertFlowerPicture(picture, locale + " before hover", false);
      await page.screenshot({path:`test-results/video-exhibit/${locale}-playing-controls-hidden.png`,fullPage:true});
      await surface.hover();
      assert.equal(await controls.evaluate(element=>getComputedStyle(element).opacity),"1","hovering over the player shows its controls");
      assert.equal(await playingHint.evaluate(el => getComputedStyle(el).bottom), "64px");
      await page.screenshot({path:`test-results/video-exhibit/${locale}-playing-controls-hover.png`,fullPage:true});
      await assertFlowerPicture(picture, locale + " on hover", true);
      await controls.hover();
      await assertFlowerPicture(picture, locale + " over controls", false);
      await surface.hover();
      await assertFlowerPicture(picture, locale + " returning to the picture", true);
      await page.screenshot({path:`test-results/video-exhibit/${locale}-silent-video-desktop.png`,fullPage:true});
      await page.setViewportSize({width:390,height:844});
      await page.screenshot({path:`test-results/video-exhibit/${locale}-silent-video-mobile.png`,fullPage:true});
      await page.setViewportSize({width:1440,height:1024});
      playableVideo=false;
      const validVideoUrl=lesson.contents[0].url;
      lesson.contents[0].url="javascript:invalid";
      await mount("invalid-video-url");
      assert.equal(await page.getByText(lessonMessages(locale).invalidUrl,{exact:true}).count(),0);
      assert.equal(await page.locator("video.la-lesson-video").count(),0,"invalid video URLs remain blocked without feedback");
      lesson.contents[0].url=validVideoUrl;
      await mount("interrupted-playback");
      await page.locator("video.la-lesson-video").waitFor();
      await page.addScriptTag({content:`(video=>{
        video.play=async()=>{throw new DOMException("Interrupted by pause","AbortError");};
        let paused=true;
        Object.defineProperty(video,"paused",{configurable:true,get:()=>paused});
        video.pause=()=>{paused=true;};
      })(document.querySelector('video.la-lesson-video'));`});
      await page.locator(".la-video-surface").click();
      assert.equal(await page.getByText(lessonMessages(locale).playbackBlocked,{exact:true}).count(),0,"cover play interruption has no operation notice");
      playableVideo=true;
      Object.assign(lesson.contents[0].nodes[0],{triggerEndTime:12});
      Object.assign(lesson.contents[0].nodes[1],{triggerEndTime:23});
      Object.assign(lesson.contents[0].nodes[2],{triggerEndTime:29});
      await mount("windowed");
      const hint=page.locator(".la-video-explore-hint");
      const surfaceButton=page.locator(".la-video-surface");
      const media=page.locator("video.la-lesson-video");
      await media.evaluate(`video=>{
        let paused=false, plays=0;
        Object.defineProperty(video,"paused",{configurable:true,get:()=>paused});
        Object.defineProperty(video,"seeking",{configurable:true,get:()=>false});
        Object.defineProperty(video,"ended",{configurable:true,get:()=>false});
        video.pause=()=>{paused=true;};
        video.play=()=>{paused=false;plays++;return Promise.resolve();};
        video.playCount=()=>plays;
      }`);
      await time(9.99); assert.equal(await hint.count(),0);
      await time(10); await hint.waitFor();
      assert.equal(await hint.textContent(),locale==="en-GB"?"Click to explore more":"点击探索更多");
      assert.equal(await surfaceButton.getAttribute("aria-label"),await hint.textContent());
      assert.equal(await bar.count(),0,"no floating exhibit bubble");
      await surfaceButton.click({position:{x:200,y:80}});
      await page.getByRole("dialog").waitFor();
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).paused),true);
      await media.evaluate(v=>v.dispatchEvent(new Event("ended")));
      await page.getByRole("dialog").waitFor();
      assert.equal(await media.getAttribute("data-bookmark-content-id"),"video","a late end does not navigate while the exhibit is open");
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({state:"detached"});
      assert.deepEqual(await media.evaluate(v=>({paused:(v as HTMLVideoElement).paused,time:(v as HTMLVideoElement).currentTime})),{paused:false,time:10});
      await time(12); await hint.waitFor({state:"hidden"});
      await time(20,"seeked"); await hint.waitFor();
      await surfaceButton.focus(); await page.keyboard.press("Enter");
      await page.getByRole("dialog").getByText("Configured exhibit content.").waitFor();
      await page.keyboard.press("Escape");
      await time(23); await hint.waitFor({state:"hidden"});
      await time(25,"seeked"); await hint.waitFor();
      await surfaceButton.click({position:{x:300,y:100}});
      await page.getByRole("dialog").locator('img[alt="Image exhibit"]').waitFor();
      await page.keyboard.press("Escape");
      await time(29); await hint.waitFor({state:"hidden"});
      await time(10,"seeked"); await hint.waitFor();
      await page.setViewportSize({width:390,height:844});
      if (!process.env.CI) await page.screenshot({path:`test-results/video-exhibit/${locale}-window-mobile.png`,fullPage:true});
      const windowControls=page.locator(".la-video-controls");
      await windowControls.getByLabel(lessonMessages(locale).videoSpeed).selectOption("2");
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).playbackRate),2);
      await windowControls.getByLabel(lessonMessages(locale).videoSeek).focus();
      await page.keyboard.press("Home");
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).currentTime),0);
      await page.keyboard.press("ArrowRight");
      assert.ok(await media.evaluate(v=>(v as HTMLVideoElement).currentTime)>0,"keyboard seeking remains available");
      await time(10,"seeked"); await hint.waitFor();
      await surfaceButton.hover();
      await windowControls.getByRole("button",{name:lessonMessages(locale).videoPause}).click();
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).paused),true,"toolbar pause remains independent");
      assert.equal(await page.getByRole("dialog").count(),0);
      await windowControls.getByRole("button",{name:lessonMessages(locale).videoPlay}).click();
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).paused),false,"toolbar play remains independent");
      await time(30,"seeked"); await hint.waitFor({state:"hidden"});
      await surfaceButton.click({position:{x:100,y:30}});
      assert.equal(await page.getByRole("dialog").count(),0,"surface returns to play/pause outside the window");
      lesson.contents[0].nodes[0].triggerEndTime=undefined;
      const originalTimes=lesson.contents[0].nodes.map(node=>node.triggerTime);
      lesson.contents[0].nodes[1].triggerTime=40;
      lesson.contents[0].nodes[2].triggerTime=60;
      await mount("legacy-window");
      await media.evaluate(`video=>{
        Object.defineProperty(video,"seeking",{configurable:true,get:()=>false});
        Object.defineProperty(video,"ended",{configurable:true,get:()=>false});
      }`);
      await time(24.99); await hint.waitFor();
      await time(25); await hint.waitFor({state:"hidden"});
      lesson.contents[0].nodes.forEach((node,index)=>{node.triggerTime=originalTimes[index];});
      await mount("trial",false); await time(20); assert.equal(await hint.count(),0,"trial gate runs before exhibits");
      lesson.contents[0].nodes[0].triggerEndTime=undefined;
      lesson.contents[0].nodes[1].triggerEndTime=undefined;
      lesson.contents[0].nodes[2].triggerEndTime=undefined;
      // Exercise the same interaction with the native decoder and a real local video.
      const originalNodes=[...lesson.contents[0].nodes];
      const realNode=Object.assign({},originalNodes[2],{triggerTime:1,triggerEndTime:3});
      lesson.contents[0].nodes.splice(0,originalNodes.length,realNode);
      await mount("native-playback");
      await media.evaluate(v=>(v as HTMLVideoElement).muted=true);
      await surfaceButton.click();
      await page.waitForFunction(()=> {
        const video=document.querySelector<HTMLVideoElement>("video.la-lesson-video");
        return !!video && !video.paused && video.currentTime>=1 && video.currentTime<3;
      });
      await hint.waitFor();
      if (!process.env.CI) await page.screenshot({path:`test-results/video-exhibit/${locale}-native-window.png`,fullPage:true});
      await surfaceButton.click({position:{x:100,y:30}});
      await page.getByRole("dialog").waitFor();
      const held=await media.evaluate(v=>(v as HTMLVideoElement).currentTime);
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).paused),true);
      await page.waitForTimeout(250);
      assert.ok(Math.abs(await media.evaluate(v=>(v as HTMLVideoElement).currentTime)-held)<0.05);
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({state:"detached"});
      await page.waitForFunction(()=>!document.querySelector<HTMLVideoElement>("video.la-lesson-video")?.paused);
      await windowControls.getByLabel(lessonMessages(locale).videoSpeed).selectOption("2");
      await hint.waitFor({state:"hidden"});
      assert.equal(await media.evaluate(v=>(v as HTMLVideoElement).playbackRate),2);
      lesson.contents[0].nodes.splice(0,lesson.contents[0].nodes.length,...originalNodes);
      await page.close();
    }
  } finally {await browser.close();}
});
