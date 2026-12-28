import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isolate, jsonRequest, SESSION_COOKIE, setCookie } from "../io/harness";
import { readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";

test("a switched session cannot read, save, grade or poll the previous learner's assessment", async () => {
  const { restore } = await isolate("assessment-owner-");
  try {
    const store = await import("../../services/productStore");
    const repo = await import("../../repositories/lessonAssessmentRepository");
    const assessment = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
    const evaluate = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
    const tutor = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/tutor/route");
    const overview = await import("../../app/api/courses/[courseId]/understanding/route");
    const courseId = "modeling-life", lessonId = "modeling-life-lesson-2";
    const page = await verifiedUser(store, "page@example.test");
    const current = await verifiedUser(store, "current@example.test");
    const data = await readProductData();
    for (const userId of [page.id, current.id]) {
      data.entitlements.push({ id: randomUUID(), userId, courseId, state: "active", scope: "course",
        scopeId: courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
    await writeProductData(data);
    const context = { params: Promise.resolve({ courseId, lessonId, kind: "application" }) };
    const base = "http://localhost/api/courses/" + courseId;
    const url = base + "/lessons/" + lessonId + "/assessments/application";
    const stale = { "X-LG-Expected-User": encodeURIComponent(page.id) };
    const valid = { "X-LG-Expected-User": encodeURIComponent(current.id) };
    assert.equal((await assessment.GET(jsonRequest("GET", url, undefined, stale), context)).status, 401);
    setCookie(SESSION_COOKIE, (await store.createSession(current.id)).token);
    const attempt = { kind: "application", phase: "answer", answer: "Current student's draft" };
    const save = { expectedVersion: 0, clientEventId: randomUUID(), attempt };
    assert.equal((await assessment.PUT(jsonRequest("PUT", url, save, valid), context)).status, 200);
    const before = await repo.listLessonAssessments(current.id, courseId);
    const other = { expectedVersion: 1, clientEventId: randomUUID(), attempt: { ...attempt, answer: "Old tab" } };
    const calls = [
      () => overview.GET(jsonRequest("GET", base + "/understanding", undefined, stale), context),
      () => assessment.GET(jsonRequest("GET", url, undefined, stale), context),
      () => assessment.GET(jsonRequest("GET", url + "?view=status&evaluationId=stale", undefined, stale), context),
      () => assessment.PUT(jsonRequest("PUT", url, other, stale), context),
      () => evaluate.POST(jsonRequest("POST", url + "/evaluate", { ...other, background: true, locale: "en-GB" }, stale), context),
      () => tutor.POST(jsonRequest("POST", url + "/tutor", { action: "start", evaluationId: "stale", locale: "en-GB", version: 0, eventId: randomUUID() }, stale), context),
    ];
    for (const call of calls) {
      const response = await call();
      const body = await response.json();
      assert.equal(response.status, 403);
      assert.equal(body.code, "account_changed");
      assert.ok(!body.data && !body.status && !body.definition);
    }
    assert.deepEqual(await repo.listLessonAssessments(current.id, courseId), before);
    assert.deepEqual(await repo.listLessonAssessments(page.id, courseId), []);
    const mine = await assessment.GET(jsonRequest("GET", url, undefined, valid), context);
    assert.equal((await mine.json()).data.attempt.answer, attempt.answer);
    assert.equal((await assessment.GET(jsonRequest("GET", url), context)).status, 200);
  } finally {
    await restore();
  }
});
