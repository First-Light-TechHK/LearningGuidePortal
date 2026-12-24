import assert from "node:assert/strict";
import { test } from "node:test";
import type { OverviewDisplay } from "../../contracts/overview-display";
import { getMessages } from "../../lib/i18n/messages";
import { build } from "esbuild";
import { chromium } from "playwright";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const displayFixture = (name:string,locale:string): OverviewDisplay => ({name,courses:[33,100,67].map((progress,index)=>({
  learningState:index===1?"completed":"in_progress",lessonTitle:index===0?"Actual Lesson 1":null,bookmark:index===0?{mode:"video",lpNumber:"1.2"}:null,id:`record-${index}`,courseId:`actual-${index}`,title:["Actual video course","Completed course","Expired course"][index],category:"Science",
  cover:["/portal/overview-v1/art.png","/portal/overview-v1/history.png","/portal/overview-v1/nature.png"][index],
  lessonCount:3,currentLesson:index===0?1:null,lessonId:index===0?"lesson-0":null,contentId:index===0?"video-0":null,progress,mode:"video",
  action:index===0?"resume":index===1?"review":"plans",
  href:index===0?`/${locale}/account/learn/actual-0?lessonId=lesson-0`:index===1?`/${locale}/portal/courses/actual-course-1`:`/${locale}/subscription?courseId=actual-2`,
  ...(index===2?{expired:true}:{})
}))});

test("Overview matches horizontal Figma cards in both locales and adapts to mobile",async()=>{
  const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {OverviewDesign} from './components/portal/OverviewDesign';import {AccountNav} from './components/portal/AccountNav';import {getMessages} from './lib/i18n/messages';import styles from './components/portal/overview-design.module.css';const root=createRoot(document.getElementById('root'));window.mount=props=>root.render(<main className={'portal-page portal-account-page '+styles.page}><header className='portal-header' style={{height:68}}>Learning Guide</header><AccountNav locale={props.locale} copy={getMessages(props.locale).account}/><OverviewDesign {...props}/><footer className="portal-footer" style={{height:260}}>Learning Guide</footer></main>);`,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,outfile:"overview.js",platform:"browser",jsx:"automatic",loader:{".css":"local-css"},define:{"process.env.NODE_ENV":'"production"'},plugins:[{name:"next",setup(b){b.onResolve({filter:/^next\/(image|link|navigation)$/},args=>({path:args.path,namespace:"next"}));b.onLoad({filter:/.*/,namespace:"next"},args=>({resolveDir:process.cwd(),loader:"tsx",contents:args.path==="next/navigation"?"export function usePathname(){return location.pathname}":args.path==="next/link"?"import React from 'react';export default function Link({prefetch,...p}){return <a {...p}/>}":"import React from 'react';export default function Image(p){return <img {...p}/>}"}));}}]});
  const browser=await chromium.launch();await mkdir("test-results/overview-v1",{recursive:true});
  try {for(const locale of ["en-GB","zh-CN"]){
    const page=await browser.newPage({viewport:{width:1440,height:1298}});
    await page.route("http://overview.test/**",async route=>{const url=new URL(route.request().url());return url.pathname.startsWith("/portal/")?route.fulfill({body:await readFile(path.join("public",url.pathname)),contentType:url.pathname.endsWith(".svg")?"image/svg+xml":"image/png"}):route.fulfill({body:'<div id="root"></div>',contentType:"text/html"});});
    await page.goto(`http://overview.test/${locale}/account/my-learning`);
    for(const file of ["app/styles.css","app/portal-design.css"])await page.addStyleTag({content:await readFile(file,"utf8")});
    await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
    for(const weight of [400,500,600])await page.addStyleTag({content:`@font-face{font-family:Inter;font-weight:${weight};src:url(data:font/woff2;base64,${(await readFile(`node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`)).toString("base64")})}`});
    await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
    const name=locale === "en-GB" ? "Alice" : "李明";
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:displayFixture(name,locale)});
    const cards=page.locator("[data-overview-course]");await cards.first().waitFor();assert.equal(await cards.count(),3);
    assert.ok((await page.locator("#overview-heading").textContent())?.includes(name));
    assert.equal(await page.getByText(/Macai/).count(),0);
    const box=(await cards.first().boundingBox())!;assert.deepEqual({x:box.x,y:box.y,width:box.width,height:box.height},{x:387,y:274,width:946,height:154});
    assert.equal((await page.locator('.account-nav').boundingBox())!.x,40,"sidebar uses the same centred account frame as Personal Settings");
    assert.deepEqual(await page.getByRole("progressbar").evaluateAll(nodes=>nodes.map(node=>node.getAttribute("aria-valuenow"))),[]);
    const covers = cards.locator(":scope > div:first-child > img");
    assert.equal(await covers.count(), 3);
    for (const image of await covers.all()) await image.evaluate(el => (el as HTMLImageElement).decode());
    assert.equal((await covers.first().boundingBox())!.width, 191);
    const checkCovers = async () => {
      for (const image of await covers.all()) {
        const frame = (await image.locator("..").boundingBox())!;
        assert.ok(Math.abs(frame.height - frame.width * 190 / 400) < 0.1);
        assert.deepEqual(await image.boundingBox(), frame);
        assert.equal(await image.evaluate(el => getComputedStyle(el).objectFit), "cover");
      }
    };
    await checkCovers();
    const cardText=await cards.evaluateAll(nodes=>nodes.map(node=>node.textContent||""));
    for(const text of cardText){assert.doesNotMatch(text,/\d+\s*%/,"My Learning never shows a percentage");assert.doesNotMatch(text,/\b\d+\s*(?:\/|of)\s*\d+\b/,"My Learning never shows a completion count");}
    const copy=getMessages(locale as "en-GB"|"zh-CN").overviewV1;
    assert.equal(await cards.last().getByRole("link").getAttribute("href"),`/${locale}/subscription?courseId=actual-2`);
    assert.equal(await cards.first().getByRole("link").getAttribute("href"),`/${locale}/account/learn/actual-0?lessonId=lesson-0`);
    assert.equal(await cards.nth(1).getByRole("link").getAttribute("href"),`/${locale}/portal/courses/actual-course-1`);
    assert.equal(await cards.first().getByRole('link').textContent(),copy.actions.resume);
    assert.equal(await cards.nth(1).getByRole('link').textContent(),copy.actions.review);
    assert.equal(await cards.last().getByRole('link').textContent(),copy.actions.plans);
    assert.equal(await cards.nth(1).locator('[data-course-completed]').textContent(),copy.completed);
    assert.equal(await cards.nth(1).locator('[data-course-bookmark]').count(),0);
    assert.equal(await cards.nth(1).locator('[data-course-continue]').count(),0,"a completed course has no Continue lines");
    assert.equal(await cards.nth(1).locator('[data-course-not-started]').count(),0);
    assert.equal(await cards.first().locator('[data-course-bookmark]').textContent(),copy.bookmark.video.replace("{lp}","1.2"));
    assert.equal(await cards.first().locator('[data-course-not-started]').count(),0);
    assert.ok((await cards.first().locator('[data-course-continue]').textContent())?.includes(copy.continueLine.replace('{number}','1').replace('{title}','Actual Lesson 1')));
    assert.equal(await cards.last().locator('[data-course-expired]').textContent(),copy.expiredHint);
    assert.equal(await cards.last().locator('[data-course-continue]').count(),0,"an expired card hides the Continue lines");
    assert.equal(await cards.last().locator('[data-course-bookmark],[data-course-not-started]').count(),0);
    for(const [cardIndex,selector,size] of [[0,'[data-course-bookmark] img',16],[1,'[data-course-completed] img',14]] as const){
      const icon=cards.nth(cardIndex).locator(selector);await icon.evaluate(image=>(image as HTMLImageElement).decode());
      assert.deepEqual(await icon.evaluate(image=>({width:image.getBoundingClientRect().width,height:image.getBoundingClientRect().height})),{width:size,height:size});
    }
    const states=displayFixture(name,locale);states.courses[2]={...states.courses[2],title:'Unstarted course',learningState:'not_started',bookmark:null,lessonTitle:'Scratch',currentLesson:2,action:'start',expired:undefined,href:`/${locale}/account/learn/actual-2?lessonId=first`};
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:states});
    await cards.last().getByRole('link',{name:copy.actions.resume+': Unstarted course',exact:true}).waitFor();
    assert.equal(await cards.last().locator('[data-course-bookmark],[data-course-completed]').count(),0);
    assert.equal(await cards.last().locator('[data-course-expired]').count(),0);
    assert.equal(await cards.last().getByRole('link').textContent(),copy.actions.resume,"Start and Resume share the Continue learning label");
    assert.ok((await cards.last().locator('[data-course-continue]').textContent())?.includes(copy.continueLine.replace('{number}','2').replace('{title}','Scratch')));
    assert.equal(await cards.last().locator('[data-course-not-started]').textContent(),copy.notStarted);
    await page.screenshot({path:`test-results/overview-v1/${locale}-desktop.png`,fullPage:true});
    for(const width of [2560,1920,1440,1200,768,390,320]){await page.setViewportSize({width,height:844});await checkCovers();assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);if(width>1300){assert.equal((await page.locator(".account-nav").boundingBox())!.x,Math.max(40,(width-1440)/2),"sidebar and content share the centred Personal Settings frame");const cardBox=(await cards.first().boundingBox())!;assert.equal(cardBox.width,946);assert.ok(Math.abs((cardBox.x-280)-(width-cardBox.x-cardBox.width))<1,"wide-screen content is centred beside the sidebar");}if(width===390)await page.screenshot({path:`test-results/overview-v1/${locale}-mobile.png`,fullPage:true});}
    await page.setViewportSize({width:1440,height:800});
    const textState={...states,courses:states.courses.map((course,index)=>index===0?{...course,mode:"text",bookmark:{mode:"text",lpNumber:"1.2"}}:course)};
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:textState});
    await page.waitForFunction(expected=>document.querySelector('[data-course-bookmark]')?.textContent===expected,copy.bookmark.text.replace("{lp}","1.2"));
    const textIcon=cards.first().locator('[data-course-bookmark] img');await textIcon.evaluate(image=>(image as HTMLImageElement).decode());
    assert.deepEqual(await textIcon.evaluate(image=>({width:image.getBoundingClientRect().width,height:image.getBoundingClientRect().height})),{width:16,height:16});
    await page.screenshot({path:`test-results/overview-v1/${locale}-text-position.png`});
    const longDisplay=displayFixture(name,locale);
    longDisplay.courses=Array.from({length:12},(_,index)=>({...longDisplay.courses[index%3],id:`long-${index}`}));
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:longDisplay});
    await page.waitForFunction(()=>document.querySelectorAll('[data-overview-course]').length===12);
    const support=page.locator('.account-nav-support'), nav=page.locator('.account-nav');
    assert.equal(await support.getByRole('img',{name:getMessages(locale as "en-GB"|"zh-CN").account.contact,exact:true}).count(),1);
    assert.equal(await support.locator('strong').count(),0,'support heading is replaced by its accessible headset icon');
    assert.equal(await support.getByRole('link').getAttribute('href'),`/${locale}/account/my-learning/support`);
    for(const top of [0,500]){
      await page.evaluate(top=>window.scrollTo(0,top),top);
      await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
      const card=(await support.boundingBox())!, sidebar=(await nav.boundingBox())!;
      assert.ok(Math.abs(card.y+card.height-776)<=2,'support floats 24px above the viewport bottom');
      assert.ok(card.x>=sidebar.x && card.x+card.width<=sidebar.x+sidebar.width,'support stays horizontally within the white sidebar');
    }
    await page.screenshot({path:`test-results/overview-v1/${locale}-support-floating.png`});
    await page.evaluate(()=>window.scrollTo(0,document.documentElement.scrollHeight));
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    const atEnd=(await support.boundingBox())!, sidebarEnd=(await nav.boundingBox())!;
    const footerTop=(await page.locator('footer').boundingBox())!.y;
    assert.ok(Math.abs(sidebarEnd.y+sidebarEnd.height-atEnd.y-atEnd.height-58)<=2,'support stops above the sidebar bottom padding');
    assert.ok(atEnd.y+atEnd.height<footerTop,'support never overlaps the footer');
    await page.screenshot({path:`test-results/overview-v1/${locale}-support-bottom-boundary.png`});
    await page.evaluate(()=>window.scrollTo(0,0));
    const preview=displayFixture(name,locale);preview.courses=[{...preview.courses[0],title:"Chinese Humanities preview",lessonCount:4,progress:0,currentLesson:1,action:"preview",expired:undefined,href:`/${locale}/portal/courses/chinese/public-lesson?viewMode=video&contentId=preview-point`}];
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:preview});
    const previewMessages=getMessages(locale as "en-GB"|"zh-CN");
    await cards.first().getByText(previewMessages.overviewDesign.previewing,{exact:false}).waitFor();
    assert.equal(await page.getByRole("progressbar").count(),0);
    assert.equal(await cards.first().getByText(previewMessages.learning.completed,{exact:false}).count(),0);
    assert.equal(await cards.count(),1);assert.ok((await cards.first().textContent())?.includes(previewMessages.overviewV1.lessons.replace("{count}","4")));
    assert.ok((await cards.first().getByRole("link").getAttribute("href"))?.includes("public-lesson"));
    await page.setViewportSize({width:1440,height:1000});await page.screenshot({path:`test-results/overview-v1/${locale}-partial-preview.png`,fullPage:true});
    await page.setViewportSize({width:390,height:844});await page.screenshot({path:`test-results/overview-v1/${locale}-partial-preview-mobile.png`,fullPage:true});
    const unavailable=displayFixture(name,locale);unavailable.courses=[{...unavailable.courses[0],progress:null,action:"detail",href:`/${locale}/portal/courses/actual-0`}];
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:unavailable});
    assert.equal(await page.getByRole("status").count(),0);assert.equal(await page.getByRole("progressbar").count(),0);
    assert.equal(await cards.first().getByRole("link").getAttribute("href"),`/${locale}/portal/courses/actual-0`);
    await page.evaluate(props=>(window as unknown as {mount:(p:unknown)=>void}).mount(props),{locale,data:{name,courses:[]}});
    await page.getByText(copy.empty.title,{exact:true}).waitFor();
    assert.equal(await page.getByText(copy.empty.description,{exact:true}).count(),1);
    const emptyLink=page.getByRole("link",{name:copy.empty.action,exact:true});
    assert.equal(await emptyLink.count(),1);
    assert.equal(await emptyLink.getAttribute("href"),`/${locale}/portal/courses`);
    assert.equal(await page.getByText(previewMessages.learningOverview.noLearning,{exact:true}).count(),0,"the old single-line empty state is replaced");
    assert.equal(await cards.count(),0);
    await page.close();
  }}finally{await browser.close();}
});
