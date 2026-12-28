import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { editProductData } from "@/repositories/productRepository";
import { dueAssessments } from "@/repositories/lessonAssessmentRepository";
import { submitApplicationAssessment } from "@/services/applicationAssessmentService";
import { runAssessmentJob, startAssessmentWorker } from "@/services/applicationAssessmentWorker";
import { getPool } from "@/services/persistence/db";
import * as store from "@/services/productStore";
import { verifiedUser } from "../../unit/helpers/my-learning";

async function waitFor(check: () => Promise<boolean>, description: string) {
  const deadline = Date.now() + 15_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, description);
    await delay(30);
  }
}

test("PostgreSQL worker drains only its claimed evaluation and leaves a waiting scan without claiming another", async t => {
  assert.ok(process.env.DATABASE_URL);
  Object.assign(process.env, {
    APP_ENV: "DEV",
    STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local",
    EMAIL_VERIFICATION_REQUIRED: "0",
    KS_TUTOR_BASE_URL: "https://ks.example.test",
    KS_TUTOR_API_KEY: "synthetic",
  });
  const audit = new Client({ connectionString: process.env.DATABASE_URL });
  await audit.connect();
  let stopWorker: (() => Promise<void>) | undefined;
  const { promise: stepGate, resolve: releaseStep } = Promise.withResolvers<void>();
  t.after(async () => {
    releaseStep();
    await stopWorker?.();
    await audit.end();
    await getPool().end();
  });
  const courseId = "modeling-life";
  const lessonId = "modeling-life-lesson-2";
  const first = await verifiedUser(store, `worker-${randomUUID()}@example.test`);
  const second = await verifiedUser(store, `worker-${randomUUID()}@example.test`);
  await editProductData(data => {
    for (const userId of [first.id, second.id]) {
      data.entitlements.push({ id: randomUUID(), userId, courseId, state: "active", scope: "course",
        scopeId: courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
  });
  const submit = (learnerId: string) => submitApplicationAssessment(learnerId, courseId, lessonId, {
    clientEventId: randomUUID(), expectedVersion: 0, background: true, locale: "en-GB",
    attempt: { kind: "application", phase: "answer", answer: "A synthetic worker response." },
  });

  const { promise: claimSeen, resolve: announceClaim } = Promise.withResolvers<void>();
  const dimension = { key: "d1", name: "Reasoning" };
  const accepted = [{ ...dimension, result: "correct", process: "unknown", reason: "Supported", evidence: "Synthetic" }];
  const referenceAnswer = { status: "available", contentMarkdown: "Synthetic reference", sourceTitle: "Fixture" };
  const calls: { evaluationId: string; attempt: number }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    assert.equal(new URL(url).hostname, "ks.example.test");
    if (options.method === "GET") return Response.json({ data: { releaseId: "synthetic-release" } });
    const input = JSON.parse(String(options.body));
    const base = { evaluationId: input.evaluationId, releaseId: input.releaseId,
      attemptId: input.attemptId, dimensions: [dimension], referenceAnswer, errors: [] };
    calls.push({ evaluationId: input.evaluationId, attempt: input.attempt });
    if (input.attempt === 0) return Response.json({ data: { ...base, accepted: [] } });
    announceClaim();
    await stepGate;
    return Response.json({ data: { ...base, accepted, feedback: {
      schemaVersion: "application_feedback.v4", diagnosis: "Supported by the fixture.", dimensions: accepted,
      overallBand: "developing", needsReview: false, reviewReason: null,
      whatYouDidWell: [], areasToImprove: [],
    } } });
  });

  const firstId = (await submit(first.id)).evaluation!.id;
  const due = async (id: string) => {
    const job = (await dueAssessments("9999-01-01T00:00:00.000Z")).find(row => row.evaluation?.id === id);
    assert.ok(job);
    return job;
  };
  const read = async (id: string) => {
    const result = await audit.query(`
      SELECT version, last_event_id, record FROM lesson_assessments
      WHERE kind='application' AND record->'evaluation'->>'id'=$1`, [id]);
    assert.equal(result.rowCount, 1);
    return result.rows[0];
  };
  await runAssessmentJob(await due(firstId));
  const stale = await due(firstId);
  const oldMode = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: "development" });
  t.after(() => {
    if (oldMode === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
    else Object.assign(process.env, { NODE_ENV: oldMode });
  });
  t.mock.timers.enable({ apis: ["setInterval"] });
  stopWorker = startAssessmentWorker();
  assert.ok(stopWorker);
  const stop = stopWorker;
  assert.equal(startAssessmentWorker(), stop);
  t.mock.timers.tick(2000);
  await Promise.race([claimSeen, delay(15_000, undefined, { ref: false }).then(() => assert.fail("worker never claimed"))]);
  const claimed = await read(firstId);
  assert.equal(claimed.version, stale.version + 1);
  assert.ok(claimed.record.assessmentJob.leaseId);
  await assert.rejects(runAssessmentJob(stale), { code: "ASSESSMENT_CONFLICT" });
  assert.deepEqual(await read(firstId), claimed);

  const secondId = (await submit(second.id)).evaluation!.id;
  const waiting = await read(secondId);
  const scanWait = async () => (await audit.query<{ blocked: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM pg_stat_activity
      WHERE datname=current_database() AND pid<>pg_backend_pid()
        AND wait_event_type='Lock' AND query LIKE 'SELECT record FROM lesson_assessments%'
    ) AS blocked`)).rows[0].blocked;
  let drained = false;
  await audit.query("BEGIN");
  try {
    await audit.query("LOCK TABLE lesson_assessments IN ACCESS EXCLUSIVE MODE");
    t.mock.timers.tick(2000);
    await waitFor(scanWait, "expected a scan waiting on the assessment table");
    const stopping = stop();
    void stopping.then(() => { drained = true; });
    assert.equal(stop(), stopping);
    assert.equal(drained, false);
  } finally {
    await audit.query("COMMIT");
  }
  await waitFor(async () => !await scanWait(), "expected the stopped worker to leave the scan");
  t.mock.timers.tick(8000);
  assert.equal(drained, false, "drain waits for the claimed assessment");
  assert.deepEqual(await read(secondId), waiting);

  releaseStep();
  await stop();
  assert.equal(drained, true);
  t.mock.timers.tick(8000);
  const done = await read(firstId);
  assert.equal(done.version, claimed.version + 1);
  assert.equal(done.record.evaluation.status, "done");
  assert.equal(done.record.submissions.length, 1);
  assert.equal(done.record.submissions[0].result.evaluationId, firstId);
  assert.equal(done.record.assessmentJob, undefined);
  assert.deepEqual(await read(secondId), waiting);
  assert.deepEqual(calls, [{ evaluationId: firstId, attempt: 0 }, { evaluationId: firstId, attempt: 1 }]);
});
