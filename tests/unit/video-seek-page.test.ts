import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { readFile } from "node:fs/promises";

test("video toolbar reveals on hover or keyboard focus during playback and preserves mouse/touch seeking", async () => {
  const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {VideoPlayer} from './components/video-player/VideoPlayer'; import {videoPlayerLabels} from './components/portal/videoPlayerLabels';window.mount=locale=>createRoot(document.getElementById('root')).render(<div className="la" style={{width:'100%'}}><VideoPlayer labels={videoPlayerLabels(locale)}/></div>);`,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,outfile:"video-test.js",platform:"browser",jsx:"automatic"});
  const browser=await chromium.launch();
  try{for(const locale of ["en-GB","zh-CN"]) for(const touch of [false,true]){
    const context=await browser.newContext({viewport:{width:touch?390:1100,height:800},hasTouch:touch});const page=await context.newPage();
    await page.setContent('<!doctype html><div id="root"></div>');await page.addScriptTag({content:'window.__name=value=>value'});for(const file of ["app/styles.css","app/portal-design.css","components/portal/lesson-authoring.css", "components/video-player/video-player.css"])await page.addStyleTag({content:await readFile(file,"utf8")});
    await page.addScriptTag({content:bundle.outputFiles[0].text});await page.evaluate(locale=>(window as any).mount(locale),locale);
    const seek=page.locator(".la-video-seek");await seek.waitFor();assert.equal(await seek.isDisabled(),true);
    await page.locator("video").evaluate(video=>{Object.defineProperty(video,"duration",{value:120});let position=0;Object.defineProperty(video,"currentTime",{get:()=>position,set:value=>{position=value;video.dataset.seeks=String(Number(video.dataset.seeks||0)+1);},configurable:true});video.dispatchEvent(new Event("loadedmetadata"));});
    const controls=page.locator(".la-video-controls");
    const opacity=()=>controls.evaluate(element=>getComputedStyle(element).opacity);
    const seekHit=()=>seek.evaluate(element=>{
      const rect=element.getBoundingClientRect();
      const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
      return hit===element?"seek":hit?.closest(".la-video-surface")?"surface":"other";
    });
    assert.equal(await opacity(),"1","paused video keeps its controls visible");
    await page.mouse.move(0,790);
    await page.locator("video").evaluate(video=>video.dispatchEvent(new Event("play")));
    await page.waitForFunction(expected=>getComputedStyle(document.querySelector(".la-video-controls")!).opacity===expected,touch?"1":"0");
    if(!touch){
      assert.equal(await controls.evaluate(element=>getComputedStyle(element).pointerEvents),"none","hidden controls do not capture pointer input");
      assert.equal(await seekHit(),"surface","hidden toolbar does not intercept the video surface");
      await page.locator(".la-video-surface").hover();assert.equal(await opacity(),"1","hovering anywhere on the video reveals the controls");
      assert.equal(await seekHit(),"seek","revealed seek control receives pointer input");
      // Pointer clicks may retain focus, but leaving the video must still hide the bar.
      await controls.locator(".la-video-volume > button").click();
      await page.mouse.move(0,790);assert.equal(await opacity(),"0","pointer focus does not pin the controls open");
      await page.keyboard.press("Tab");assert.equal(await opacity(),"1","keyboard navigation reveals the focused control");
      assert.equal(await controls.evaluate(element=>getComputedStyle(element).pointerEvents),"auto","keyboard focus restores the toolbar");
      await page.locator(":focus").evaluate(element=>(element as HTMLElement).blur());
      assert.equal(await opacity(),"0");
      await page.locator("video").evaluate(video=>video.dispatchEvent(new Event("pause")));
      await page.waitForFunction(()=>getComputedStyle(document.querySelector(".la-video-controls")!).opacity==="1");
      await page.locator("video").evaluate(video=>video.dispatchEvent(new Event("play")));
      await page.locator(".la-video-surface").hover();
    }else{
      assert.equal(await opacity(),"1","touch devices retain controls without hover");
      assert.equal(await seekHit(),"seek","touch seek receives pointer input without hover");
    }
    await seek.waitFor({state:"visible"});const box=(await seek.boundingBox())!;const y=box.y+box.height/2,start=box.x+8,end=box.x+box.width*.75;
    const session=await context.newCDPSession(page);
    if(touch)await session.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[{x:start,y}]});else{await page.mouse.move(start,y);await page.mouse.down();}
    for(let i=1;i<=8;i++){
      const x=start+(end-start)*i/8;
      if(touch)await session.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[{x,y}]});else await page.mouse.move(x,y);
      if(i===4)await page.locator("video").evaluate(v=>v.dispatchEvent(new Event("timeupdate")));
    }
    assert.ok(Number(await seek.inputValue())>75,"thumb must follow a continuous drag despite delayed media events");
    const selected=Number(await seek.inputValue());
    assert.equal(await page.locator("video").evaluate(v=>(v as HTMLVideoElement).currentTime),0,"dragging previews without repeatedly seeking the decoder");
    assert.equal(await page.locator("video").getAttribute("data-seeks"),null);
    assert.equal(await seek.evaluate(el=>getComputedStyle(el).paddingLeft),"0px");
    if(touch)await session.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});else await page.mouse.up();
    assert.equal(await page.locator("video").evaluate(v=>(v as HTMLVideoElement).currentTime),selected);
    assert.equal(await page.locator("video").getAttribute("data-seeks"),"1","pointer release commits once");
    await seek.focus();await page.keyboard.press("ArrowLeft");assert.ok(Number(await seek.inputValue())<selected);
    if(!touch){await seek.click({position:{x:box.width*.25,y:box.height/2}});assert.ok(Number(await seek.inputValue())<40);}
    await page.locator("video").evaluate(v=>{(v as HTMLVideoElement).currentTime=20;v.dispatchEvent(new Event("timeupdate"));});
    await page.waitForFunction(()=>document.querySelector('.la-video-seek')?.getAttribute('value')==='20');
    await seek.evaluate(element=>(element as HTMLElement).blur());await page.mouse.move(0,790);
    await page.locator("video").evaluate(video=>video.dispatchEvent(new Event("ended")));
    await page.waitForFunction(()=>getComputedStyle(document.querySelector(".la-video-controls")!).opacity==="1");
    await context.close();
  }}finally{await browser.close();}
});

test("lesson button feedback cannot obscure the video, regardless of stylesheet load order", async () => {
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try {
    const lesson = await readFile("components/portal/lesson-authoring.css", "utf8");
    const player = await readFile("components/video-player/video-player.css", "utf8");
    for (const styles of [[lesson, player], [player, lesson]]) {
      const page = await browser.newPage();
      await page.setContent(`<!doctype html>
        <div class="la">
          <div class="la-toolbar">
            <button class="la-icon" aria-pressed="false">B</button>
            <button class="la-icon" disabled>I</button>
          </div>
          <div class="la-controlled-video" style="height:200px">
            <button class="la-video-surface" aria-label="Play"></button>
          </div>
        </div>`);
      for (const content of styles) await page.addStyleTag({ content });
      const background = (selector: string) => page.locator(selector).evaluate(node => getComputedStyle(node).backgroundColor);
      const icon = ".la-icon:enabled";
      const normal = await background(icon);
      await page.locator(icon).hover();
      assert.notEqual(await background(icon), normal, "editor icon still shows hover feedback");
      await page.locator(".la-icon:disabled").hover();
      assert.equal(await background(".la-icon:disabled"), normal);
      const surface = ".la-video-surface";
      await page.locator(icon).focus();
      await page.keyboard.press("Tab");
      assert.equal(await page.locator(surface).evaluate(node => node.matches(":focus-visible")), true);
      assert.equal(await background(surface), "rgba(0, 0, 0, 0)");
      await page.locator(surface).hover();
      assert.equal(await background(surface), "rgba(0, 0, 0, 0)");
      await page.mouse.down();
      assert.equal(await background(surface), "rgba(0, 0, 0, 0)");
      await page.mouse.up();
      await page.locator(surface).evaluate(node => node.setAttribute("disabled", ""));
      assert.equal(await background(surface), "rgba(0, 0, 0, 0)");
      await page.close();
    }
  } finally {
    await browser.close();
  }
});
