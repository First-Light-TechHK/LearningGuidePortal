import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { Client } from "pg";
import { editProductData } from "@/repositories/productRepository";
import { dueAssessments } from "@/repositories/lessonAssessmentRepository";
import { submitApplicationAssessment } from "@/services/applicationAssessmentService";
import { runAssessmentJob } from "@/services/applicationAssessmentWorker";
import { readAssessment, writeAssessment } from "@/services/lessonAssessmentService";
import { getPool } from "@/services/persistence/db";
import * as store from "@/services/productStore";
import { verifiedUser } from "../../unit/helpers/my-learning";

test("an exited worker leaves recoverable leases and the successor cannot overwrite a newer answer", async t => {
  assert.ok(process.env.DATABASE_URL);
  Object.assign(process.env, {
    APP_ENV: "DEV", STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    EMAIL_VERIFICATION_REQUIRED: "0", KS_TUTOR_BASE_URL: "https://ks.example.test", KS_TUTOR_API_KEY: "synthetic",
  });
  const audit = new Client({ connectionString: process.env.DATABASE_URL });
  await audit.connect();
  t.after(async () => {
    await audit.end();
    await getPool().end();
  });
  const course = "modeling-life";
  const lesson = "modeling-life-lesson-2";
  const first = await verifiedUser(store, `recover-${randomUUID()}@example.test`);
  const second = await verifiedUser(store, `revise-${randomUUID()}@example.test`);
  await editProductData(data => {
    for (const userId of [first.id, second.id]) {
      data.entitlements.push({ id: randomUUID(), userId, courseId: course, state: "active", scope: "course",
        scopeId: course, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
  });

  t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    assert.equal(new URL(url).hostname, "ks.example.test");
    if (options.method === "GET") return Response.json({ data: { releaseId: "synthetic-release" } });
    const input = JSON.parse(String(options.body));
    assert.equal(input.attempt, 0, "the submitting process never performs final grading");
    return Response.json({ data: {
      evaluationId: input.evaluationId, releaseId: input.releaseId, attemptId: input.attemptId,
      dimensions: [{ key: "d1", name: "Reasoning" }], accepted: [], errors: [],
      referenceAnswer: { status: "available", contentMarkdown: "Synthetic reference", sourceTitle: "Fixture" },
    } });
  });
  const submission = {
    clientEventId: randomUUID(), expectedVersion: 0, background: true, locale: "en-GB",
    attempt: { kind: "application", phase: "answer", answer: "Original answer submitted for grading." },
  };
  const firstId = (await submitApplicationAssessment(first.id, course, lesson, submission)).evaluation!.id;
  const secondId = (await submitApplicationAssessment(second.id, course, lesson, {
    ...submission, clientEventId: randomUUID(),
  })).evaluation!.id;
  for (const id of [firstId, secondId]) {
    const job = (await dueAssessments(new Date().toISOString())).find(row => row.evaluation?.id === id);
    assert.ok(job);
    await runAssessmentJob(job);
  }
  const read = async (learnerId: string) => {
    const result = await audit.query(`
      SELECT version, last_event_id, xmin::text AS row_commit, record
      FROM lesson_assessments WHERE user_id=$1 AND course_id=$2 AND kind='application'`, [learnerId, course]);
    assert.equal(result.rowCount, 1);
    return result.rows[0];
  };

  function worker(mode: string, timing: string[] = []) {
    const child = spawn(process.execPath, [
      "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs",
      "tests/io/postgres/fixtures/m47-recovery-worker.ts", mode, firstId, secondId, ...timing,
    ], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "close");
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    t.after(async () => {
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) await exited;
    });
    async function see(marker: string) {
      while (!output.includes(marker)) {
        await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail(output))]);
      }
    }
    async function done() {
      assert.deepEqual(await exited, [0, null], output);
      t.diagnostic(`Worker ${child.pid} terminal output:\n${output.trim()}`);
    }
    return { child, see, done };
  }

  const beforeFirst = await read(first.id);
  const beforeSecond = await read(second.id);
  const abandoned = worker("leave");
  await abandoned.see("both leases persisted before natural exit");
  await abandoned.done();
  const claimedFirst = await read(first.id);
  const claimedSecond = await read(second.id);
  assert.equal(claimedFirst.version, beforeFirst.version + 1);
  assert.equal(claimedSecond.version, beforeSecond.version + 1);
  for (const row of [claimedFirst, claimedSecond]) {
    assert.ok(row.record.assessmentJob.leaseId);
    assert.equal(row.record.assessmentJob.attempts, 1);
    assert.equal(row.record.evaluation.result, undefined);
  }
  const leases = [claimedFirst, claimedSecond].map(row => Date.parse(row.record.assessmentJob.dueAt));
  const successor = worker("takeover", [String(Math.min(...leases) - 1), String(Math.max(...leases))]);
  assert.notEqual(successor.child.pid, abandoned.child.pid);
  await successor.see("successor found neither job before lease expiry");
  await successor.see("successor holds late grading result");

  const holding = await read(second.id);
  assert.equal(holding.version, claimedSecond.version + 1);
  assert.notEqual(holding.record.assessmentJob.leaseId, claimedSecond.record.assessmentJob.leaseId);
  const draft = {
    clientEventId: randomUUID(), expectedVersion: holding.version, replacing: secondId,
    attempt: { kind: "application", phase: "answer", answer: "New draft written during successor grading." },
  };
  let edited: Awaited<ReturnType<typeof read>>;
  try {
    await writeAssessment(second.id, course, lesson, "application", draft, "en-GB");
    // Each audit SELECT runs in its own transaction outside the service pool.
    edited = await read(second.id);
    assert.equal(edited.version, holding.version + 1);
    assert.equal(edited.last_event_id, draft.clientEventId);
    assert.equal(edited.record.attempt.answer, draft.attempt.answer);
    t.diagnostic(`Saved draft before worker release (version ${edited.version}, xmin ${edited.row_commit})`);
  } finally {
    successor.child.stdin.end("draft saved\n");
  }
  await successor.done();
  const afterLateResult = await read(second.id);
  assert.deepEqual(afterLateResult, edited, "the successor's late grading cannot alter the new row");
  t.diagnostic(`Saved draft after worker exit (version ${afterLateResult.version}, xmin ${afterLateResult.row_commit})`);
  const final = await read(first.id);
  assert.equal(final.version, claimedFirst.version + 2);
  assert.equal(final.record.evaluation.id, firstId);
  assert.equal(final.record.evaluation.status, "done");
  assert.equal(final.record.evaluation.result.yourAnswer, submission.attempt.answer);
  assert.equal(final.record.submissions.length, 1);
  assert.equal(final.record.submissions[0].result.evaluationId, firstId);
  assert.equal(final.record.assessmentJob, undefined);
  assert.equal((await submitApplicationAssessment(first.id, course, lesson, submission)).evaluation?.id, firstId);
  assert.deepEqual(await read(first.id), final, "replay causes no second row revision or grade");

  const currentDraft = await readAssessment(second.id, course, lesson, "application", "en-GB");
  assert.equal(currentDraft?.attempt.kind, "application");
  assert.equal(currentDraft.attempt.answer, draft.attempt.answer);
  assert.equal(currentDraft.evaluation, undefined);
  assert.equal(currentDraft.submissions?.[0].result, undefined);
  t.diagnostic("Verified one finalized result after takeover and exact row/xmin stability for replay and the later draft.");
});
