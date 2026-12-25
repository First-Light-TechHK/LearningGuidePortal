import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isolate, jsonRequest, setCookie, SESSION_COOKIE } from "../io/harness";
import { verifiedUser, readProductData, writeProductData } from "./helpers/my-learning";

test("application questions isolate drafts, reject unknown IDs and reopen legacy records", async () => {
  const { restore } = await isolate("lg-multiple-application-");
  try {
    const store = await import("../../services/productStore");
    const route = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
    const evaluate = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
    const user = await verifiedUser(store, "multi-application@example.test");
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const { quote } = await store.createQuote(user.id, "science-pc-6");
    await store.completeDemoCheckout(user.id, quote.id);
    const courseId = "modeling-life", lessonId = "modeling-life-lesson-1";
    const context = { params: Promise.resolve({ courseId, lessonId, kind: "application" }) };
    const request = (method: string, id?: string, body?: unknown) => jsonRequest(method, "http://localhost/api/test", body,
      { "x-learning-content-language": "en-GB", ...(id ? { "x-application-question-id": id } : {}) });
    const put = (id: string | undefined, answer: string, expectedVersion: number) => route.PUT(request("PUT", id, {
      clientEventId: randomUUID(), expectedVersion, attempt: { kind: "application", phase: "answer", answer }
    }), context);
    assert.equal((await put(undefined, "old draft", 0)).status, 200);
    const data = await readProductData();
    const course = data.courses.find((c: { id: string }) => c.id === courseId);
    const lesson = course.sections.flatMap((s: { lessons: unknown[] }) => s.lessons).find((l: { id: string }) => l.id === lessonId);
    course.defaultContentLanguage = "en-GB";
    const mediaPoint = (id: string) => ({ id, type: "video", mode: "lecture", title: id, url: `/api/course-media/${courseId}/7c831ab8-cc01-4d15-8d71-ef3524d08e09`, nodes: [] });
    lesson.mediaByLanguage = {
      "en-GB": { durationSeconds: 60, contents: [mediaPoint("en-media")] },
      "zh-CN": { durationSeconds: 60, contents: [mediaPoint("zh-media")] },
    };
    const original = lesson.assessments.application;
    lesson.assessments.application = { ...original, questions: [
      { id: "legacy", paragraphs: original.paragraphs, reference: original.reference },
      { id: "second", paragraphs: ["Second question"], reference: ["Private second answer"] }
    ] };
    lesson.assessmentByLanguage = {
      "en-GB": lesson.assessments,
      "zh-CN": { knowledge: [], application: { ...lesson.assessments.application, paragraphs: ["中文第一题"],
        questions: [{ id: "legacy", paragraphs: ["中文第一题"], reference: ["中文答案"] },
          { id: "second", paragraphs: ["中文第二题"], reference: ["中文答案二"] }] } }
    };
    await writeProductData(data);
    const get = async (id?: string) => route.GET(request("GET", id), context);
    const definition = (await (await get()).json()).definition.application;
    assert.deepEqual(definition.questions.map((q: { reference: string[] }) => q.reference), [[], []]);
    assert.equal((await (await get("legacy")).json()).data.attempt.answer, "old draft");
    const submitted = await evaluate.POST(jsonRequest("POST", "http://localhost/api/evaluate", {
      background: true, clientEventId: randomUUID(), expectedVersion: 0, locale: "en-GB", questionId: "second",
      attempt: { kind: "application", phase: "answer", answer: "second draft" }
    }), context);
    assert.equal(submitted.status, 202);
    const evaluationId = (await (await get("second")).json()).data.evaluation.id;
    const status = (id: string) => route.GET(jsonRequest("GET", "http://localhost/api/test?view=status&evaluationId=" + evaluationId,
      undefined, { "x-learning-content-language": "en-GB", "x-application-question-id": id }), context);
    assert.equal((await (await status("second")).json()).status.evaluationId, evaluationId);
    assert.equal((await status("legacy")).status, 409);
    assert.equal((await status("unknown")).status, 404);
    assert.equal((await (await get("legacy")).json()).data.attempt.answer, "old draft");
    assert.equal((await put("legacy", "updated first", 1)).status, 200);
    assert.equal((await put("second", "late stale response", 0)).status, 409);
    const chinese = (method: string, body?: unknown) => jsonRequest(method, "http://localhost/api/test", body, {
      "x-learning-content-language": "zh-CN", "x-application-question-id": "legacy"
    });
    assert.equal((await (await route.GET(chinese("GET"), context)).json()).data, null);
    assert.equal((await route.PUT(chinese("PUT", { clientEventId: randomUUID(), expectedVersion: 0,
      attempt: { kind: "application", phase: "answer", answer: "中文草稿" } }), context)).status, 200);
    assert.equal((await (await get("legacy")).json()).data.attempt.answer, "updated first");
    assert.equal((await put("unknown", "forged", 0)).status, 404);
    assert.equal((await put(undefined, "bypass", 0)).status, 404);
    assert.equal((await (await get("second")).json()).data.attempt.answer, "second draft");
    assert.equal((await (await get("legacy")).json()).data.attempt.answer, "updated first");
    const forged = await evaluate.POST(jsonRequest("POST", "http://localhost/api/evaluate", {
      clientEventId: randomUUID(), expectedVersion: 1, locale: "en-GB", questionId: "unknown",
      attempt: { kind: "application", phase: "answer", answer: "forged" }
    }), context);
    assert.equal(forged.status, 404);
    const { getUnderstandingOverview } = await import("../../services/understandingOverview");
    const refreshed = await readProductData();
    const refreshedCourse = refreshed.courses.find((c: { id: string }) => c.id === courseId);
    const refreshedLesson = refreshedCourse.sections.flatMap((s: { lessons: unknown[] }) => s.lessons)
      .find((l: { id: string }) => l.id === lessonId);
    refreshedLesson.assessments = { knowledge: [], application: null };
    refreshedLesson.assessmentByLanguage["en-GB"] = refreshedLesson.assessments;
    await writeProductData(refreshed);
    let overview = await getUnderstandingOverview(user.id, courseId, "en-GB");
    assert.equal(overview.lessons[0].application.total, 0);
    assert.equal(overview.lessons[0].application.status, "not_started");
    assert.equal(overview.lessons[0].knowledge.total, 0);
    refreshedLesson.assessments.application = { ...original, questions: [
      { id: "third", paragraphs: ["New question"], reference: ["New answer"] }
    ] };
    refreshedLesson.assessmentByLanguage["en-GB"] = refreshedLesson.assessments;
    await writeProductData(refreshed);
    overview = await getUnderstandingOverview(user.id, courseId, "en-GB");
    assert.equal(overview.lessons[0].application.status, "not_started");
    assert.equal(overview.lessons[0].application.answered, 0);

  } finally { await restore(); }
});

test("historical language selection is independent for each application question", async () => {
  const { assessmentStorageLanguage } = await import("../../services/lessonAssessmentService");
  const course = { origin: "admin", defaultContentLanguage: "en-GB" } as Parameters<typeof assessmentStorageLanguage>[0];
  const records = [
    { lessonId: "lesson", kind: "application", contentLanguage: undefined },
    { lessonId: "lesson", kind: "application", contentLanguage: "en-GB", applicationQuestionId: "second" },
    { lessonId: "lesson", kind: "application", contentLanguage: "zh-CN", applicationQuestionId: "second" },
  ] as Parameters<typeof assessmentStorageLanguage>[4];
  assert.equal(assessmentStorageLanguage(course, "lesson", "application", undefined, records, "legacy"), undefined);
  assert.equal(assessmentStorageLanguage(course, "lesson", "application", undefined, records, "second"), "en-GB");
  assert.equal(assessmentStorageLanguage(course, "lesson", "application", "zh-CN", records, "legacy"), "zh-CN");
  assert.equal(assessmentStorageLanguage(course, "lesson", "application", "zh-CN", records, "second"), "zh-CN");
});
