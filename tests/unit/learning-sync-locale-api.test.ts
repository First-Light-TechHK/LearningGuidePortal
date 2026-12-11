import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, setCookie, SESSION_COOKIE } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, verifiedUser, purchaseCourse, readProductData, writeProductData } from "./helpers/my-learning";
import type { ProductCourse } from "../../services/productStore";

test("course and overview revalidation use the route language even when only Chinese has a bookmark", async () => {
  const { restore } = await isolate("study-sync-language-");
  try {
    const store = await import("../../services/productStore");
    const detail = await import("../../app/api/portal/courses/[slug]/route");
    const overview = await import("../../app/api/my-learning/overview/route");
    const user = await verifiedUser(store, "study-sync@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((c: ProductCourse) => c.id === COURSE_ID);
    const lesson = course.sections.flatMap(section => section.lessons).find(l => l.id === PREVIEW_LP)!;
    const clip = (id: string) => ({ id, title: id, type: "video" as const, mode: "lecture" as const, url: "/" + id + ".mp4", nodes: [] });
    course.defaultContentLanguage = "en-GB";
    lesson.contents = [clip("en")];
    lesson.mediaByLanguage = {
      "en-GB": { contents: lesson.contents, durationSeconds: 10 },
      "zh-CN": { contents: [clip("zh")], durationSeconds: 10 },
    };
    await writeProductData(data);
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const snapshot = await store.getLessonBookmarks(user.id, COURSE_ID, "zh-CN");
    await store.saveLessonBookmark(user.id, {
      courseId: COURSE_ID, lessonId: PREVIEW_LP, mode: "video", language: "zh-CN",
      contentId: "zh", contentVersion: snapshot.versions[PREVIEW_LP].video!, positionMs: 3100,
      expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "zh-sync-first",
    });
    const courseRequest = (query: string) => detail.GET(new Request("http://localhost/api/portal/courses/" + COURSE_ID + query), { params: Promise.resolve({ slug: COURSE_ID }) });
    const overviewRequest = (query: string) => overview.GET(new Request("http://localhost/api/my-learning/overview" + query));
    for (const locale of ["zh-CN", "en-GB"] as const) {
      const page = (await (await courseRequest("?locale=" + locale)).json()).page;
      const entry = page.syllabus.find((item: { lessonId: string }) => item.lessonId === PREVIEW_LP);
      assert.equal(Boolean(entry.continuable), locale === "zh-CN", locale + " course continuation");
      const cards = (await (await overviewRequest("?locale=" + locale)).json()).overview.courses;
      const card = cards.find((item: { courseId: string }) => item.courseId === COURSE_ID);
      const expected = (await store.getLearningOverview(user.id, locale)).courses.find(item => item.courseId === COURSE_ID)!;
      assert.equal(card.currentContentId, expected.currentContentId, locale + " current point");
      assert.equal(card.mode, expected.mode);
    }
    for (const request of [courseRequest, overviewRequest]) {
      assert.equal((await request("")).status, 200);
      assert.equal((await request("?locale=invalid")).status, 400);
    }
  } finally { await restore(); }
});
