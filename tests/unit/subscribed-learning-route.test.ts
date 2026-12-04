import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import type { LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";

test("subscribed learning renders the shared preview player after session and Entitlement checks", async () => {
  const course = { id:"course", slug:"course", title:"Actual Course", description:"Course description", category:"Science", status:"published", cover:"/cover.jpg", sections:[{lessons:[
    {id:"public",title:"First",body:"Public",isPublic:true,durationMinutes:1},
    {id:"private",title:"Second",summary:"Current lesson summary",body:"Protected",isPublic:false,durationMinutes:2,assessments:{knowledge:[{id:"authored",prompt:"Authored prompt",referenceAnswer:"ASSESSMENT-REFERENCE-SECRET"}],application:null},contents:[
      {id:"point-one",title:"2.1",type:"video",url:"/point-one.mp4",nodes:[]},
      {id:"point-two",title:"2.2",type:"video",url:"/point-two.mp4",nodes:[]},
      {id:"text",title:"2.3",type:"text",html:"Protected content",nodes:[]},
    ]},
  ]}] };
  const state = { user:{id:"user",nickname:"Learner",avatarPath:null} as unknown, allowed:true, courseMode:"text" as string|null, preferredMode:null as string|null, course:course as unknown, calls:[] as string[], bookmarks:{bookmarks:{},versions:{}} as LessonBookmarkSnapshot };
  (globalThis as unknown as {learningRouteState:unknown}).learningRouteState = state;
  const bundle = await build({entryPoints:["app/[locale]/account/learn/[courseId]/page.tsx"],bundle:true,write:false,platform:"node",format:"cjs",jsx:"automatic",external:["react/jsx-runtime"],plugins:[{name:"route-dependencies",setup(b){
    b.onResolve({filter:/next\/navigation|services\/(productStore|productAuth|lessonContent|courseMediaSigning|persistence\/s3)$|components\/portal\/(PreviewLessonView|PortalHeader|CourseThumbnail|ReportingTracker)$/},args=>({path:args.path,namespace:"mock"}));
    b.onLoad({filter:/.*/,namespace:"mock"},args=>({contents:
      args.path==="next/navigation" ? "export function redirect(url){throw new Error('redirect:'+url)};export function notFound(){throw new Error('not-found')}"
      : args.path.endsWith("productStore") ? "export async function getProductCourse(){return globalThis.learningRouteState.course};export async function checkEntitlement(user,course){globalThis.learningRouteState.calls.push(user+':'+course);return {allowed:globalThis.learningRouteState.allowed}};export async function getLessonBookmarks(){return globalThis.learningRouteState.bookmarks};export async function getCourseLearningModeSelection(){return {mode:globalThis.learningRouteState.courseMode,preferredMode:globalThis.learningRouteState.preferredMode}};export async function getLearningOverview(){return {courses:[{courseId:'course',completedLessonIds:['private']}]}}"
      : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.learningRouteState.user}"
      : args.path.endsWith("lessonContent") ? "export function sanitiseLessonContents(contents){return contents}"
      : args.path.endsWith("courseMediaSigning") ? "export async function signCourseMediaReferences(contents){globalThis.learningRouteState.calls.push('sign');return contents}"
      : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(url){return url}"
      : args.path.endsWith("CourseThumbnail") ? "export function courseImageFor(){return '/fallback.jpg'}"
      : args.path.endsWith("ReportingTracker") ? "export const ReportingPageView=()=>null;"
      : "export const PreviewLessonView=()=>null;export const PortalHeader=()=>null;"}));
  }}]});
  await mkdir("test-results/subscribed-learning",{recursive:true});
  const filename=path.resolve("test-results/subscribed-learning/route.cjs");await writeFile(filename,bundle.outputFiles[0].text);
  const route=createRequire(import.meta.url)(filename).default;
  const invoke=(locale="en-GB",lessonId="private",viewMode?:string,contentId?:string)=>route({params:Promise.resolve({locale,courseId:"course"}),searchParams:Promise.resolve({lessonId,viewMode,contentId})});
  for(const locale of ["en-GB","zh-CN"]) {
    const element=await invoke(locale);
    const props=element.props.children.find((child: any) => child.type?.name === "PreviewLessonView").props;
    assert.equal(props.lesson.id,"private");assert.equal(props.courseTitle,"Actual Course");assert.equal(props.entitled,true);
    assert.equal(props.description,"Current lesson summary");
    assert.doesNotMatch(JSON.stringify(props),/ASSESSMENT-REFERENCE-SECRET/);assert.equal(props.assessmentAvailability.knowledge,1,"pages carry availability only, never test reference answers");
    assert.equal(props.studyEndpoint,"/api/study/events");assert.equal(props.preferredMode,"text");assert.equal(props.initialCompleted,true);assert.deepEqual(props.completedContentIds,[]);
    assert.equal(props.trialGate,undefined);assert.equal(props.poster,"/cover.jpg");
    assert.deepEqual(props.lesson.contents.map((content:{id:string})=>content.id),["point-one","point-two","text"],"lesson access includes every knowledge point without completion gates");
    assert.ok(props.outline.every((item:{href:string})=>item.href.startsWith(`/${locale}/account/learn/course?lessonId=`)));
    const first=(await invoke(locale,"public")).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props;
    assert.equal(first.description,"");
    assert.equal(first.nextHref,`/${locale}/account/learn/course?lessonId=private`);
    assert.equal((await invoke(locale,"private","video")).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props.preferredMode,"text", "completed entry uses the last Course mode");
    assert.equal((await invoke(locale,"private","video","point-two")).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props.initialContentId,null, "completed entry ignores the old cursor");
    assert.equal(props.bookmarkRestore,"start");
    const confirmed = (await route({params:Promise.resolve({locale,courseId:"course"}),searchParams:Promise.resolve({lessonId:"private",viewMode:"video",modeSwitch:"1",autoplay:"1"})})).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props;
    assert.equal(confirmed.preferredMode,"video");
    assert.equal(confirmed.autoPlayVideo,true,"confirmed Video mode reaches the player with autoplay enabled");
    assert.equal(props.autoPlayVideo,false,"ordinary visits keep their existing playback policy");
    assert.equal((await invoke(locale,"private","invalid")).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props.preferredMode,"text");
    state.bookmarks={versions:{private:{video:'current'}},bookmarks:{private:{video:{mode:'video',contentId:'point-two',positionMs:50_555,contentVersion:'current',revision:1,clientEventId:'review-checkpoint',updatedAt:'2026-11-14T00:00:00Z',lpNumber:'2.2'}}}};
    const review=(await invoke(locale)).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props;
    assert.equal(review.initialCompleted,true);
    assert.equal(review.preferredMode,'video','completed re-entry uses the saved Lesson mode');
    assert.equal(review.initialContentId,'point-two');
    assert.equal(review.bookmarkRestore,'lp');
    assert.equal(review.bookmarkSnapshot.bookmarks.private.video.positionMs,50_555);
    state.preferredMode = "text";
    const fromOldLink = (await route({ params: Promise.resolve({ locale, courseId: "course" }),
      searchParams: Promise.resolve({ lessonId: "private", viewMode: "video", modeSwitch: "1" }) })).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props;
    assert.equal(fromOldLink.preferredMode, "text");
    assert.equal(fromOldLink.bookmarkRestore, "start", "a mismatched review bookmark cannot change the chosen mode");
    state.preferredMode = "video";
    const fallback = (await invoke(locale, "public")).props.children.find((child: any) => child.type?.name === "PreviewLessonView").props;
    assert.equal(fallback.preferredMode, "text");
    assert.equal(fallback.preferredCourseMode, "video", "the single-mode Lesson keeps the course choice for navigation");
    state.preferredMode = null;
    state.bookmarks={bookmarks:{},versions:{}};
  }
  state.courseMode=null;
  for(const locale of ['en-GB','zh-CN']) await assert.rejects(()=>invoke(locale),new RegExp('redirect:/'+locale+'/portal/courses/course\\?lessonEntry=private'));
  state.courseMode='text';
  state.user=null;state.calls=[];await assert.rejects(invoke(),/redirect:.*sign-in\?returnTo=/);assert.equal(state.calls.length,0);
  state.user={id:"user"};state.allowed=false;state.calls=[];await assert.rejects(invoke(),/redirect:\/en-GB\/portal\/courses\/course$/);assert.ok(!state.calls.includes("sign"));
  state.allowed=true;await assert.rejects(()=>invoke("en-GB","foreign-lesson"),/not-found/);
  state.course={...course,status:"draft"};await assert.rejects(invoke(),/not-found/);state.course=null;await assert.rejects(invoke(),/not-found/);
});
