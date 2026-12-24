import assert from "node:assert/strict";
import {test} from "node:test";
import {readFile,mkdir} from "node:fs/promises";
import path from "node:path";
import {build} from "esbuild";
import {chromium} from "playwright";
import {expect} from "playwright/test";
import {getMessages} from "../../lib/i18n/messages";

test("exhibit dialog supports image drag, real video playback and real 3D orbit/zoom/reset",async()=>{
  const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {ExhibitDialog} from './components/portal/ExhibitDialog';const root=createRoot(document.getElementById('root'));window.mount=p=>flushSync(()=>root.render(<ExhibitDialog key={p.key} {...p} onClose={()=>root.render(null)}/>));`,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,outfile:"exhibit.js",platform:"browser",jsx:"automatic",loader:{".css":"local-css"},define:{"process.env.NODE_ENV":'"production"'},plugins:[{name:"next",setup(builder){builder.onResolve({filter:/^next\/(image|dynamic)$/},args=>({path:args.path,namespace:"next"}));builder.onLoad({filter:/.*/,namespace:"next"},args=>({resolveDir:process.cwd(),loader:"tsx",contents:args.path==="next/dynamic"?"import React from 'react';export default function dynamic(factory){const Component=React.lazy(()=>factory().then(defaultExport=>({default:defaultExport})));return props=><React.Suspense fallback={null}><Component {...props}/></React.Suspense>}":"import React from 'react';export default function Image({fill,unoptimized,...props}){return <img {...props} style={{...(fill?{position:'absolute',inset:0,width:'100%',height:'100%'}:{}),...props.style}}/>}"}));builder.onResolve({filter:/CoursePdfPreview$/},args=>({path:args.path,namespace:"pdf"}));builder.onLoad({filter:/.*/,namespace:"pdf"},()=>({contents:"export const CoursePdfPreview=()=>null"}));}}]});
  const browser=await chromium.launch({args:["--use-angle=swiftshader","--enable-unsafe-swiftshader"]});await mkdir("test-results/exhibit-dialog",{recursive:true});
  try{for(const locale of ["en-GB","zh-CN"] as const){
    const page=await browser.newPage({viewport:{width:1440,height:1024}});
    let videoBytes:Buffer;
    await page.route("http://exhibit.test/**",async route=>{const pathname=new URL(route.request().url()).pathname;if(pathname.startsWith("/portal/"))return route.fulfill({body:await readFile(path.join("public",pathname)),contentType:pathname.endsWith("svg")?"image/svg+xml":"image/jpeg"});if(pathname==="/sample.webm"){
      const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
      const start = Number(range?.[1] || 0);
      const end = range?.[2] ? Number(range[2]) : videoBytes.length - 1;
      return route.fulfill({ status: range ? 206 : 200, contentType:"video/webm", body:videoBytes.subarray(start, end + 1),
        headers: { "Accept-Ranges": "bytes", "Cache-Control": "no-store",
          ...(range ? { "Content-Range": `bytes ${start}-${end}/${videoBytes.length}` } : {}) } });
    }if(pathname==="/sample.obj")return route.fulfill({body:"v -1 -1 0\nv 1 -1 0\nv 0 1 0\nv 0 0 1\nf 1 2 3\nf 1 2 4\nf 2 3 4\nf 3 1 4\n",contentType:"text/plain"});if(pathname==="/missing")return route.fulfill({status:404,body:"missing"});return route.fulfill({contentType:"text/html",body:'<!doctype html><button id="before">Open exhibit</button><div id="root" class="la"></div>'});});
await page.goto("http://exhibit.test");
    videoBytes=await readFile("tests/fixtures/media/flower.webm");
    for(const file of ["app/styles.css","app/portal-design.css","components/portal/lesson-authoring.css", "components/video-player/video-player.css"])await page.addStyleTag({content:await readFile(file,"utf8")});await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
    for(const weight of [400,500,600,700]){const font=(await readFile(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`)).toString("base64");await page.addStyleTag({content:`@font-face{font-family:Inter;src:url(data:font/woff2;base64,${font});font-weight:${weight}}`});}
    await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
    const mount=(type:string,url:string,key=type)=>page.evaluate(props=>(window as unknown as {mount:(props:unknown)=>void}).mount(props),{locale,key,node:{id:key,title:"Garden composition study",type,url,triggerTime:10}});
    const dialog=page.getByRole("dialog"),output=dialog.locator("output"),buttons=dialog.getByRole("group").getByRole("button");
    await page.locator("#before").focus();await mount("image","/portal/exh.jpg");await buttons.first().waitFor();await page.waitForFunction(()=>!document.querySelector('dialog [role="group"] button')?.hasAttribute("disabled"));
    assert.deepEqual(await dialog.evaluate(element=>({width:element.getBoundingClientRect().width,height:element.getBoundingClientRect().height})),{width:1360,height:944});
    assert.deepEqual(await dialog.evaluate(element=>({background:getComputedStyle(element).backgroundColor,radius:getComputedStyle(element).borderRadius,x:element.getBoundingClientRect().x,y:element.getBoundingClientRect().y})),{background:"rgb(255, 255, 255)",radius:"20px",x:40,y:40});
    assert.equal(await dialog.evaluate(element=>getComputedStyle(element,"::backdrop").backdropFilter),"blur(12px)");
    const aside=dialog.locator("aside"),header=dialog.locator("header");
    assert.equal((await aside.boundingBox())!.width,400);assert.equal((await header.boundingBox())!.height,76);
    assert.equal(await dialog.getByRole("group").evaluate(element=>getComputedStyle(element).backgroundColor),"rgb(255, 255, 255)");
    const toolbar = dialog.getByRole("group");
    await expect(toolbar).toHaveCSS("height", "44px");
    const checkHover = async () => {
      await aside.hover();
      await expect(toolbar).toHaveCSS("opacity", "0.68");
      await page.mouse.move(520, 440);
      await expect(toolbar).toHaveCSS("opacity", "1");
    };
    await checkHover();
    await toolbar.hover();
    await expect(toolbar).toHaveCSS("opacity", "1");
    await aside.hover();
    await expect(toolbar).toHaveCSS("opacity", "0.68");
    await page.screenshot({path:`test-results/exhibit-dialog/${locale}-idle.png`});
    await buttons.first().focus();
    await page.keyboard.press("Tab");
    await expect(toolbar).toHaveCSS("opacity", "1");
    await header.locator("button").focus();
    const checkToolbar = async () => {
      const stage = (await dialog.locator('img[alt="Garden composition study"]').boundingBox())!;
      const toolbar = (await dialog.getByRole("group").boundingBox())!;
      assert.ok(toolbar.y >= stage.y + stage.height);
      assert.ok(Math.abs(toolbar.x + toolbar.width / 2 - stage.x - stage.width / 2) < 1);
    };
    const dragEdge = async (x:number, y:number, dx:number, dy:number) => {
      await page.mouse.move(x,y);
      await page.mouse.down();
      await page.mouse.move(x+dx,y+dy,{steps:4});
      await page.mouse.up();
    };
    await checkToolbar();
    await dragEdge(1397,512,20,0);
    assert.deepEqual(await dialog.boundingBox(), {x:20,y:40,width:1400,height:944});
    await dragEdge(30,50,-20,-40);
    assert.deepEqual(await dialog.boundingBox(), {x:8,y:8,width:1424,height:1008});
    await checkToolbar();
    await dragEdge(1422,1006,-60,-60);
    assert.deepEqual(await dialog.boundingBox(), {x:40,y:40,width:1360,height:944});
    await dragEdge(720,43,0,-20);
    assert.equal((await dialog.boundingBox())!.height,984);
    await page.keyboard.press("Escape");
    await mount("image","/portal/exh.jpg");
    await expect(buttons.first()).toBeEnabled();
    assert.deepEqual(await dialog.boundingBox(), {x:40,y:40,width:1360,height:944});
    await page.setViewportSize({width:390,height:844});
    await checkToolbar();
    assert.equal(await dialog.locator("[data-edge]:visible").count(),0);
    await page.setViewportSize({width:1440,height:1024});
    for(const icon of await dialog.locator('img[src$="/zoom-out.svg"],img[src$="/zoom-in.svg"]').all()) {
      await icon.evaluate(image=>(image as HTMLImageElement).decode());assert.equal((await icon.boundingBox())!.width,18);
    }
    const copy=getMessages(locale).exhibitDialog;
    const close=dialog.getByRole('button',{name:copy.close,exact:true});
    assert.deepEqual(await close.evaluate(e=>{const s=getComputedStyle(e);return {width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height,radius:s.borderRadius,border:s.borderTopWidth,background:s.backgroundColor,padding:s.padding};}),{width:48,height:48,radius:"12px",border:"0px",background:"rgb(240, 238, 233)",padding:"0px"});
    await close.locator('img').evaluate(image=>(image as HTMLImageElement).decode());assert.deepEqual(await close.locator('img').evaluate(e=>({width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height})),{width:20,height:20});
    await close.hover();assert.equal(await close.evaluate(e=>getComputedStyle(e).backgroundColor),"rgb(226, 224, 218)");await page.mouse.move(0,0);
    assert.deepEqual(await aside.evaluate(el=>Array.from(el.children,child=>child.tagName)),["H3","P"]);
    assert.equal(await aside.getByRole("heading",{name:copy.about,exact:true}).count(),1);
    await buttons.nth(1).click();assert.equal(await output.textContent(),"125%");const image=dialog.locator('img[alt="Garden composition study"]');const box=(await image.boundingBox())!;await page.mouse.move(box.x+box.width/2,box.y+box.height/2);await page.mouse.down();await page.mouse.move(box.x+box.width/2+80,box.y+box.height/2+40);await page.mouse.up();assert.match(await image.getAttribute("style")||"",/translate\(80px,\s*40px\)/);
    await buttons.last().click();assert.equal(await output.textContent(),"100%");assert.match(await image.getAttribute("style")||"",/translate\(0px,\s*0px\)/);await page.screenshot({path:`test-results/exhibit-dialog/${locale}-image.png`});await page.keyboard.press("Escape");assert.equal(await dialog.count(),0);assert.equal(await page.locator("#before").evaluate(element=>document.activeElement===element),true);
    await mount("video","/sample.webm");await checkHover();await page.waitForFunction(()=>!document.querySelector('dialog [role="group"] button')?.hasAttribute("disabled"),{},{timeout:15000});await dialog.locator("video").evaluate(video=>{(video as HTMLVideoElement).loop=true;});await dialog.getByRole("button",{name:locale==="en-GB"?"Play":"\u64ad\u653e",exact:true}).click();await page.waitForFunction(()=>{const video=document.querySelector("video");return video && !video.paused && video.currentTime>.2 && video.getVideoPlaybackQuality().totalVideoFrames>0;});await buttons.nth(1).click();assert.equal(await output.textContent(),"125%");await buttons.last().click();assert.equal(await output.textContent(),"100%");await page.screenshot({path:`test-results/exhibit-dialog/${locale}-video.png`});await page.keyboard.press("Escape");
    await mount("model3d","/sample.obj");await page.waitForFunction(()=>!document.querySelector('dialog [role="group"] button')?.hasAttribute("disabled"));const canvas=dialog.locator("canvas");await canvas.waitFor();await checkHover();const before=await canvas.screenshot();const canvasBox=(await canvas.boundingBox())!;await page.mouse.move(canvasBox.x+canvasBox.width/2,canvasBox.y+canvasBox.height/2);await page.mouse.down();await page.mouse.move(canvasBox.x+canvasBox.width/2+130,canvasBox.y+canvasBox.height/2+40,{steps:12});await page.mouse.up();assert.equal((await canvas.screenshot()).equals(before),false,"drag changes the rendered model view");await buttons.nth(1).click();await page.waitForFunction(()=>document.querySelector("output")?.textContent==="125%");await buttons.last().click();await page.waitForFunction(()=>document.querySelector("output")?.textContent==="100%");
    // A single frame capture can take several seconds with software WebGL.
    await expect.poll(async () => (await canvas.screenshot()).equals(before), {
      timeout: 20_000,
      message: "reset restores original model orientation and zoom",
    }).toBe(true);
    await page.screenshot({path:`test-results/exhibit-dialog/${locale}-model.png`});await page.setViewportSize({width:390,height:844});await page.screenshot({path:`test-results/exhibit-dialog/${locale}-mobile.png`});assert.equal(await dialog.evaluate(element=>element.scrollWidth>element.clientWidth),false);await page.keyboard.press("Escape");
    await mount("image","/missing","failed");await dialog.getByRole("alert").waitFor();assert.equal(await buttons.nth(1).isDisabled(),true);await page.keyboard.press("Escape");await page.close();
  }}finally{await browser.close();}
});
