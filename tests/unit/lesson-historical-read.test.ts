import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProductCourse, ProductLesson } from "@/contracts/product";
import { LESSON_CONTENT_LIMITS, type LessonContent } from "@/contracts/lesson-content";
import { lessonForLanguage, toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { hasCurrentSyllabus, syllabusMatchesSummary } from "@/lib/courseSyllabus";
import { nextLessonHref } from "@/lib/lessonContinuation";
import { publicFirstLesson, validateStudyTarget } from "@/modules/study/progress";
import { lessonBookmarkContext, lessonBookmarkSnapshot } from "@/services/lessonBookmarkPolicy";
import { courseKnowledgePoints } from "@/lib/knowledgeProgress";
import { courseExploration, lessonAssessmentAvailability } from "@/lib/lessonResources";
import { previewLessonOutline } from "@/lib/previewLessonPresentation";
import { lessonContentAssetIds, sanitiseLessonContents, validateLessonContents } from "@/services/lessonContent";
import { buildTextLessonPreview } from "@/services/textLessonPreview";

const locales = ["en-GB", "zh-CN"];
const asset = "7c831ab8-cc01-4d15-8d71-ef3524d08e09";
const url = "/api/course-media/alpha/" + asset;
const video = { id:"video1", mode:"lecture", type:"video", title:"V", url, nodes:[] };
const image = { id:"image1", title:"Image", type:"image", url, triggerTime:12 };
const note = { id:"note", title:"N", type:"text", html:"<em>Retained</em>", triggerTime:0 };
const article = { id:"t1", mode:"lecture", type:"text", title:"T", html:'<p><a data-node-id="image1">Image</a> <a data-node-id="note">Note</a></p>' };
const locked = { ...article, id:"t2", html:"<p>Private</p>", nodes:[] };
const legacy = (fields: object) => [video, {...article, nodes:[{...image, ...fields}, note]}, locked] as LessonContent[];

for (const [label, edit, keep] of [
  ["empty thumbnail", {thumbnail:""}, true],
  ["absent title", {title:null}, false],
  ["absent description", {description:null}, true],
  ["absent source", {source:null}, true],
  ["hidden without start", {active:false,triggerTime:null}, false],
  ["hidden without title", {active:false,title:null}, false],
] as const) test("historical exhibit only affects itself: " + label, () => {
  const source = legacy(edit);
  const before = structuredClone(source);
  assert.throws(() => validateLessonContents(source, "alpha"));
  const clean = sanitiseLessonContents(source, "alpha");
  assert.deepEqual(clean.map(item=>item.id), ["video1","t1","t2"]);
  assert.equal(clean[0].url, url);
  assert.deepEqual(clean[1].nodes.map(node=>node.id), keep ? ["image1","note"] : ["note"]);
  assert.equal(clean[1].html?.includes("data-node-id=\"image1\""), keep);
  assert.equal(clean[1].nodes.at(-1)?.html, note.html);
  assert.equal(clean[1].nodes[0].thumbnail, undefined);
  assert.equal(clean[1].nodes[0].description, undefined);
  assert.equal(clean[1].nodes[0].source, undefined);
  assert.deepEqual(source,before);
  assert.deepEqual(sanitiseLessonContents(clean, "alpha"), clean);
  assert.deepEqual([...lessonContentAssetIds(source, "alpha")], [asset]);
  const preview = buildTextLessonPreview({body:"Legacy",contents:source}, "alpha", false);
  assert.equal(preview.contents[1].id,"t1");
  assert.equal(preview.textPreview?.points.t2,"locked");
  assert.doesNotMatch(JSON.stringify(preview),/Private|Legacy/);
});

test("historical presentation errors cannot mask bad ownership, colliding IDs or excessive node counts", () => {
  for (const fields of [{title:null}, {active:false, triggerTime:null}]) {
    for (const invalid of [{id:"note"}, {id:"video1"}, {url:url.replace("alpha","foreign")}, {thumbnail:url.replace("alpha","foreign")}]) {
      assert.deepEqual(sanitiseLessonContents(legacy({...fields,...invalid}),"alpha"), []);
    }
    const source = legacy(fields);
    source[1].nodes = Array.from({length: LESSON_CONTENT_LIMITS.nodesPerContent + 1}, (_,i) => ({...source[1].nodes[0],id:"n"+i}));
    assert.deepEqual(sanitiseLessonContents(source,"alpha"),[]);
  }
});

const first = {id:"a",title:"A",body:"",isPublic:true,contents:[video]};
const last = {id:"c",title:"C",body:"Article",isPublic:true,exploration:{readings:[{id:"book", kind:"book",title:"Read"}]}};
const courseWith = (...lessons: unknown[]) => ({id:"alpha", sections:[{lessons}]}) as ProductCourse;
for (const lang of locales) {
  test(lang+" malformed sibling body is not a text point or a course-wide error", () => {
    const course = courseWith(first,{id:"b",title:"B", body:12},last);
    assert.deepEqual(previewLessonOutline(course,lang,false).map(item=>item.modes), [["video"],[],["text"]]);
    assert.deepEqual(availableCourseLearningModes(course,lang), ["video","text"]);
    assert.deepEqual(courseKnowledgePoints(course,"text",lang), [{lessonId:"c",contentId:null}]);
    assert.equal(lessonForLanguage(course.sections[0].lessons[1],lang).body,"");
  });

  test(lang+" missing lesson never promotes a later public flag, renumbers or breaks other lessons", () => {
    const course = courseWith(null,first,null,last);
    assert.deepEqual(previewLessonOutline(course,lang,false).map(item=>[item.id,item.number,item.href]), [["a","02",null],["c","04",null]]);
    assert.deepEqual(availableCourseLearningModes(course,lang), ["video","text"]);
    assert.deepEqual(courseKnowledgePoints(course,"video",lang), [{lessonId:"a",contentId:"video1"}]);
    assert.deepEqual(courseExploration(course,lang)?.readings.map(item=>item.lessonNumber), ["04"]);
    assert.equal(courseExploration(courseWith(first,null,last),lang)?.readings[0].lessonNumber,"03");
    assert.equal(lessonBookmarkContext(course,"c","text",lang).number,4);
    assert.ok(lessonBookmarkSnapshot(course,undefined,lang).versions.c.text);
    const detail = toProductCourseDetail({...course,title:"Title",slug:"alpha",category:"Science"} as unknown as Parameters<typeof toProductCourseDetail>[0],"now");
    assert.equal(detail.sections[0].lessons[0]?.isPublic === true,false);
  });
}

test("partial assessment definitions never invent knowledge questions, or suppress the application", () => {
  const application = {id:"q",paragraphs:["Question"],reference:[]};
  const lesson = {assessments:{application}} as unknown as ProductLesson;
  assert.deepEqual(lessonAssessmentAvailability(lesson), {knowledge:0,application:true});
  assert.deepEqual(lessonForLanguage(lesson,"zh-CN").assessments, {knowledge:[],application});
  assert.ok(lessonAssessmentAvailability({}).knowledge > 0);
});

test("corrupt syllabus structure cannot satisfy the current-detail guard with or without a catalogue count", () => {
  for (const catalogueLessonCount of [undefined, 0, 1]) for (const sections of [[{lessons:null}], [null], null, [{lessons:[null]}]]) {
    const course = {origin:"admin",adminDetailSyncedAt:"now",catalogueLessonCount,sections} as unknown as ProductCourse;
    assert.equal(hasCurrentSyllabus(course),false);
    assert.equal(syllabusMatchesSummary(course,course.sections),false);
  }
});

test("a missing lesson cannot become a preview or an undefined destination", () => {
  const course = courseWith(null,first,null,last);
  const input = {courseId:course.id,lessonId:"c",userId:"fixture",event:"open" as const,seconds:0,clientEventId:"open"};
  assert.equal(publicFirstLesson(course),null);
  assert.throws(() => validateStudyTarget(course,input,"preview"),/outside the preview/);
  assert.equal(validateStudyTarget(course,input,"paid")?.input.lessonId,"c");
  assert.equal(nextLessonHref("en-GB",course.id,course.sections[0].lessons,"a"),"/en-GB/account/learn/alpha?lessonId=c");
});

test("malformed upstream groups never count as a successfully loaded empty syllabus", () => {
  const detail = {id:"alpha",category:"Science",sections:[{lessons:null}]};
  const projected = toProductCourseDetail(detail,"now");
  assert.equal(hasCurrentSyllabus(projected),false);
  assert.deepEqual(projected.sections,[]);
  assert.equal(hasCurrentSyllabus(toProductCourseDetail({...detail,sections:[],lessonCount:0},"now")),true);
});

test("an unavailable display label never changes video cutoffs, grant scope or payload limits", () => {
  const points = legacy({title:null});
  points[0].nodes=[{...image,id:"at-cutoff",type:"image"}];
  const preview = buildTextLessonPreview({body:"",contents:points,preview:{videoLimitSeconds:12,textPointCount:0}},"alpha",false);
  assert.deepEqual(preview.contents[0].nodes,[]);
  assert.doesNotMatch(JSON.stringify(preview),/Note|Private/);
  const tooLarge = legacy({active:false,title:null,html:"X".repeat(LESSON_CONTENT_LIMITS.htmlCharacters+1)});
  assert.deepEqual(sanitiseLessonContents(tooLarge,"alpha").map(item=>item.id),[]);
});

test("diagnostics include aggregate counts only", t => {
  const warn = t.mock.method(console,"warn",() => {});
  const source = legacy({thumbnail:"",description:null});
  source[1].nodes.push({...note,id:"unlabelled",type:"text",title:""});
  assert.equal(sanitiseLessonContents(source,"alpha").length,3);
  assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[["lesson_exhibits_degraded",{omittedExhibits:1,missingFields:2}]]);
});
