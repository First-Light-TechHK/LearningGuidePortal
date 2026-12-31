import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { dueAssessments, saveLessonAssessment, type JobRecord } from "@/repositories/lessonAssessmentRepository";
import { editProductData } from "@/repositories/productRepository";
import { runAssessmentJob } from "@/services/applicationAssessmentWorker";
import { getPool } from "@/services/persistence/db";
import * as store from "@/services/productStore";
import { verifiedUser } from "../../unit/helpers/my-learning";

test("worker persists upstream backoff without crossing assessment deadlines or retry budgets", async t => {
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
  const courseId = "modeling-life", lessonId = "modeling-life-lesson-2";
  const labels = ["header", "release", "short-hint", "invalid-hint", "equal", "inside", "attempts", "preparations", "forbidden", "invalid"] as const;
  type Case = typeof labels[number];
  const users = new Map<Case, string>();
  for (const label of labels) users.set(label, (await verifiedUser(store, `m55-${label}@example.test`)).id);
  await editProductData(data => {
    for (const userId of users.values()) {
      data.entitlements.push({ id: randomUUID(), userId, courseId, state: "active", scope: "course",
        scopeId: courseId, source: "purchase", validTo: "2099-01-01T00:00:00Z" });
    }
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-27T12:00:00.000Z") });
  t.mock.method(Math, "random", () => 0);
  const iso = (ms: number) => new Date(ms).toISOString();
  const dimensions = [{ key: "d1", name: "Reasoning" }];
  const referenceAnswer = { status: "available", contentMarkdown: "Published synthetic reference", sourceTitle: "Fixture" };
  const accepted = [{ ...dimensions[0], result: "correct", process: "unknown", reason: "Supported", evidence: "Synthetic" }];
  async function enqueue(label: Case, { budget = 60000, attempts = 0, preparations = 1, prepare = false, releaseId = "synthetic" } = {}) {
    const id = randomUUID(), eventId = randomUUID(), userId = users.get(label)!;
    const answer = `Synthetic answer for ${label}`, startedAt = iso(Date.now());
    const record: JobRecord = {
      lessonId, kind: "application", version: 1,
      attempt: { kind: "application", phase: "evaluating", answer }, updatedAt: startedAt, completedAt: null,
      evaluation: { id, eventId, locale: "en-GB", requestHash: "fixture", status: "pending", startedAt,
        questionParagraphs: ["Explain."], ...(releaseId && { releaseId }),
        progress: { stage: "queued", dimensions: prepare ? [] : dimensions, rows: [] } },
      submissions: [{ id, answer, submittedAt: startedAt }],
      assessmentJob: { userId, courseId, requestId: randomUUID(), contentLanguage: "en-GB", dueAt: startedAt,
        expiresAt: iso(Date.now() + budget), attempts, preparations, issues: [], accepted: [] },
    };
    return await saveLessonAssessment(userId, courseId, lessonId, "application", 0, eventId, "fixture", record) as JobRecord;
  }
  const read = async (userId: string) => {
    const result = await audit.query(`SELECT version, last_event_id, xmin::text AS row_commit, record
      FROM lesson_assessments WHERE user_id=$1 AND course_id=$2 AND lesson_id=$3 AND kind='application'`,
    [userId, courseId, lessonId]);
    assert.equal(result.rowCount, 1);
    return result.rows[0];
  };
  const calls: { method: string | undefined; attempt?: number }[] = [];
  let respond: (input?: { evaluationId: string; releaseId: string; attemptId: string; attempt: number }) => Response;
  t.mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    assert.equal(new URL(url).hostname, "ks.example.test");
    const input = options.body ? JSON.parse(String(options.body)) : undefined;
    calls.push({ method: options.method, attempt: input?.attempt });
    return respond(input);
  });
  const rateLimit = () => Response.json({ error: { code: "busy" } }, { status: 429, headers: { "Retry-After": "8" } });

  const first = await enqueue("header");
  const responseAt = Date.now() + 120;
  respond = () => { t.mock.timers.setTime(responseAt); return rateLimit(); };
  await runAssessmentJob(first);
  const saved = await read(first.assessmentJob.userId);
  const dueAt = responseAt + 8000;
  assert.equal(saved.record.assessmentJob.dueAt, iso(dueAt));
  assert.equal(saved.record.assessmentJob.leaseId, undefined);
  assert.equal(saved.record.assessmentJob.attempts, 1);
  assert.deepEqual(saved.record.assessmentJob.issues, ["http_429"]);
  t.mock.timers.setTime(dueAt - 1);
  assert.equal((await dueAssessments(iso(Date.now()))).length, 0);
  await runAssessmentJob(saved.record);
  assert.equal(calls.length, 1);
  assert.deepEqual(await read(first.assessmentJob.userId), saved);
  t.mock.timers.setTime(dueAt);
  const [ready] = await dueAssessments(iso(Date.now()));
  assert.equal(ready?.evaluation?.id, first.evaluation?.id);
  respond = input => Response.json({ data: { ...input, dimensions, referenceAnswer, accepted, errors: [], feedback: {
    schemaVersion: "application_feedback.v4", diagnosis: "Synthetic result.", dimensions: accepted,
    overallBand: "developing", needsReview: false, reviewReason: null, whatYouDidWell: [], areasToImprove: [],
  } } });
  await runAssessmentJob(ready);
  const result = await read(first.assessmentJob.userId);
  assert.equal(result.record.evaluation.status, "done");
  assert.equal(result.record.assessmentJob, undefined);
  assert.deepEqual(result.record.submissions.map((submission: { result?: { evaluationId: string } }) => submission.result?.evaluationId), [first.evaluation?.id]);
  assert.deepEqual(calls, [{ method: "POST", attempt: 1 }, { method: "POST", attempt: 2 }]);
  t.diagnostic(`429 dueAt=${iso(dueAt)}; held at dueAt-1ms and completed one result at dueAt.`);

  const release = await enqueue("release", { prepare: true, preparations: 0, releaseId: "" });
  respond = () => Response.json({ error: { code: "busy", details: { retryAfterMs: 2400 } } }, { status: 503 });
  const beforeRelease = calls.length;
  await runAssessmentJob(release);
  const releaseJob = (await read(release.assessmentJob.userId)).record.assessmentJob;
  assert.deepEqual(calls.slice(beforeRelease), [{ method: "GET", attempt: undefined }]);
  assert.equal(releaseJob.dueAt, iso(Date.now() + 2400));
  assert.equal(releaseJob.attempts, 0);
  assert.equal(releaseJob.preparations, 1);

  for (const label of ["short-hint", "invalid-hint"] as const) {
    const current = await enqueue(label);
    respond = label === "short-hint"
      ? () => Response.json({ error: { code: "busy", details: { retryAfterMs: 100 } } }, { status: 429 })
      : () => Response.json({ error: { code: "busy" } }, { status: 429, headers: { "Retry-After": "invalid" } });
    await runAssessmentJob(current);
    assert.equal((await read(current.assessmentJob.userId)).record.assessmentJob.dueAt, iso(Date.now() + 300));
  }

  respond = rateLimit;
  const inside = await enqueue("inside", { budget: 8001 });
  await runAssessmentJob(inside);
  assert.equal((await read(inside.assessmentJob.userId)).record.assessmentJob.dueAt, iso(Date.now() + 8000));
  for (const [label, options] of [["equal", { budget: 8000 }], ["attempts", { attempts: 3 }],
    ["preparations", { prepare: true, preparations: 2 }], ["forbidden", {}], ["invalid", {}]] as const) {
    const current = await enqueue(label, options);
    if (label === "forbidden") respond = () => Response.json({ error: { code: "forbidden" } }, { status: 403, headers: { "Retry-After": "8" } });
    if (label === "invalid") respond = () => Response.json({ error: { code: "TERMINAL" } }, { status: 422 });
    const callsBefore: number = calls.length;
    await runAssessmentJob(current);
    const failed = (await read(current.assessmentJob.userId)).record;
    assert.equal(calls.length, callsBefore + 1, label);
    assert.equal(failed.evaluation.status, "failed", label);
    const terminal = label === "forbidden" || label === "invalid";
    assert.equal(failed.evaluation.failureReason, terminal ? "serviceUnavailable" : "rateLimited", label);
    assert.equal(failed.assessmentJob.dueAt, undefined, label);
    assert.equal(failed.assessmentJob.leaseId, undefined, label);
    // The final attempt's 9s backoff floor exceeds the upstream 8s hint.
    const delay = label === "attempts" ? 9000 : 8000;
    assert.deepEqual(failed.assessmentJob.recovery, terminal ? undefined : { retryAt: iso(Date.now() + delay) }, label);
    assert.ok(!(await dueAssessments("9999-01-01T00:00:00.000Z")).some(row => row.evaluation?.id === current.evaluation?.id), label);
    assert.equal(failed.submissions[0].result, undefined, label);
  }
  t.diagnostic("Release 503 kept its 2400ms hint. Backoff floor, invalid hint, equal deadline, final attempts, preparations and 403 retained their terminal or retry behavior.");
});
