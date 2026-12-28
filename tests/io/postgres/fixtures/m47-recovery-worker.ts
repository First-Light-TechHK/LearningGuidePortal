import assert from "node:assert/strict";
import { createInterface } from "node:readline/promises";
import { mock } from "node:test";
import { AssessmentError } from "@/contracts/lesson-assessment";
import { dueAssessments } from "@/repositories/lessonAssessmentRepository";
import { runAssessmentJob } from "@/services/applicationAssessmentWorker";
import { getPool } from "@/services/persistence/db";

async function main() {
  const [mode, completeId, draftId, before, takeover] = process.argv.slice(2);
  assert.ok(mode === "leave" || mode === "takeover");
  const ids = [completeId, draftId];
  const due = async () => (await dueAssessments(new Date().toISOString()))
    .filter(job => ids.includes(job.evaluation!.id));
  const calls = new Map<string, number>();
  const dimension = { key: "d1", name: "Reasoning" };
  const accepted = [{ ...dimension, result: "correct", process: "unknown", reason: "Supported", evidence: "Synthetic" }];
  const referenceAnswer = { status: "available", contentMarkdown: "Synthetic reference", sourceTitle: "Fixture" };

  mock.method(globalThis, "fetch", async (url: string | URL, options: RequestInit) => {
    assert.equal(new URL(url).hostname, "ks.example.test");
    const input = JSON.parse(String(options.body));
    assert.ok(ids.includes(input.evaluationId));
    assert.equal(input.answer, "Original answer submitted for grading.");
    assert.equal(input.attempt, mode === "leave" ? 1 : 2);
    assert.equal(input.releaseId, "synthetic-release");
    calls.set(input.evaluationId, (calls.get(input.evaluationId) ?? 0) + 1);

    if (mode === "leave") {
      if (calls.size === ids.length) {
        await getPool().end();
        console.log("both leases persisted before natural exit");
      }
      // An unresolved response has no open I/O handle. The worker exits without
      // publishing feedback, while the already committed leases survive in PG.
      return new Promise<Response>(() => {});
    }
    if (input.evaluationId === draftId) {
      const inputGate = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
      try {
        console.log("successor holds late grading result");
        assert.equal(await inputGate.question(""), "draft saved");
      } finally {
        inputGate.close();
      }
    }
    return Response.json({ data: {
      evaluationId: input.evaluationId, releaseId: input.releaseId, attemptId: input.attemptId,
      dimensions: [dimension], referenceAnswer, errors: [], accepted,
      feedback: { schemaVersion: "application_feedback.v4", diagnosis: "Supported by the fixture.", dimensions: accepted,
        overallBand: "developing", needsReview: false, reviewReason: null, whatYouDidWell: [], areasToImprove: [] },
    } });
  });

  if (mode === "leave") {
    const jobs = await due();
    assert.equal(jobs.length, 2);
    await Promise.all(jobs.map(runAssessmentJob));
    assert.fail("Abandoned provider responses unexpectedly settled");
  }

  mock.timers.enable({ apis: ["Date"], now: Number(before) });
  assert.deepEqual(await due(), []);
  assert.equal(calls.size, 0);
  console.log("successor found neither job before lease expiry");
  mock.timers.setTime(Number(takeover));
  try {
    const jobs = await due();
    assert.equal(jobs.length, 2);
    await runAssessmentJob(jobs.find(job => job.evaluation!.id === completeId)!);
    await assert.rejects(runAssessmentJob(jobs.find(job => job.evaluation!.id === draftId)!), { code: "ASSESSMENT_CONFLICT" });
    assert.deepEqual([...calls.values()], [1, 1]);
    console.log("successor committed once and rejected the late result");
  } finally {
    mock.timers.reset();
    await getPool().end();
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
  void getPool().end();
});
