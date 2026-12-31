import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";
import { GET, PUT } from "@/app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route";
import { GET as overview } from "@/app/api/courses/[courseId]/understanding/route";
import { expectedUserHeaders } from "@/lib/expectedUser";
import { editProductData } from "@/repositories/productRepository";
import { getPool } from "@/services/persistence/db";
import * as store from "@/services/productStore";
import { SESSION_COOKIE } from "../harness";
import { verifiedUser } from "../../unit/helpers/my-learning";

test("switching learners after a quiz revision preserves each learner's knowledge history", async t => {
  assert.ok(process.env.DATABASE_URL);
  Object.assign(process.env, {
    APP_ENV: "DEV", STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    EMAIL_VERIFICATION_REQUIRED: "0", SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
  });
  const audit = new Client({ connectionString: process.env.DATABASE_URL });
  await audit.connect();
  t.after(async () => {
    await audit.end();
    await getPool().end();
  });

  const owner = await verifiedUser(store, "quiz-owner@example.test");
  const peer = await verifiedUser(store, "quiz-peer@example.test");
  const ownerToken = (await store.createSession(owner.id)).token;
  const peerToken = (await store.createSession(peer.id)).token;
  const courseId = "modeling-life";
  const lessonId = "modeling-life-lesson-2";
  const questions = [
    { id: "left", prompt: "Question one?", referenceAnswer: "One." },
    { id: "right", prompt: "Question two?", referenceAnswer: "Two." },
  ];
  await editProductData(data => {
    for (const userId of [owner.id, peer.id]) {
      data.entitlements.push({ id: randomUUID(), userId, courseId, state: "active", scope: "course",
        scopeId: courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
  });
  const setQuestions = (knowledge: typeof questions) => editProductData(data => {
    const course = data.courses.find(course => course.id === courseId);
    const lesson = course?.sections.flatMap(section => section.lessons).find(lesson => lesson.id === lessonId);
    assert.ok(lesson?.assessments);
    lesson.assessments.knowledge = knowledge;
  });
  await setQuestions(questions);

  const base = `http://localhost/api/courses/${courseId}`;
  const quizUrl = `${base}/lessons/${lessonId}/assessments/knowledge`;
  const overviewUrl = `${base}/understanding`;
  const quizContext = { params: Promise.resolve({ courseId, lessonId, kind: "knowledge" }) };
  const overviewContext = { params: Promise.resolve({ courseId }) };
  function request(url: string, token: string, expectedUser: string, body?: unknown) {
    return new Request(url, {
      method: body === undefined ? "GET" : "PUT",
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json",
        cookie: `${SESSION_COOKIE}=${token}`, ...expectedUserHeaders(expectedUser) },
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
    SELECT *, xmin::text AS row_commit FROM lesson_assessments
    WHERE course_id=$1 AND kind='knowledge' ORDER BY user_id, lesson_id`, [courseId])).rows;
  async function history(token: string, userId: string) {
    const { data } = await reply(overview(request(overviewUrl, token, userId), overviewContext), 200);
    return data.lessons.find((lesson: { id: string }) => lesson.id === lessonId).knowledge;
  }
  const previous = await reply(GET(request(quizUrl, ownerToken, owner.id), quizContext), 200);
  const completed = async (token: string, userId: string, label: string, score: number) => {
    const payload = { expectedVersion: 0, clientEventId: randomUUID(), knowledgeRevision: previous.knowledgeRevision,
      attempt: { kind: "knowledge", phase: "result", index: 1, responses: [
        { answer: `${label} first`, rating: score === 50 ? "right" : "wrong" },
        { answer: `${label} second`, rating: "wrong" },
      ] } };
    const { data } = await reply(PUT(request(quizUrl, token, userId, payload), quizContext), 200);
    assert.equal(data.latestResult.score, score);
    return data;
  };
  const ownerHistory = await completed(ownerToken, owner.id, "owner", 50);
  const peerHistory = await completed(peerToken, peer.id, "peer", 0);
  const baseline = await rows();
  assert.equal(baseline.length, 2);
  assert.deepEqual(baseline.find(row => row.user_id === owner.id)?.record, ownerHistory);
  assert.deepEqual(baseline.find(row => row.user_id === peer.id)?.record, peerHistory);

  await setQuestions([...questions].reverse());
  const stalePageGet = await reply(GET(request(quizUrl, peerToken, owner.id), quizContext), 403);
  const staleOverview = await reply(overview(request(overviewUrl, peerToken, owner.id), overviewContext), 403);
  for (const rejected of [stalePageGet, staleOverview]) {
    assert.equal(rejected.code, "account_changed");
    assert.equal(rejected.data, undefined);
  }
  const draftAttempt = { kind: "knowledge", phase: "answer", index: 0,
    responses: [{ answer: "Peer's new draft", rating: null }, { answer: "", rating: null }] };
  const oldPageSave = { expectedVersion: ownerHistory.version, clientEventId: randomUUID(),
    knowledgeRevision: previous.knowledgeRevision, attempt: draftAttempt };
  const stalePut = await reply(PUT(request(quizUrl, peerToken, owner.id, oldPageSave), quizContext), 403);
  assert.equal(stalePut.code, "account_changed");
  assert.equal(stalePut.data, undefined);
  assert.deepEqual(await rows(), baseline, "stale page cannot read or rewrite either owner's row");

  const current = await reply(GET(request(quizUrl, peerToken, peer.id), quizContext), 200);
  assert.equal(current.definition.knowledge[0].id, "right");
  assert.notEqual(current.knowledgeRevision, previous.knowledgeRevision);
  assert.deepEqual(current.data, peerHistory);
  assert.deepEqual((await reply(GET(request(quizUrl, ownerToken, owner.id), quizContext), 200)).data, ownerHistory);
  for (const [token, userId, score] of [[ownerToken, owner.id, 50], [peerToken, peer.id, 0]] as const) {
    const summary = await history(token, userId);
    assert.equal(summary.status, "not_started");
    assert.equal(summary.answered, 0);
    assert.equal(summary.latestResult, score);
  }
  assert.deepEqual(await rows(), baseline, "opening revised questions and viewing history leaves both rows intact");
  t.diagnostic("Old quiz GET, PUT and overview returned account_changed without changing either row. Revised views retained only each owner's prior score.");

  const save = { expectedVersion: current.data.version, clientEventId: randomUUID(),
    knowledgeRevision: current.knowledgeRevision, attempt: draftAttempt };
  const { data: saved } = await reply(PUT(request(quizUrl, peerToken, peer.id, save), quizContext), 200);
  assert.equal(saved.version, peerHistory.version + 1);
  assert.equal(saved.knowledgeRevision, current.knowledgeRevision);
  assert.deepEqual(saved.latestResult, peerHistory.latestResult);
  const persisted = await rows();
  assert.equal(persisted.length, 2);
  assert.deepEqual(persisted.find(row => row.user_id === owner.id), baseline.find(row => row.user_id === owner.id));
  const peerRow = persisted.find(row => row.user_id === peer.id);
  assert.equal(peerRow.version, saved.version);
  assert.equal(peerRow.last_event_id, save.clientEventId);
  assert.deepEqual(peerRow.record, saved);
  assert.deepEqual(peerRow.record.attempt, draftAttempt);
  assert.equal((await history(peerToken, peer.id)).latestResult, 0);
  assert.equal((await history(ownerToken, owner.id)).latestResult, 50);
  t.diagnostic(`Fresh peer save advanced only the peer to version ${saved.version}. Owner row and xmin stayed identical.`);
});
