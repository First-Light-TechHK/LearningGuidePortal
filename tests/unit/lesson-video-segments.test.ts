import { createHash } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { LESSON_CONTENT_LIMITS, type LessonContent } from "@/contracts/lesson-content";
import { lessonForLanguage, toProductCourseDetail } from "@/lib/adminCourseAdapter";
import { videoLessonPoint } from "@/lib/videoLessonPoint";
import { LessonContentIdentities, sanitiseLessonContents } from "@/services/lessonContent";
import { buildTextLessonPreview } from "@/services/textLessonPreview";
import { isLegacyVideoBookmark, lessonBookmarkContext } from "@/services/lessonBookmarkPolicy";

const courseId = "f67f625d-74d0-4a0a-b4fa-5fa6cc13d928";
const id = "lesson";
const path = (asset: string) => `/api/portal/v1/media/${courseId}/assets/${asset}`;
const video = (contentId: string, url: string, index: number, offsetSeconds: number, startSeconds?: number) => ({
  id: contentId, type: "video", mode: "lecture", nodes: [], url: path(url),
  videoSegment: { id: String(index), index, offsetSeconds, durationSeconds: 6 },
  startSeconds,
});

test("projects each learning language and removes unauthorised media and points at the cumulative cutoff", () => {
  const first = video("video-one", "first", 0, 0);
  const second = video("video-two", "second", 1, 6);
  const late = video("late-point", "second", 1, 6, 2);
  const third = video("video-three", "third", 2, 12);
  const chinese = video("zh-video", "cn", 0, 0);
  const course = toProductCourseDetail({
    id: courseId, sections: [{ lessons: [{
      id, title: "Lesson", isPublic: true, contents: [first, second, late, third],
      mediaByLanguage: {
        "en-GB": { durationSeconds: 18, videoCutoffSeconds: 8, contents: [first, second, late, third] },
        "zh-CN": { durationSeconds: 6, videoCutoffSeconds: 4, contents: [chinese] },
      },
    }] }],
  }, "2026-12-01");
  const lesson = course.sections[0].lessons[0];
  const english = buildTextLessonPreview(lessonForLanguage(lesson, "en-GB"), course.id, false, course);
  assert.deepEqual(english.contents.map(content => [content.id, Boolean(content.url)]), [
    ["video-one", true], ["video-two", true], ["late-point", false], ["video-three", false],
  ]);
  assert.equal(english.contents[1].videoSegment?.offsetSeconds, 6);
  const zh = lessonForLanguage(lesson, "zh-CN");
  assert.equal(zh.preview?.videoLimitSeconds, 4);
  assert.deepEqual(zh.contents?.map(content => content.id), ["zh-video"]);
  assert.deepEqual(lessonForLanguage(lesson, "en-US").contents, lesson.contents);
});

test("timeline isolates points even when two segments intentionally share a video asset", () => {
  const root = (contentId: string, segmentId: string, startSeconds?: number): LessonContent => ({
    id: contentId, type: "video", title: contentId, mode: "lecture", url: "/asset", nodes: [], startSeconds,
    videoSegment: { id: segmentId, index: 0, offsetSeconds: 0, durationSeconds: 10 },
  });
  const first = root("first", "a");
  const anotherClip = root("other", "b", 2);
  const firstPoint = root("point", "a", 1);
  assert.equal(videoLessonPoint([first, anotherClip, firstPoint], first, 3).id, "point");
});

test("retains resume position of the same old default clip after append, but not after replacement", () => {
  const first = video("L01-video", "first", 0, 0);
  first.videoSegment.id = "legacy:lesson:en-GB";
  const course = toProductCourseDetail({
    id: courseId, sections: [{ lessons: [{ id, title: "Lesson", contents: [first, video("v2", "second", 1, 6)] }] }],
  }, "2026-12-01");
  const context = lessonBookmarkContext(course, id, "video");
  const hash = (url: string) => createHash("sha256").update(JSON.stringify({
    mode: "video", points: [{ id: "L01-video", type: "video", url }],
  })).digest("hex");
  const original = { contentId: first.id, contentVersion: hash(context.points[0].url!) };
  assert.equal(isLegacyVideoBookmark(context, original), true);
  assert.equal(isLegacyVideoBookmark(context, { ...original, contentVersion: hash("/replaced") }), false);
});

test("only an identical root and learning-point reference within the same authorised segment share an exhibit", () => {
  const first = video("root", "first", 0, 0);
  const point = video("point", "first", 0, 0, 1);
  const exhibit = { id: "exhibit", type: "image", title: "Diagram", triggerTime: 2, url: path("diagram") };
  const projected = toProductCourseDetail({
    id: courseId, sections: [{ lessons: [{ id, title: "Lesson", contents: [
      { ...first, nodes: [exhibit] }, { ...point, nodes: [{ ...exhibit }] },
    ] }] }],
  }, "2026-12-07");
  const [root, lp] = projected.sections[0].lessons[0].contents!;
  const read = (rows: LessonContent[]) => sanitiseLessonContents(rows, projected.id, projected);
  assert.deepEqual(read([root, lp]).map(row => row.nodes.map(node => node.id)), [["exhibit"], ["exhibit"]]);
  assert.equal(read([lp, root]).length, 2);
  assert.equal(read([root, { ...lp, nodes: [{ ...lp.nodes[0], triggerTime: 3 }] }]).length, 0);
  assert.equal(read([root, { ...lp, nodes: [{ ...lp.nodes[0], title: "Another exhibit" }] }]).length, 0);
  assert.equal(read([root, { ...lp, url: root.url!.replace("/first", "/different") }]).length, 0);
  assert.equal(read([root, { ...lp, videoSegment: { ...lp.videoSegment!, id: "other" } }]).length, 0);
  assert.equal(read([root, { ...lp, id: "extra-root", startSeconds: undefined }]).length, 0);
  assert.equal(read([root, lp, { ...lp, id: "another-point" }]).length, 0);
  const foreign = { ...lp.nodes[0], url: "/api/admin-course-media/another-course/assets/diagram" };
  assert.equal(read([{ ...root, nodes: [foreign] }, { ...lp, nodes: [foreign] }]).length, 0);
  const article: LessonContent = {
    id: "text", type: "text", title: "Text", mode: "lecture",
    html: '<div data-exhibit-card="exhibit"></div>',
    nodes: [{ ...exhibit, type: "image" }],
  };
  assert.equal(read([root, article]).length, 0);
  assert.equal(read([article, root]).length, 0);
  assert.equal(read([root, lp, article]).length, 0);
});

test("the lesson identity registry keeps exhibit references and content IDs in one namespace", () => {
  const registry = new LessonContentIdentities();
  registry.claimContent("intro");
  assert.throws(() => registry.claimExhibit({ id: "intro" }), /unique/);
  registry.claimExhibit({ id: "diagram" });
  assert.throws(() => registry.claimContent("diagram"), /unique/);
});

test("each repeated exhibit reference counts towards the lesson node and payload limits", () => {
  const { nodesPerLesson, nodesPerContent, lessonBytes } = LESSON_CONTENT_LIMITS;
  const rows = Array.from({ length: nodesPerLesson / nodesPerContent + 1 }, (_, index) => ({
    ...video("row-" + index, "clip", Math.floor(index / 2), 0, index % 2 ? 1 : undefined),
    nodes: Array.from({ length: nodesPerContent }, (_, i) => ({
      id: "node-" + Math.floor(index / 2) + "-" + i, type: "image", title: "Diagram", triggerTime: 2, url: path("diagram"),
    })),
  }));
  const projected = toProductCourseDetail({ id: courseId, sections: [{ lessons: [{ id, title: "Lesson", contents: rows }] }] }, "2026-12-07");
  const contents = projected.sections[0].lessons[0].contents!;
  assert.equal(sanitiseLessonContents(contents.slice(0, -1), projected.id, projected).length, contents.length - 1);
  assert.equal(sanitiseLessonContents(contents, projected.id, projected).length, 0);
  const oversized = [{ ...contents[0], metadata: "x".repeat(lessonBytes) }];
  assert.equal(sanitiseLessonContents(oversized, projected.id, projected).length, 0);
});
