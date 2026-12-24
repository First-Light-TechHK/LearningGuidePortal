import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isolate, jsonRequest, setCookie, SESSION_COOKIE } from "../io/harness";
import { readProductData, writeProductData, verifiedUser, COURSE_ID } from "./helpers/my-learning";
import { getApplicationTestSample } from "../../services/applicationTestSample";

const LESSON_ID = "legacy-english-only";
const ACCESS_COOKIE = SESSION_COOKIE;

test("legacy samples on a Chinese site expose and use the effective English learning language", async t => {
  const { restore } = await isolate("lg-legacy-assessment-language-");
  const oldBase = process.env.KS_TUTOR_BASE_URL;
  const oldKey = process.env.KS_TUTOR_API_KEY;
  try {
    process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
    process.env.KS_TUTOR_API_KEY = "test-key";
    const store = await import("../../services/productStore");
    const routes = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
    const evaluateRoute = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
    const tutorRoute = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/tutor/route");
    const user = await verifiedUser(store, "legacy-sample-language@example.test");
    const { quote } = await store.createQuote(user.id, "everything-pc-6");
    await store.completeDemoCheckout(user.id, quote.id);
    const data = await readProductData();
    const course = data.courses.find((item: { id: string }) => item.id === COURSE_ID);
    course.defaultContentLanguage = "en-GB";
    course.sections.push({
      id: "legacy-section",
      title: "Legacy",
      lessons: [{
        id: LESSON_ID,
        title: "English lesson",
        titlesByLanguage: { "en-GB": "English lesson", "zh-CN": "中文标题" },
        summary: "English summary",
        body: "",
        durationMinutes: 1,
        isPublic: true,
        contents: [],
        mediaByLanguage: {
          "en-GB": {
            summary: "English summary",
            durationSeconds: 60,
            contents: [{ id: "en-video", type: "video", mode: "lecture", title: "English video", url: "/en.mp4", nodes: [] }],
          },
        },
      }],
    });
    await writeProductData(data);
    setCookie(ACCESS_COOKIE, (await store.createSession(user.id)).token);

    const assessmentContext = (kind: "knowledge" | "application") => ({
      params: Promise.resolve({ courseId: COURSE_ID, lessonId: LESSON_ID, kind }),
    });
    for (const kind of ["application", "knowledge"] as const) {
      const response = await routes.GET(jsonRequest("GET", "http://localhost/api/assessments", undefined, {
        "x-learning-content-language": "zh-CN",
      }), assessmentContext(kind));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.learningLanguage, "en-GB", `${kind} GET reports the effective content language for legacy samples`);
      assert.equal(body.definition, undefined, "legacy lessons keep using sample content");
    }

    const ksRequests: Array<{ path: string; body: Record<string, unknown> }> = [];
    t.mock.method(globalThis, "fetch", async (input: unknown, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/application-assessment/release/")) {
        return Response.json({ data: { releaseId: "fixture-release" } });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      ksRequests.push({ path: url.pathname, body });
      if (url.pathname.endsWith("/application-assessment/tutor")) {
        const reply = {
          text: "What supports your answer?",
          state: { key: "basis", question: "What supports your answer?", prompted: false, completed: [], returns: [] },
        };
        return Response.json({ data: reply });
      }
      return Response.json({
        data: {
          evaluationId: body.evaluationId,
          status: "evaluated",
          yourAnswer: body.answer,
          releaseId: body.releaseId ?? "fixture-release",
          referenceAnswer: { status: "unavailable", contentMarkdown: null, sourceTitle: null },
          feedback: {
            schemaVersion: "application_feedback.v2", overallBand: "developing",
            whatYouDidWell: [], areasToImprove: ["Explain."], needsReview: false, reviewReason: null,
          },
        },
      });
    });

    const evaluateResponse = await evaluateRoute.POST(jsonRequest("POST", "http://localhost/api/evaluate", {
      clientEventId: randomUUID(),
      expectedVersion: 0,
      locale: "zh-CN",
      attempt: { kind: "application", answer: "The population reaches a mixed equilibrium.", phase: "answer" },
    }), { params: Promise.resolve({ courseId: COURSE_ID, lessonId: LESSON_ID }) });
    assert.equal(evaluateResponse.status, 200);
    const { data: saved } = await evaluateResponse.json();
    assert.equal(saved.evaluation.locale, "en-GB", "the evaluation claim follows the effective language");
    assert.deepEqual(saved.evaluation.questionParagraphs, getApplicationTestSample("en-GB").paragraphs,
      "the bound legacy question uses the effective-language sample");
    const evaluationRequest = ksRequests.find(request => request.path.endsWith("/application-assessment"));
    assert.ok(evaluationRequest, "the evaluation request reaches KS");
    assert.equal(evaluationRequest.body.locale, "en-GB");
    assert.equal(evaluationRequest.body.contentLanguage, "en-GB");
    assert.match(String(evaluationRequest.body.question), /hawks and white doves/i);

    const tutorResponse = await tutorRoute.POST(jsonRequest("POST", "http://localhost/api/tutor", {
      evaluationId: saved.evaluation.id,
      locale: "zh-CN",
      action: "start",
      message: "",
      version: 0,
      eventId: randomUUID(),
    }), { params: Promise.resolve({ courseId: COURSE_ID, lessonId: LESSON_ID }) });
    assert.equal(tutorResponse.status, 200);
    const tutorRequest = ksRequests.find(request => request.path.endsWith("/application-assessment/tutor"));
    assert.ok(tutorRequest, "the tutor request reaches KS");
    assert.equal(tutorRequest.body.locale, "en-GB", "the AT tutor works in the effective language");
    assert.equal(tutorRequest.body.uiLocale, "zh-CN", "the UI locale remains the site locale");
    assert.equal(tutorRequest.body.contentLanguage, "en-GB");
  } finally {
    if (oldBase === undefined) delete process.env.KS_TUTOR_BASE_URL;
    else process.env.KS_TUTOR_BASE_URL = oldBase;
    if (oldKey === undefined) delete process.env.KS_TUTOR_API_KEY;
    else process.env.KS_TUTOR_API_KEY = oldKey;
    await restore();
  }
});
