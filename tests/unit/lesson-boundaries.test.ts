import { test } from "node:test";
import assert from "node:assert/strict";
import { sanitiseLessonContents, validateLessonContents } from "@/services/lessonContent";
import { signCourseMediaReferences } from "@/services/courseMediaSigning";
import { courseExploration } from "@/lib/lessonResources";
import { buildTextLessonPreview } from "@/services/textLessonPreview";
import type { LessonContent } from "@/contracts/lesson-content";

const video: LessonContent = { id:"v", type:"video", title:"V", mode:"lecture", url:"/api/course-media/alpha/7c831ab8-cc01-4d15-8d71-ef3524d08e09", nodes:[] };
const note = { id:"n", title:"detail", type:"text" as const, triggerTime:2, html:"<b>hello</b>" };
const article: LessonContent = { id:"t", type:"text", title:"T", mode:"interactive", html:'<a data-node-id="n">example</a>',nodes:[note] };

test("historical absent thumbnails and invalid hidden timing stay local, without relaxing new writes or identities", () => {
  assert.doesNotThrow(() => validateLessonContents([article,video], "alpha"));
  for (const old of [{...note,thumbnail:null},{...note,active:false,triggerEndTime:1}]) {
    const record = [{...article,nodes:[old]}, video];
    assert.throws(() => validateLessonContents(record, "alpha"));
    const copy = sanitiseLessonContents(record, "alpha");
    assert.deepEqual(copy.map(x=>x.id), ["t","v"]);
    if ("active" in old) { assert.deepEqual(copy[0].nodes, []); assert.doesNotMatch(copy[0].html!,/data-node-id/); }
    else assert.equal(copy[0].nodes[0].thumbnail, undefined);
    assert.deepEqual(sanitiseLessonContents([{...article,nodes:[old,note]},video], "alpha"), []);
  }
  assert.deepEqual(sanitiseLessonContents([{...article,nodes:[{...note,thumbnail:"/api/course-media/foreign/item"}]},video],"alpha"), []);
});

test("invalid non-public text cannot expose a legacy body on preview", () => {
  const result = buildTextLessonPreview({body:"PRIVATE",contents:[{...article,nodes:[note,note]}]}, "alpha", false);
  assert.equal(result.body, "");
  assert.deepEqual(result.contents, []);
});

test("readings follow en-GB and missing exhibits fall back to the default language",()=>{
  const book = (id:string) => ({id,kind:"book",title:id,author:"",description:""});
  const resource = (id:string) => ({node:{...note,id},thumbnail:""});
  const course = {sections:[{lessons:["a","b","c"].map(id=>({mediaByLanguage:{
    "en-GB":{exploration:{readings:[book(id)], exhibits:[resource(id)]}},
    "zh-CN":{exploration:id==="b"?{exhibits:[null,resource(id)]}:{readings:[book(id)]}}
  }}))}]} as unknown as Parameters<typeof courseExploration>[0];
  assert.deepEqual(courseExploration(course,"zh-CN")?.readings.map(x=>x.id), ["a","b","c"]);
  assert.deepEqual(courseExploration(course,"zh-CN")?.exhibits.map(x=>x.lessonNumber), ["01","02","03"]);
  assert.deepEqual(courseExploration(course,"zh-CN")?.exhibits.map(x=>x.node.id), ["a","b","c"]);
  assert.deepEqual(courseExploration(course,"en-GB")?.exhibits.map(x=>x.node.id), ["a","b","c"]);
});

test("a blocked optional URL is removed, text is never signed, other content still loads at runtime", async () => {
  const old = {...process.env};
  try {
    process.env.APP_ENV="UAT"; delete process.env.NEXT_PHASE;
    const denied="https://aitutor-data-851987565851.s3.ap-southeast-1.amazonaws.com/learning-guide/dev/documents/mvp/not-in-release.png";
    const data: LessonContent[] = [{...video,title:denied,nodes:[
      {...note,thumbnail:denied}, {...note,id:"bad",type:"image",url:denied},
    ]},{...video,id:"bad-main",url:denied},article];
    const signed=await signCourseMediaReferences(data);
    assert.equal(signed[0].title,denied);
    assert.equal(signed[0].url,video.url);
    assert.equal(signed[0].nodes.length,1);
    assert.equal(signed[0].nodes[0].thumbnail,undefined);
    assert.ok(signed.some(item=>item.id==="t"));
    assert.ok(!signed.some(item=>item.url===denied));
    assert.equal(data[0].nodes[0].thumbnail,denied);
  } finally {process.env=old;}
});

test("an ignored cancellation or late success cannot replace a settled deadline", async () => {
  const { mediaDeadline } = await import("@/services/mediaDeadline");
  let release!: (value: string) => void;
  const stalled = new Promise<string>(resolve => { release = resolve; });
  let upstream!: AbortSignal;
  const result = mediaDeadline(signal => { upstream = signal; return stalled; }, 20);
  await assert.rejects(result, {name: "TimeoutError"});
  assert.equal(upstream.aborted, true);
  release("late");
  await assert.rejects(result, {name: "TimeoutError"});
  const parent = new AbortController();
  const next = mediaDeadline(() => new Promise(() => {}), 5000, parent.signal);
  parent.abort();
  await assert.rejects(next, {name:"AbortError"});
});

test("a missing optional resource never substitutes an unsigned object URL in exploration", async () => {
  const { signExplorationMedia } = await import("@/services/courseMediaSigning");
  const old = {...process.env};
  try {
    process.env.APP_ENV="UAT"; delete process.env.NEXT_PHASE;
    const url="https://aitutor-data-851987565851.s3.ap-southeast-1.amazonaws.com/learning-guide/dev/documents/mvp/not-in-release.png";
    const result = await signExplorationMedia({readings:[],exhibits:[
      {lessonNumber:"01",node:note,thumbnail:url},
      {lessonNumber:"02",node:{ ...note, type:"image",url },thumbnail:""},
    ]});
    assert.deepEqual(result?.exhibits,[{lessonNumber:"01",node:note,thumbnail:""}]);
    const malformed = url.replace("not-in-release", "100%");
    const { signCourseCover } = await import("@/services/courseCoverSigning");
    assert.equal(await signCourseCover(malformed, "/placeholder.jpg"), "/placeholder.jpg");
    const legacy = await signExplorationMedia({readings:[], exhibits:[
      {lessonNumber:"01", node: {...note,thumbnail:malformed}, thumbnail:malformed},
    ]});
    assert.deepEqual(legacy?.exhibits, [{lessonNumber:"01", node:note, thumbnail:""}]);
  } finally { process.env=old; }
});

test("a missing first point or an invalid translation cannot promote the next point into a public preview", async () => {
  const { toProductCourseDetail, lessonForLanguage } = await import("@/lib/adminCourseAdapter");
  const valid = { id: "first", type: "text", title: "First", html: "<p>Public</p>", nodes: [] };
  const broken = [null, { ...valid, id: "second", html: "<p>Private</p>" }];
  for (const zh of [{ contents: broken }, null, { contents: [{ ...valid, html: "<p>Private</p>", previewHtml: null }] }]) {
    const detail = { id: "course-id", title: "Test", slug: "test", category:"Science",
      defaultContentLanguage:"en-GB", sections:[{id:"s", lessons:[{
        id:"l", title:"L", isPublic:true, contents:broken,
        mediaByLanguage: {"en-GB": {contents: [valid]}, "zh-CN":zh},
      }]}] } as unknown as Parameters<typeof toProductCourseDetail>[0];
    const course = toProductCourseDetail(detail, new Date().toISOString());
    const lesson = course.sections[0].lessons[0];
    const preview = (item: typeof lesson) => buildTextLessonPreview(item, course.id, false, course);
    assert.deepEqual(preview(lesson).contents, []);
    assert.doesNotMatch(JSON.stringify(preview(lessonForLanguage(lesson,"zh-CN","en-GB")).contents), /Private|Public/);
    assert.match(preview(lessonForLanguage(lesson,"en-GB","en-GB")).contents[0].html!, /Public/);
  }
});
