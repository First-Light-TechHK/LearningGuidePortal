import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
test("the end event cannot drop a pending simultaneous group or the last interval", async () => {
  const result = await build({
    stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {LessonContentPlayer} from "./components/portal/LessonContentPlayer";
      const nodes = [4.8,4.8,4.9].map((triggerTime,i)=>({id:"ex"+i, title:"Item "+i,type:"image",triggerTime,url:"/image"}));
      const contents = [{id:"a",type:"video",title:"Video",mode:"lecture",url:"/lesson.webm",exhibitMode:"authored",nodes}];
      createRoot(document.querySelector("main")).render(<LessonContentPlayer locale="en-GB" contents={contents}
        onVideoEnded={()=>document.body.dataset.completed="yes"}/>);
    ` }, outfile:"test.js", bundle:true, write:false, platform:"browser", jsx:"automatic", loader:{".css":"local-css"},
    define:{"process.env.NODE_ENV":'"production"'},
    plugins:[{name:"no-previews",setup(b){
      b.onResolve({filter:/^next\//},a=>({path:a.path,namespace:"next"}));
      b.onLoad({filter:/.*/,namespace:"next"},()=>({contents:"export default ()=>null"}));
      b.onResolve({filter:/Course(Model|Pdf)Preview$/},a=>({path:a.path,namespace:"stub"}));
      b.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export const CourseModelPreview=()=>null; export const CoursePdfPreview=()=>null;"}));
    }}],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(3000);
    await page.setContent("<main></main>");
    for (const path of ["components/portal/lesson-authoring.css", "components/video-player/video-player.css"]) {
      await page.addStyleTag({ path });
    }
    await page.addStyleTag({content:result.outputFiles.find(file=>file.path.endsWith(".css"))!.text});
    await page.addScriptTag({content:result.outputFiles.find(file=>file.path.endsWith(".js"))!.text});
    const completed = () => page.locator("body").getAttribute("data-completed");
    await page.locator("video").evaluate(node => {
      const video = node as HTMLVideoElement;
      Object.defineProperties(video, {currentTime:{value:4.8,writable:true}, duration:{value:5}, ended:{value:true}});
      video.dispatchEvent(new Event("timeupdate"));
      video.currentTime = 5;
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("ended"));
    });
    for (let index = 0; index < 3; index++) {
      await page.getByRole("heading", {name:"Item " + index, exact:true}).waitFor();
      assert.equal(await completed(), null, "must wait for Item " + index);
      await page.getByRole("button",{name:"Not Now",exact:true}).click();
    }
    assert.equal(await completed(),"yes");
  } finally { await browser.close(); }
});
