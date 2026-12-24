import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import type { LessonBookmarkSnapshot } from "../../contracts/lesson-bookmark";
import { defaultPortalContent } from "../../lib/portalContent";

test("subscribed learning renders the shared preview player after session and Entitlement checks", async () => {
  const course = { id:"course", slug:"course", title:"Actual Course", description:"Course description", category:"Science", status:"published", cover:"/cover.jpg", sections:[{lessons:[
    {id:"public",title:"First",body:"Public",isPublic:true,durationMinutes:1},
    {id:"private",title:"Second",summary:"Current lesson summary",body:"Protected",isPublic:false,durationMinutes:2,assessments:{knowledge:[{id:"authored",prompt:"Authored prompt",referenceAnswer:"ASSESSMENT-REFERENCE-SECRET"}],application:null},contents:[
      {id:"point-one",title:"2.1",type:"video",url:"/point-one.mp4",nodes:[]},
      {id:"point-two",title:"2.2",type:"video",url:"/point-two.mp4",nodes:[]},
      {id:"text",title:"2.3",type:"text",html:"Protected content",nodes:[]},
    ]},
  ]}] };
  const state = { user:{id:"user",nickname:"Learner",avatarPath:null} as unknown, allowed:true, courseMode:"text" as string|null, preferredMode:null as string|null, course:course as unknown, calls:[] as string[], lessonArgs:null as unknown[] | null, bookmarks:{bookmarks:{},versions:{}} as LessonBookmarkSnapshot, portal:{categories:defaultPortalContent.categories} };
  (globalThis as unknown as {learningRouteState:unknown}).learningRouteState = state;
  const bundle = await build({entryPoints:["app/[locale]/account/learn/[courseId]/page.tsx"],bundle:true,write:false,platform:"node",format:"cjs",jsx:"automatic",external:["react/jsx-runtime"],plugins:[{name:"route-dependencies",setup(b){
    b.onResolve({filter:/next\/navigation|services\/(productStore|productAuth|lessonContent|courseMediaSigning|courseware|persistence\/s3)$|components\/portal\/(PreviewLessonView|PortalLanguageLink|CourseThumbnail)$/},args=>({path:args.path,namespace:"mock"}));
    b.onLoad({filter:/.*/,namespace:"mock"},args=>({contents:
      args.path==="next/navigation" ? "export function redirect(url){throw new Error('redirect:'+url)};export function notFound(){throw new Error('not-found')}"
      : args.path.endsWith("productStore") ? "export async function getPortalContent(){return globalThis.learningRouteState.portal};export async function listPreviewCourseRecommendations(){throw new Error('no upsell on subscribed lessons')};export async function readLessonSession(course,user,locale,lessonId){const state=globalThis.learningRouteState;state.calls.push(user+':'+course);state.lessonArgs=[course,user,locale,lessonId];return {status:'available',course:state.course,entitled:state.allowed,bookmarkSnapshot:state.bookmarks,mode:state.courseMode,preferredMode:state.preferredMode,completion:{completedLessonIds:['private'],completedContentIds:[]}}}"
      : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.learningRouteState.user}"
      : args.path.endsWith("lessonContent") ? "export function sanitiseLessonContents(contents){return contents}"
      : args.path.endsWith("courseMediaSigning") ? "export async function signExplorationMedia(display){return display} export async function prepareCourseMediaReferences(contents){globalThis.learningRouteState.calls.push('sign');return {initial:contents,enriched:Promise.resolve(contents)}}"
      : args.path.endsWith("courseware") ? "export async function publishedCourseware(course,lesson){globalThis.learningRouteState.calls.push('courseware:'+course+':'+lesson);return [null, {id: 'broken'}]}"
      : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(url){return url}"
      : args.path.endsWith("CourseThumbnail") ? "export function courseImageFor(){return '/fallback.jpg'}"
      : "export const PreviewLessonView=()=>null;export const PortalLanguageLink=()=>null;"}));
  }}]});
  await mkdir("test-results/subscribed-learning",{recursive:true});
  const filename=path.resolve("test-results/subscribed-learning/route.cjs");await writeFile(filename,bundle.outputFiles[0].text);
  const route=createRequire(import.meta.url)(filename).default;
  const previewProps=(tree:any)=>tree.props.children.props;
  const invoke=(locale="en-GB",lessonId="private",viewMode?:string,contentId?:string)=>route({params:Promise.resolve({locale,courseId:"course"}),searchParams:Promise.resolve({lessonId,viewMode,contentId})});
  const invokeProps=async(...args:Parameters<typeof invoke>)=>previewProps(await invoke(...args));
  for(const locale of ["en-GB","zh-CN"]) {
    state.calls=[];
    const element=await invoke(locale);
    assert.equal(element.type,"main","the learn page renders one immersive lesson main element");
    assert.deepEqual(state.lessonArgs,["course","user",locale,"private"],"the Learn route resolves the requested Lesson's entry mode");
    const props=previewProps(element);
    assert.equal(props.lesson.id,"private");assert.equal(props.courseTitle,"Actual Course");assert.equal(props.entitled,true);
    assert.equal(props.category,"Science","the category link keeps the catalogue id");
    assert.equal(props.categoryLabel,locale==="zh-CN"?"科学":"Science","the breadcrumb displays the localized category label");
    assert.equal(props.description,"Current lesson summary");
    assert.deepEqual(await props.courseware,[]);assert.ok(state.calls.includes("courseware:course:private"));
    assert.doesNotMatch(JSON.stringify(props),/ASSESSMENT-REFERENCE-SECRET/);assert.equal(props.assessmentAvailability.knowledge,1,"pages carry availability only, never test reference answers");
    assert.equal(props.studyEndpoint,"/api/study/events");assert.equal(props.preferredMode,"text");assert.equal(props.initialCompleted,true);assert.deepEqual(props.completedContentIds,[]);
    assert.equal(props.trialGate,undefined);assert.equal(await props.posterResource,"/cover.jpg");
    assert.deepEqual((await props.mediaContents).map((content:{id:string})=>content.id),["point-one","point-two","text"],"lesson access includes every knowledge point without completion gates");
    assert.ok(props.outline.every((item:{href:string})=>item.href.startsWith(`/${locale}/account/learn/course?lessonId=`)));
    const first=await invokeProps(locale,"public");
    assert.equal(first.description,"");
    assert.equal(first.nextHref,`/${locale}/account/learn/course?lessonId=private`);
    assert.equal((await invokeProps(locale,"private","video")).preferredMode,"text", "completed entry uses the last Course mode");
    assert.equal((await invokeProps(locale,"private","video","point-two")).initialContentId,null, "completed entry ignores the old cursor");
    assert.equal(props.bookmarkRestore,"start");
    const confirmed = previewProps(await route({params:Promise.resolve({locale,courseId:"course"}),searchParams:Promise.resolve({lessonId:"private",viewMode:"video",modeSwitch:"1",autoplay:"1"})}));
    assert.equal(confirmed.preferredMode,"video");
    assert.equal(confirmed.autoPlayVideo,true,"confirmed Video mode reaches the player with autoplay enabled");
    assert.equal(props.autoPlayVideo,false,"ordinary visits keep their existing playback policy");
    assert.equal((await invokeProps(locale,"private","invalid")).preferredMode,"text");
    state.bookmarks={versions:{private:{video:'current'}},bookmarks:{private:{video:{mode:'video',contentId:'point-two',positionMs:50_555,contentVersion:'current',revision:1,clientEventId:'review-checkpoint',updatedAt:'2026-11-14T00:00:00Z',lpNumber:'2.2'}}}};
    const review=await invokeProps(locale);
    assert.equal(review.initialCompleted,true);
    assert.equal(review.preferredMode,'video','completed re-entry uses the saved Lesson mode');
    assert.equal(review.initialContentId,'point-two');
    assert.equal(review.bookmarkRestore,'lp');
    assert.equal(review.bookmarkSnapshot.bookmarks.private.video.positionMs,50_555);
    state.preferredMode = "text";
    const fromOldLink = previewProps(await route({ params: Promise.resolve({ locale, courseId: "course" }),
      searchParams: Promise.resolve({ lessonId: "private", viewMode: "video", modeSwitch: "1" }) }));
    assert.equal(fromOldLink.preferredMode, "video", "in-lesson switching honours the requested mode over the saved preference");
    assert.equal(fromOldLink.bookmarkRestore, "lp", "switching uses the valid bookmark for the requested mode");
    assert.equal(fromOldLink.initialContentId, "point-two");
    state.preferredMode = "video";
    const fallback = await invokeProps(locale, "public");
    assert.equal(fallback.preferredMode, "text");
    assert.equal(fallback.preferredCourseMode, "video", "the single-mode Lesson keeps the course choice for navigation");
    state.preferredMode = null;
    state.bookmarks={bookmarks:{},versions:{}};
  }
  const originalCourse = state.course;
  state.course = { ...(originalCourse as object), category: "Society", origin: "admin" };
  assert.equal((await invokeProps("en-GB")).categoryLabel, "Society");
  assert.equal((await invokeProps("zh-CN")).category, "Society", "admin Society courses keep the catalogue id in links");
  assert.equal((await invokeProps("zh-CN")).categoryLabel, "社会", "admin Society courses use the catalogue fallback label");
  state.course = { ...(originalCourse as object), category: undefined };
  const uncategorised = await invokeProps("zh-CN");
  assert.equal(uncategorised.category, "European Humanities", "a missing category falls back like the course detail page");
  assert.equal(uncategorised.categoryLabel, "欧洲人文");
  state.course = originalCourse;
  state.courseMode=null;
  for(const locale of ['en-GB','zh-CN']) await assert.rejects(()=>invoke(locale),new RegExp('redirect:/'+locale+'/portal/courses/course\\?lessonEntry=private'));
  state.courseMode='text';
  state.user=null;state.calls=[];await assert.rejects(invoke(),/redirect:.*sign-in\?returnTo=/);assert.equal(state.calls.length,0);
  state.user={id:"user"};state.allowed=false;state.calls=[];await assert.rejects(invoke(),/redirect:\/en-GB\/portal\/courses\/course$/);assert.deepEqual(state.calls,["user:course"]);
  state.allowed=true;await assert.rejects(()=>invoke("en-GB","foreign-lesson"),/not-found/);
  state.course={...course,status:"draft"};await assert.rejects(invoke(),/not-found/);state.course=null;await assert.rejects(invoke(),/not-found/);
});
