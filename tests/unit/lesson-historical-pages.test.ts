import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import React from "react";
import type { ProductLesson } from "@/contracts/product";
import { isolate, SESSION_COOKIE, setCookie } from "../io/harness";
import { COURSE_ID, verifiedUser } from "./helpers/my-learning";

test("historical bilingual learning and trial pages retain the correct edition, lesson and trial boundary", async t => {
  const {restore} = await isolate("lesson-legacy-");
  t.after(restore);
  delete process.env.PORTAL_COURSE_SOURCE;
  t.mock.method(globalThis,"fetch",async () => { throw new Error("Offline test"); });
  const load = createRequire(import.meta.url);
  const css = load.extensions[".css"];
  const react = (globalThis as {React?: typeof React}).React;
  Object.assign(globalThis,{React});
  load.extensions[".css"] = mod => {mod.exports={};};
  // Only ancillary recommendations and supplements are outside this route fixture.
  const supplements = load.resolve("../../services/lessonSupplements");
  const original = load.cache[supplements];
  load.cache[supplements] = {id:supplements,loaded:true,exports:{lessonSupplements:()=>({}),previewRecommendations:async()=>[]}} as NodeModule;
  t.after(() => {
    if (css) load.extensions[".css"]=css;
    else delete load.extensions[".css"];
    if (original) load.cache[supplements]=original;
    else delete load.cache[supplements];
    Object.assign(globalThis,{React:react});
  });
  const store = await import("../../services/productStore");
  const learn = load("../../app/[locale]/account/learn/[courseId]/page.tsx").default;
  const preview = load("../../app/[locale]/portal/courses/[slug]/public-lesson/page.tsx").default;
  const user = await verifiedUser(store,"historical-page@example.test");
  setCookie(SESSION_COOKIE,(await store.createSession(user.id)).token);
  const locales = ["en-GB","zh-CN"];
  await store.editProductData(data=>{
    const course=data.courses.find(item=>item.id===COURSE_ID)!;
    const preferences = data.users.find(item=>item.id===user.id)!;
    preferences.courseLearningModePreferences = {[COURSE_ID]:{entitled:"video",preview:"video"}};
    const mediaByLanguage = Object.fromEntries(locales.map(locale=>[locale,{
      durationSeconds:300,
      contents:[
        {id:"v",type:"video",title:"Video",mode:"lecture",url:"https://media.example.test/"+locale+".mp4",nodes:[]},
        {id:"t1",type:"text",title:"Text",mode:"lecture",html:"<p>Edition "+locale+"</p>",nodes:[
          {id:"image",type:"image",title:"Image",url:"https://media.example.test/figure.jpg",thumbnail:locale==="zh-CN"?"":undefined,triggerTime:12},
          {id:"off",type:"image",active:false,title:null,url:"https://media.example.test/hidden.jpg",triggerTime:null},
        ]},
        {id:"t2",type:"text",title:"Further",mode:"lecture",html:"<p>Private "+locale+"</p>",nodes:[]},
      ],
    }]));
    course.defaultContentLanguage="en-GB";
    course.sections=[{id:"sec", title:"S",lessons:[
      {id:"lesson",title:"Title",isPublic:true,durationMinutes:5,body:"",mediaByLanguage,assessments:{application:null}},
      null,
      {id:"other",title:"Other",isPublic:false,durationMinutes:5,body:13},
    ] as unknown as ProductLesson[]}];
  });
  for (const entitled of [false,true]) {
    if (entitled) await store.editProductData(data=>{
      data.entitlements.push({id:"access",courseId:COURSE_ID,userId:user.id,source:"trial",state:"active",validTo:"2099-01-01T00:00:00Z"});
    });
    for (const locale of locales) await t.test(locale+(entitled?" learn":" trial"),async()=>{
      const route = entitled ? learn : preview;
      if (entitled && locale === "zh-CN") {
        // Legacy flat preferences belong to the default content language, so a
        // first Chinese-site visit asks for a Chinese learning mode.
        await assert.rejects(() => route({params:Promise.resolve({locale,courseId:COURSE_ID,slug:COURSE_ID}),searchParams:Promise.resolve({lessonId:"lesson"})}), error => {
          assert.match(String((error as { digest?: string }).digest), /lessonEntry=lesson/);
          return true;
        });
        await store.editProductData(data=>{
          data.users.find(item=>item.id===user.id)!.courseLearningModePreferencesByLanguage = {[COURSE_ID]:{"zh-CN":{entitled:"video"}}};
        });
      }
      const page = await route({params:Promise.resolve({locale,courseId:COURSE_ID,slug:COURSE_ID}),searchParams:Promise.resolve({lessonId:"lesson"})});
      // Learn renders PreviewLessonView as the only child; public-lesson keeps
      // PortalHeader for visitors and uses a null placeholder for entitled users.
      const props = (Array.isArray(page.props.children) ? page.props.children[1] : page.props.children).props;
      const lesson: ProductLesson = props.lesson;
      assert.equal(Boolean(props.entitled),entitled);
      assert.deepEqual(props.outline.map((row:{number:string})=>row.number),["01","03"]);
      if (entitled) assert.doesNotMatch(props.nextHref ?? "",/undefined/);
      assert.deepEqual(lesson.contents?.map(point=>point.id),["v","t1","t2"]);
      assert.equal(lesson.contents?.[0].url,"https://media.example.test/"+locale+".mp4");
      assert.equal(lesson.contents?.[1].html,"<p>Edition "+locale+"</p>");
      assert.deepEqual(lesson.contents?.[1].nodes,[]);
      const enriched: ProductLesson["contents"] = await props.mediaContents;
      assert.deepEqual(enriched?.[1].nodes.map(node=>node.id),["image"]);
      assert.equal(enriched?.[2].html,entitled?"<p>Private "+locale+"</p>":undefined);
      assert.doesNotMatch(JSON.stringify(enriched),/hidden.jpg/);
      assert.equal(lesson.contents?.[2].html,entitled?"<p>Private "+locale+"</p>":undefined);
      assert.doesNotMatch(JSON.stringify(lesson),/hidden.jpg/);
      if (entitled) assert.deepEqual(props.assessmentAvailability,{knowledge:0,application:false});
    });
  }
  const {readAssessmentBundle} = await import("../../services/lessonAssessmentService");
  await store.editProductData(data => {
    const course = data.courses.find(item=>item.id===COURSE_ID)!;
    course.sections[0].lessons[2].assessments = {application:{id:"q",paragraphs:["Q"],reference:["A"]}} as unknown as ProductLesson["assessments"];
  });
  const bundle = await readAssessmentBundle(user.id,COURSE_ID,"other","application","zh-CN");
  assert.deepEqual(bundle.definition?.knowledge,[]);
  assert.deepEqual(bundle.definition?.application?.reference,[]);
});
