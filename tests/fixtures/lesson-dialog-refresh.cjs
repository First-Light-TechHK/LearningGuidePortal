// Run in Portal via Node 22 with --import tsx --require ./scripts/register-tsconfig-paths.cjs and --fixed. Add --old-hook for pre-fix hook.
const root=process.cwd(),local=require('node:module').createRequire(root+'/package.json');
const {build}=local('esbuild'),{chromium}=local('playwright'),{getMessages}=local('./lib/i18n/messages.ts');
const fs=require('node:fs'),assert=require('node:assert/strict');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
const bundle=await build({stdin:{resolveDir:root,loader:'tsx',contents:`
 import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';
 import {PreviewLessonView} from './components/portal/PreviewLessonView';
 const root=createRoot(document.getElementById('root'));window.mount=props=>flushSync(()=>root.render(<PreviewLessonView {...props}/>));
 `},bundle:true,write:false,outfile:'progress.js',platform:'browser',jsx:'automatic',loader:{'.css':'local-css','.woff2':'dataurl'},external:['/portal/*'],define:{'process.env.NODE_ENV':'"production"'},
 plugins:[{name:'next',setup(b){
 if(process.argv.includes('--old-hook')) b.onLoad({filter:/useLessonResource\.ts$/},()=>({loader:'ts',contents:require('node:child_process').execFileSync('git',['show','ddac049c:components/portal/useLessonResource.ts'],{encoding:'utf8'})}));
 b.onResolve({filter:/Course(Model|Pdf)Preview$/},a=>({path:a.path,namespace:'mock'}));
 b.onResolve({filter:/^next\//},a=>({path:a.path,namespace:'mock'}));
 b.onLoad({filter:/.*/,namespace:'mock'},a=>({loader:'tsx',resolveDir:root,contents:a.path.endsWith('Preview')?'export const CourseModelPreview=()=>null; export const CoursePdfPreview=()=>null':a.path==='next/navigation'?'export const useRouter=()=>({refresh(){},push(url){(window.destinations??=[]).push(url)}})':a.path==='next/dynamic'?'export default ()=>()=>null':"import React from 'react';export default function Component({prefetch,unoptimized,...props}){return props.src?<img {...props}/>:<a {...props}/>}" }));
 }}]});
const browser=await chromium.launch({args:['--mute-audio']});
try{
const {buildTextLessonPreview}=local('./services/textLessonPreview.ts');
const {prepareCourseMediaReferences}=local('./services/courseMediaSigning.ts');
const page=await browser.newPage({viewport:{width:1440,height:900}});
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
await page.route("**/*",r=>{
  const u=new URL(r.request().url());
  if(u.hostname!=='local.test')return r.abort();
  if(u.pathname==='/')return r.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'});
  if(u.pathname.startsWith('/api/'))return r.fulfill({json:{ok:true,record:{}}});
  return r.fulfill({status:404,body:''});
});
await page.goto('http://local.test/');
for(const file of ['app/styles.css','app/portal-design.css','components/portal/lesson-authoring.css'])await page.addStyleTag({content:fs.readFileSync(root+'/'+file,'utf8')});
await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith('css')).text});
await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith('js')).text});
const {lessonBookmarkSnapshot}=local('./services/lessonBookmarkPolicy.ts');
const {courseExploration}=local('./lib/lessonResources.ts');
const {signExplorationMedia}=local('./services/courseMediaSigning.ts');
await page.route('**/api/course-media/**',r=>r.fulfill({contentType:"image/png",body:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=","base64")}));
page.setDefaultTimeout(6000);
async function render(locale,tag,entitled){
 const visible=tag==='A';
 const url='/api/course-media/course/7c831ab8-cc01-4d15-8d71-ef3524d08e09';
 const node={id:'photo',title:'PHOTO-A',type:'image',url,triggerTime:0,description:'Previous exhibit'};
 const note={id:'note',title:'NOTE-A',type:'text',html:'<p>Previous note</p>',triggerTime:0};
 const raw={id:'lesson',title:'Lesson '+tag,body:'',durationMinutes:5,preview:{textPointCount:1,videoLimitSeconds:60},contents:[{
  id:'t1',type:'text',title:'Read',mode:'lecture',exhibitMode:'authored',html:'<p>PUBLIC</p>',nodes:visible?[note]:[]
 }],exploration:{readings:[],exhibits:visible?[{node,lessonNumber:'01',thumbnail:url}]:[]}};
 const course={id:'course',sections:[{lessons:[raw]}]};
 const projected=buildTextLessonPreview(raw,'course',entitled);
 const media=await prepareCourseMediaReferences(projected.contents);
 const props={locale,courseId:'course',courseTitle:'Course',category:'Science',description:'',lesson:{id:raw.id,title:raw.title,body:projected.body,durationMinutes:5,preview:raw.preview,contents:media.initial},
  outline:[{id:'lesson',number:'01',title:'Lesson '+tag,href:'/learn?lessonId=lesson',modes:['text']}],poster:'',entitled,initialCompleted:false,nextHref:null,preferredMode:'text',tutorOnline:false,textPreview:projected.textPreview,
  ...(!entitled?{trialGate:{pricingHref:'/pricing',recommendations:[],videoLimitSeconds:60}}:{bookmarkSnapshot:lessonBookmarkSnapshot(course,undefined,locale),bookmarkOwnerId:'user'})};
 const enriched=await media.enriched;
 const exploration=entitled?await signExplorationMedia(courseExploration(course,locale)):undefined;
 await page.evaluate(({props,tag,enriched,exploration})=>{
   let resolve;const held=new Promise(r=>resolve=r);window.release=resolve;
   window.mount({...props,mediaContents:held.then(()=>enriched),explorationData:props.entitled?held.then(()=>exploration):undefined,posterResource:Promise.resolve('')});
 },{props,tag,enriched,exploration});
 await page.waitForTimeout(80);
 return {locale,tag,entitled,notes:enriched[0].nodes.map(n=>n.id),photos:exploration?.exhibits.map(e=>e.node.id),version:props.bookmarkSnapshot?.versions.lesson.text?.slice(0,10)};
}
async function snapshot(state,phase){
 const dialog=await page.getByRole('dialog').allInnerTexts();
 const stale=dialog.some(s=>s.includes('PHOTO-A')||s.includes('NOTE-A')||s.includes('Previous'));
 console.log(JSON.stringify({...state,phase,stale,dialog,errors}));return stale;
}
let stale=0;
for(const locale of ['en-GB','zh-CN'])for(const entitled of [true,false]){
 const msgs=getMessages(locale);
 const before=await render(locale,'A',entitled);
 await page.evaluate(()=>window.release());await page.waitForTimeout(100);
 if(entitled){
   await page.getByRole('button',{name:msgs.previewVideoDesign.explore,exact:true}).first().click();
   await page.getByRole('tab',{name:msgs.exploration.exhibits,exact:true}).click();
   await page.locator('[data-exhibit-id="photo"]').click();
 }else await page.getByRole('button',{name:'NOTE-A',exact:true}).first().click();
 await page.waitForTimeout(110);
 assert.equal(await snapshot(before,'opened'),true);
 const after=await render(locale,'B',entitled);
 if(await snapshot(after,'waiting'))stale++;
 await page.evaluate(()=>window.release());await page.waitForTimeout(150);
 if(await snapshot(after,'settled'))stale++;
}
assert.deepEqual(errors,[]);if(process.argv.includes('--fixed'))assert.equal(stale,0);
}finally{await browser.close();local('esbuild').stop()}
})().catch(e=>{console.error(e);process.exitCode=1})
