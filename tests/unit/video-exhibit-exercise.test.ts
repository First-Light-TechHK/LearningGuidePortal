import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";

test("interactive exercises retain ordered playback and preview boundaries", { timeout: 60000 }, async () => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {flushSync} from "react-dom";
      import {LessonContentPlayer as Player} from "./components/portal/LessonContentPlayer";
      const root=createRoot(document.querySelector("main"));
      window.mount=(trial)=>flushSync(()=>{
        const nodes=[
          {id:"one",type:"exercise",title:"First question",question:"First question",triggerTime:1},
          {id:"two",type:"exercise",title:"Second question",question:"Second question",triggerTime:1},
          {id:"image",type:"image",title:"Image",url:"/image",triggerTime:2,triggerEndTime:3},
          {id:"limit",type:"exercise",title:"Beyond preview",question:"Beyond preview",triggerTime:3}
        ];
        root.render(<Player key={String(trial)} locale="en-GB" contents={[{id:"lesson",type:"video",title:"Lesson",mode:"interactive",url:"/lesson.webm",nodes}]}
          trialGate={trial?{pricingHref:"/subscription",recommendations:[],videoLimitSeconds:3}:undefined}
          onVideoEnded={()=>{document.body.dataset.completed="yes"}}/>);
      });
    ` }, bundle: true, write: false, outfile: "exercise.js", platform: "browser", jsx: "automatic",
    loader: { ".css": "local-css" }, define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "mock", setup(b) {
      b.onResolve({filter:/^next\//}, a=>({path:a.path,namespace:"next"}));
      b.onLoad({filter:/.*/,namespace:"next"},()=>({contents:"export default ()=>null;"}));
      b.onResolve({filter:/Course(Model|Pdf)Preview$/}, a=>({path:a.path,namespace:"stub"}));
      b.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export const CourseModelPreview=()=>null;export const CoursePdfPreview=()=>null;"}));
    }}],
  });
  const browser = await chromium.launch({ args: ["--mute-audio", "--disable-audio-output"] });
  const fixture = await readFile("tests/fixtures/media/flower.webm");
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.setDefaultNavigationTimeout(5000);
    await page.route("**/*", route => new URL(route.request().url()).pathname === "/lesson.webm"
      ? route.fulfill({body:fixture,contentType:"video/webm"})
      : route.fulfill({body:"<main></main>",contentType:"text/html"}));
    await page.goto("http://exercise.test");
    await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".js"))!.text});
    const mount = (trial:boolean) => page.evaluate(trial=>(window as any).mount(trial),trial);
    const time = (seconds:number) => page.locator("video").first().evaluate((el,seconds)=>{
      const media=el as HTMLVideoElement;
      media.currentTime=seconds;
      media.dispatchEvent(new Event("seeked"));
      media.dispatchEvent(new Event("timeupdate"));
    },seconds);
    const controlClock = () => page.evaluate(`(() => {
      const el=document.querySelector("video");
      el.loop=true;
      let time=0;
      Object.defineProperty(el,"seeking",{configurable:true,value:false});
      Object.defineProperty(el,"currentTime",{configurable:true,get:()=>time,set:value=>{time=value}});
    })()`);
    await mount(false);
    await page.waitForFunction(()=>document.querySelector<HTMLVideoElement>("video")!.readyState>=2);
    await controlClock();
    await page.locator("video").first().evaluate(el=>(el as HTMLVideoElement).play());
    await time(1);
    const dialog=page.getByRole("dialog");
    await dialog.getByRole("heading",{name:"First question",exact:true}).waitFor();
    // Freeze the real pause position slightly after the triggering frame.
    await page.locator("video").first().evaluate(el => { (el as HTMLVideoElement).currentTime = 1.06; });
    assert.equal(await page.locator("video").first().evaluate(el=>(el as HTMLVideoElement).paused),true);
    await dialog.getByRole("button",{name:"Continue",exact:true}).click();
    await dialog.getByRole("heading",{name:"Second question",exact:true}).waitFor();
    await dialog.getByRole("button",{name:"Continue",exact:true}).click();
    await page.waitForFunction(()=>!document.querySelector<HTMLVideoElement>("video")!.paused);
    assert.equal(await page.locator("video").first().evaluate(el => (el as HTMLVideoElement).currentTime), 1.06);
    await time(2);
    await page.locator(".la-video-explore-hint").waitFor();
    assert.equal(await dialog.count(),0,"exhibits remain opt-in");
    await page.addStyleTag({path:"components/video-player/video-player.css"});
    const marker = page.locator(".la-video-markers > span");
    assert.equal(await marker.count(), 1, "only the image exhibit is marked");
    const duration = await page.locator("video").first().evaluate(el => (el as HTMLVideoElement).duration);
    assert.ok(Math.abs(await marker.evaluate(el => parseFloat((el as HTMLElement).style.left)) - 200 / duration) < .01);
    assert.equal(await marker.evaluate(el => getComputedStyle(el).pointerEvents), "none");
    await mount(true);
    await page.waitForFunction(()=>document.querySelector<HTMLVideoElement>("video")!.readyState>=2);
    await controlClock();
    await page.locator("video").first().evaluate(el=>(el as HTMLVideoElement).play());
    await time(3);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByText("Beyond preview",{exact:true}).count(),0);
    assert.equal(await page.locator("video").first().evaluate(el=>(el as HTMLVideoElement).currentTime),3);
    await page.close();
  } finally { await browser.close(); }
});
