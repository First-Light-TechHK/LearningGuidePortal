import assert from "node:assert/strict";
import { test } from "node:test";
import type { LessonContent } from "@/contracts/lesson-content";
import { toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { availableCourseLearningModes } from "@/lib/courseLearningMode";
import { previewLessonOutline } from "@/lib/previewLessonPresentation";
import { sameVideoSource, videoLessonPoint } from "@/lib/videoLessonPoint";
import { lessonPreviewLimit, lessonVideoProgress, previewVideoAllowed, segmentTrialLimit, videoSegmentRoots } from "@/lib/lessonVideoSegments";

function clip(id: string, index: number, startSeconds?: number): LessonContent {
  return { id, title: id, type: "video", mode: "lecture", url: "/same.mp4", nodes: [], startSeconds,
    videoSegment: { id: String(index), index, durationSeconds: 5, offsetSeconds: 5 * index } };
}
test("a zero-second chapter owns its segment even when another clip reuses the asset", () => {
  const a = clip("a", 0), b = clip("b", 1), zero = clip("zero", 1, 0), late = clip("late", 1, 3);
  const points = [a, clip("other-zero", 0, 0), zero, b, late];
  assert.equal(videoLessonPoint(points, b, 0), zero);
  assert.equal(videoLessonPoint(points, late, 0.25), zero);
  assert.equal(videoLessonPoint(points, b, 3), late);
  assert.equal(videoLessonPoint([b, late], late, 2), b);
  assert.deepEqual(videoSegmentRoots([...points, {...clip("gone", 2), active:false}]), [a,b]);
});
test("position in the lesson and the preview boundary use the same segment offset", () => {
  const a = clip("a", 0), b = clip("b", 1), c = clip("c", 2);
  const progress = { contentId: b.id, duration: 5, currentTime: 3 };
  assert.deepEqual(lessonVideoProgress([a,b], b, progress), { ...progress, currentTime: 8, duration: 10 });
  assert.deepEqual(lessonVideoProgress([a,b], b, {...progress,currentTime:5}), {...progress,currentTime:10,duration:10});
  assert.equal(lessonVideoProgress([a,b], a, progress), null);
  assert.equal(lessonVideoProgress([a,b], b, {...progress,duration:0})?.duration, 0);
  assert.equal(segmentTrialLimit(b, 8), 3);
  assert.equal(segmentTrialLimit(c, 8), 0);
  assert.equal(previewVideoAllowed(b,8,2.99),true);
  assert.equal(previewVideoAllowed(b,8,3),false);
  assert.equal(previewVideoAllowed({...a, videoSegment:undefined, startSeconds:8},8),false);
  assert.equal(previewVideoAllowed(c,8),false);
});
test("a missing content mode falls back to the default language while the mode selector matches the outline", () => {
  const id = "f67f625d-74d0-4a0a-b4fa-5fa6cc13d928";
  const en = [{...clip("a",0),url:`/api/portal/v1/media/${id}/assets/first`}];
  const zh = [{id:"zh", type:"text",mode:"lecture",title:"中文",html:"<p>文</p>",nodes:[]}];
  const course = toProductCourseDetail({id,defaultContentLanguage:"en-GB",sections:[{lessons:[{
    id:"lesson",title:"Lesson",contents:en,mediaByLanguage:{"en-GB":{contents:en,durationSeconds:5},"zh-CN":{contents:zh,durationSeconds:null}}
  }]}]}, "2026-12-07");
  for (const [locale, modes] of [["zh-CN",["video","text"]],["en-GB",["video"]],["zh-CN",["video","text"]]] as const) {
    assert.deepEqual(previewLessonOutline(course,locale,true)[0].modes,[...modes]);
    assert.deepEqual(availableCourseLearningModes(course,locale),[...modes]);
  }
});

test("a refreshed signature does not hide a change of video version or language", () => {
  const a = clip("a",0);
  const withUrl = (url: string) => ({...a,url});
  assert.ok(sameVideoSource(a, withUrl("/same.mp4?X-Amz-Signature=rotated")));
  const en = withUrl("/same.mp4?language=en&versionId=1&X-Amz-Date=2");
  assert.ok(sameVideoSource(en, withUrl("/same.mp4?language=en&versionId=1&X-Amz-Date=3")));
  assert.equal(sameVideoSource(en, withUrl("/same.mp4?language=zh&versionId=1&X-Amz-Date=2")),false);
  assert.equal(sameVideoSource(en, withUrl("/same.mp4?language=en&versionId=2&X-Amz-Date=2")),false);
});
test("a preview cutoff is exclusive across adjacent clips and zero is never a default", () => {
  const contents = [clip("one",0),clip("two",1),clip("three",2)];
  assert.equal(lessonPreviewLimit(),600);
  for (const limit of [0,1,4,5,6,9,10,11,15]) {
    const cutoff = lessonPreviewLimit({ videoLimitSeconds: limit });
    for (const item of contents) for (const position of [0,1,2.5,4.99]) {
      const permitted = item.videoSegment!.offsetSeconds + position < limit;
      assert.equal(previewVideoAllowed(item,cutoff,position),permitted);
      assert.equal(position < segmentTrialLimit(item,cutoff),permitted);
    }
  }
});
