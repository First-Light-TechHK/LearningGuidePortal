import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { expectedUserHeaders } from "@/lib/expectedUser";
import { editProductData } from "@/repositories/productRepository";
import { dueAssessments } from "@/repositories/lessonAssessmentRepository";
import { runAssessmentJob } from "@/services/applicationAssessmentWorker";
import { getPool } from "@/services/persistence/db";
import * as store from "@/services/productStore";
import { GET, PUT } from "@/app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route";
import { POST } from "@/app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route";
import { SESSION_COOKIE } from "../harness";
import { verifiedUser } from "../../unit/helpers/my-learning";

test("assessment routes preserve revisions, replay, cancellation and account ownership in PostgreSQL", async t => {
  const database = process.env.DATABASE_URL;
  assert.ok(database);
  const schema = "assessment_lifecycle_" + randomUUID().replaceAll("-", "");
  const setup = new Client({ connectionString: database });
  await setup.connect();
  try { await setup.query("CREATE SCHEMA " + schema); }
  finally { await setup.end(); }
  const scoped = new URL(database);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  process.env.DATABASE_URL = scoped.toString();
  Object.assign(process.env, {
    APP_ENV: "DEV",
    STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local",
    EMAIL_VERIFICATION_REQUIRED: "0",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
    KS_TUTOR_BASE_URL: "https://ks.example.test",
    KS_TUTOR_API_KEY: "synthetic",
  });
  const audit = new Client({ connectionString: process.env.DATABASE_URL });
  await audit.connect();
  t.after(async () => {
    await audit.end();
    await getPool().end();
  });

  const owner = await verifiedUser(store, "assessment-owner@example.test");
  const peer = await verifiedUser(store, "assessment-peer@example.test");
  const token = (await store.createSession(owner.id)).token;
  const peerToken = (await store.createSession(peer.id)).token;
  const courseId = "modeling-life";
  const lessonId = "modeling-life-lesson-2";
  const putQuestions = (reverse: boolean) => editProductData(data => {
    const course = data.courses.find(course => course.id === courseId);
    const lesson = course?.sections.flatMap(section => section.lessons).find(lesson => lesson.id === lessonId);
    assert.ok(lesson?.assessments?.application);
    const questions = [
      { id: "left", prompt: "Question one?", referenceAnswer: "One." },
      { id: "right", prompt: "Question two?", referenceAnswer: "Two." },
    ];
    lesson.assessments.knowledge = reverse ? questions.reverse() : questions;
  });
  await editProductData(data => {
    for (const userId of [owner.id, peer.id]) {
      data.entitlements.push({ id: randomUUID(), userId, courseId, state: "active", scope: "course",
        scopeId: courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
  });
  await putQuestions(false);

  const knowledge = { params: Promise.resolve({ courseId, lessonId, kind: "knowledge" }) };
  const application = { params: Promise.resolve({ courseId, lessonId, kind: "application" }) };
  const base = "http://localhost/api/courses/" + courseId + "/lessons/" + lessonId + "/assessments/";
  function request(kind: string, method = "GET", body?: unknown, sessionToken = token,
                   expectedUser = owner.id, extraHeaders?: Record<string, string>) {
    return new Request(base + kind, {
      method,
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json",
        cookie: SESSION_COOKIE + "=" + sessionToken, ...expectedUserHeaders(expectedUser), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function reply(response: Promise<Response>, status: number) {
    const received = await response;
    const body = await received.json();
    assert.equal(received.status, status, JSON.stringify(body));
    return body;
  }
  const rows = async () => (await audit.query(`
    SELECT user_id, kind, version, last_event_id, record
    FROM lesson_assessments ORDER BY user_id, lesson_id, kind`)).rows;

  const original = await reply(GET(request("knowledge"), knowledge), 200);
  assert.equal(original.data, null);
  assert.match(original.knowledgeRevision, /^[a-f0-9]{64}$/);
  const attempt = { kind: "knowledge", index: 1, phase: "result",
    responses: [{ answer: "One", rating: "right" }, { answer: "Maybe three", rating: "wrong" }] };
  const firstWrite = { expectedVersion: 0, clientEventId: randomUUID(), knowledgeRevision: original.knowledgeRevision, attempt };
  const first = (await reply(PUT(request("knowledge", "PUT", firstWrite), knowledge), 200)).data;
  assert.equal(first.latestResult.score, 50);
  assert.deepEqual((await reply(PUT(request("knowledge", "PUT", firstWrite), knowledge), 200)).data, first);
  const firstRows = await rows();
  assert.deepEqual(firstRows.map(row => row.record), [first]);

  await putQuestions(true);
  const current = await reply(GET(request("knowledge", "GET", undefined, token, owner.id,
    { "x-application-question-id": "another-question" }), knowledge), 200);
  assert.equal(current.definition.knowledge[0].id, "right");
  assert.notEqual(current.knowledgeRevision, original.knowledgeRevision);
  assert.deepEqual(current.data, first);
  const reusedEvent = { ...firstWrite, knowledgeRevision: current.knowledgeRevision };
  assert.equal((await reply(PUT(request("knowledge", "PUT", reusedEvent), knowledge), 409)).code,
    "ASSESSMENT_CONFLICT");
  const writeAfterEdit = { ...firstWrite, clientEventId: randomUUID(), expectedVersion: first.version };
  assert.equal((await reply(PUT(request("knowledge", "PUT", writeAfterEdit), knowledge), 409)).code,
    "ASSESSMENT_SOURCE_CHANGED");
  assert.equal((await reply(PUT(request("knowledge", "PUT", writeAfterEdit, peerToken), knowledge), 403)).code,
    "account_changed");
  assert.deepEqual(await rows(), firstRows);

  const revised = { ...writeAfterEdit, knowledgeRevision: current.knowledgeRevision };
  const concurrent = await Promise.all([
    PUT(request("knowledge", "PUT", revised), knowledge),
    PUT(request("knowledge", "PUT", { ...revised, clientEventId: randomUUID() }), knowledge),
  ]);
  assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 409]);
  const knowledgeRows = await rows();
  assert.equal(knowledgeRows[0].record.knowledgeRevision, current.knowledgeRevision);
  assert.equal(knowledgeRows[0].version, 2);

  const peerDraft = { clientEventId: randomUUID(), expectedVersion: 0,
    attempt: { kind: "application", phase: "answer", answer: "Unrelated learner's draft" } };
  await reply(PUT(request("application", "PUT", peerDraft, peerToken, peer.id), application), 200);
  const peerRows = (await rows()).filter(row => row.user_id === peer.id);
  assert.equal(peerRows.length, 1);

  let mode: "retry" | "fail" | "late" = "retry";
  let claim: () => void = () => assert.fail("Missing worker gate");
  let release: () => void = () => assert.fail("Missing result gate");
  const claimed = new Promise<void>(resolve => { claim = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const dimensions = [{ key: "d1", name: "Reasoning" }];
  const accepted = [{ ...dimensions[0], result: "correct", process: "unknown", reason: "Supported", evidence: "Original" }];
  const referenceAnswer = { status: "available", contentMarkdown: "Published answer", sourceTitle: "Test reference" };
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    assert.equal(new URL(url).hostname, "ks.example.test");
    if (options.method === "GET") return Response.json({ data: { releaseId: "synthetic-release" } });
    const input = JSON.parse(String(options.body));
    const base = { evaluationId: input.evaluationId, releaseId: input.releaseId,
      attemptId: input.attemptId, dimensions, referenceAnswer, errors: [] };
    calls++;
    if (!input.attempt) return Response.json({ data: { ...base, accepted: [] } });
    if (mode === "retry") return Response.json({ error: { code: "TEMPORARY" } }, { status: 503 });
    if (mode === "fail") return Response.json({ error: { code: "TEMPORARY" } }, { status: 503, headers: { "Retry-After": "500" } });
    claim();
    await held;
    return Response.json({ data: { ...base, accepted, feedback: {
      schemaVersion: "application_feedback.v4", diagnosis: "Checked reasoning.", dimensions: accepted,
      overallBand: "developing", needsReview: false, reviewReason: null,
      whatYouDidWell: [], areasToImprove: [],
    } } });
  });

  const submission = { clientEventId: randomUUID(), expectedVersion: 0, background: true, locale: "en-GB",
    attempt: { kind: "application", phase: "answer", answer: "Original response" } };
  const submit = (value = submission) => POST(request("application/evaluate", "POST", value), application);
  const claims = await Promise.all([reply(submit(), 202), reply(submit(), 202)]);
  const id = claims[0].data.evaluation.id;
  assert.equal(claims[1].data.evaluation.id, id);
  assert.equal(calls, 0);
  const read = () => reply(GET(request("application"), application), 200).then(body => body.data);
  const job = async () => {
    const pending = (await dueAssessments("9999-01-01T00:00:00.000Z")).find(row => row.evaluation?.id === id);
    assert.ok(pending, "one matching persisted job");
    return pending;
  };
  await runAssessmentJob(await job());
  await runAssessmentJob(await job());
  const retry = await job();
  assert.equal(retry.assessmentJob.attempts, 1);
  assert.equal(retry.evaluation?.progress?.stage, "retrying");
  assert.ok(Date.parse(retry.assessmentJob.dueAt) > Date.parse(retry.updatedAt));
  mode = "fail";
  const now = Date.parse(retry.assessmentJob.dueAt);
  t.mock.timers.enable({ apis: ["Date"], now });
  await runAssessmentJob(retry);
  const failed = await read();
  assert.equal(failed.evaluation.status, "failed");
  assert.equal(failed.evaluation.result, undefined);
  assert.deepEqual(await dueAssessments("9999-01-01T00:00:00.000Z"), []);
  assert.equal((await reply(submit(), 200)).data.version, failed.version);
  assert.equal((await reply(submit({ ...submission, expectedVersion: failed.version }), 200)).data.version, failed.version);
  assert.equal(failed.evaluation.failureReason, "serviceUnavailable");
  assert.equal(failed.evaluation.recovery.retryAt, new Date(now + 500000).toISOString());
  const action = { action: "resume", evaluationId: id, clientEventId: randomUUID(), expectedVersion: failed.version, locale: submission.locale };
  const resume = () => POST(request("application/evaluate", "POST", action), application);
  await reply(resume(), 429);
  t.mock.timers.setTime(now + 500000);
  const retried = (await reply(resume(), 202)).data;
  assert.equal((await reply(resume(), 202)).data.version, retried.version);
  assert.equal(retried.evaluation.id, id);
  assert.equal(retried.evaluation.releaseId, failed.evaluation.releaseId);
  assert.deepEqual(retried.submissions, failed.submissions);

  mode = "late";
  const finishing = runAssessmentJob(await job());
  const completion = assert.rejects(finishing, { code: "ASSESSMENT_CONFLICT" });
  try {
    await Promise.race([claimed, finishing.then(() => assert.fail("Worker finished before cancellation"))]);
    const active = await read();
    const blockedRows = await rows();
    const draft = { clientEventId: randomUUID(), expectedVersion: active.version, replacing: id,
      attempt: { ...submission.attempt, answer: "New draft" } };
    assert.equal((await reply(GET(request("application?view=status&evaluationId=" + id, "GET", undefined, peerToken), application), 403)).code,
      "account_changed");
    assert.equal((await reply(PUT(request("application", "PUT", draft, peerToken), application), 403)).code,
      "account_changed");
    assert.equal((await reply(PUT(request("application", "PUT", { ...draft, replacing: randomUUID() }), application), 409)).code,
      "ASSESSMENT_CONFLICT");
    assert.deepEqual(await rows(), blockedRows);
    const saved = (await reply(PUT(request("application", "PUT", draft), application), 200)).data;
    assert.equal(saved.evaluation, undefined);
    assert.deepEqual(saved.submissions, failed.submissions);
    assert.deepEqual((await reply(PUT(request("application", "PUT", draft), application), 200)).data, saved);
    assert.equal((await reply(PUT(request("application", "PUT", { ...draft, replacing: randomUUID() }), application), 409)).code,
      "ASSESSMENT_CONFLICT");
  } finally {
    release();
    await completion;
  }

  assert.equal((await read()).attempt.answer, "New draft");
  assert.equal((await reply(GET(request("application?view=status&evaluationId=" + id), application), 409)).code,
    "ASSESSMENT_CONFLICT");
  assert.deepEqual(await dueAssessments("9999-01-01T00:00:00.000Z"), []);
  const final = await rows();
  assert.deepEqual(final.filter(row => row.kind === "knowledge"), knowledgeRows);
  assert.equal(final.length, 3);
  assert.deepEqual(final.filter(row => row.user_id === peer.id), peerRows);
  const ownerApplication = final.find(row => row.kind === "application" && row.user_id === owner.id);
  assert.ok(ownerApplication);
  const savedRow = ownerApplication.record;
  assert.equal(savedRow.attempt.answer, "New draft");
  assert.equal(savedRow.evaluation, undefined);
  assert.equal(savedRow.assessmentJob, undefined);
  assert.deepEqual(savedRow.submissions, failed.submissions);
});
