import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate } from "../io/harness";
import { submissionTracker } from "../../lib/assessmentSubmission";
import { assessmentDelay, mergeProgress, pollAssessment } from "../../lib/assessmentPolling";
import { tutorErrorMessage } from "../../components/portal/tutorChatError";
import type { SavedAssessment } from "../../contracts/lesson-assessment";

const row = { key: "one", name: "one", result: "unknown", process: "unknown", evidence: "none", reason: "inspect" };
function pending(id = "e"): SavedAssessment {
  const at = new Date().toISOString();
  return {
    lessonId: id, kind: "application", version: 1, updatedAt: at, completedAt: null,
    attempt: { kind: "application", phase: "evaluating", answer: "x" },
    submissions: [{ id, answer: "x", submittedAt: at }],
    evaluation: { id, eventId: id, requestHash: id, status: "pending", startedAt: at,
      progress: { stage: "evaluating", dimensions: [row], rows: [row] } },
  };
}

test("submission quota counts only new claims per learner and course, expires exactly", async () => {
  const { restore } = await isolate("lg-assessment-window-");
  try {
    const { checkSubmissionWindow, saveLessonAssessment } = await import("../../repositories/lessonAssessmentRepository");
    assert.throws(() => checkSubmissionWindow([0, 1, 2, 3, 4], 58_123), { status: 429, retryAfterMs: 1877 });
    checkSubmissionWindow([0, 1, 2, 3, 4], 60_000);
    const submit = (id: string, user = "u", course = "a", version = 0) =>
      saveLessonAssessment(user, course, id, "application", version, id + version, id, { ...pending(id), version: version + 1 });
    for (let i = 0; i < 5; i++) await submit(String(i));
    await submit("4");
    await submit("4", "u", "a", 1);
    await assert.rejects(submit("5"), { status: 429, code: "ASSESSMENT_RATE_LIMITED" });
    await submit("5", "other");
    await submit("5", "u", "b");
  } finally { await restore(); }
});

test("auth errors end a polling instance; a new instance can read the same assessment", async t => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis,"document",{configurable:true,value:Object.assign(new EventTarget(),{hidden:false})});
  t.after(() => { if (previous) Object.defineProperty(globalThis,"document",previous); else Reflect.deleteProperty(globalThis,"document"); });
  for (const status of [401,403,404]) {
    let reads=0;
    const errors: number[]=[];
    const current=pending();
    const options={
      current:()=>current, accept:()=>true, failed:(code?:number)=>errors.push(code??0),
      async read() { reads++; return new Response("error",{status}); },
    };
    const original=pollAssessment(options);
    try { await original.check();await original.check();assert.equal(reads,1);assert.deepEqual(errors,[status]); }
    finally { original.stop(); }
    const fresh=pollAssessment({...options,async read(){reads++;return Response.json({ok:true,data:current});}});
    try { await fresh.check();assert.equal(reads,2);assert.deepEqual(errors,[status]); }
    finally { fresh.stop(); }
  }
});

test("a hanging status read is cancelled and releases the foreground poll",async t=>{
  const previous=Object.getOwnPropertyDescriptor(globalThis,"document");
  Object.defineProperty(globalThis,"document",{configurable:true,value:Object.assign(new EventTarget(),{hidden:false})});
  t.mock.timers.enable({apis:["Date","setTimeout"],now:0});
  const current=pending();
  let reads=0, failures=0;
  const poll=pollAssessment({current:()=>current,accept:()=>true,failed:()=>{failures++;},
    async read(_params,signal) {
      if (++reads>1) return Response.json({ok:true,data:current});
      return new Promise<Response>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
    },
  });
  try {
    void poll.check();
    t.mock.timers.tick(12000);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(failures,1);
    t.mock.timers.tick(5000);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,2);
  } finally {
    poll.stop();
    if(previous)Object.defineProperty(globalThis,"document",previous);else Reflect.deleteProperty(globalThis,"document");
  }
});

test("pending submission hints expire, isolate accounts and never clear a newer event", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const first = submissionTracker("/test", "one", "en-GB", "q");
  first.remember("a", 2);
  assert.equal(first.current()?.event, "a");
  assert.equal(submissionTracker("/test", "two", "en-GB", "q").current(), undefined);
  assert.equal(submissionTracker("/test", "one", "zh-CN", "q").current(), undefined);
  assert.equal(submissionTracker("/test", "one", "en-GB", "alt").current(), undefined);
  first.remember("b", 3, "evaluation");
  first.clear("a");
  assert.equal(first.current()?.resume, "evaluation");
  t.mock.timers.tick(30000);
  assert.equal(first.current(), undefined);
});

test("a terminal snapshot cannot roll back the record or mask a newer resume", async t => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  let record = pending(), failures = 0;
  const calls: string[] = [];
  const poll = pollAssessment({
    current: () => record,
    accept(data) { record = data!; return true; },
    failed() { failures++; },
    async read(params) {
      calls.push(params ? "status" : "full");
      if (params) return Response.json({ ok: true, status: { evaluationId: "e", status: calls.length === 1 ? "failed" : "pending", version: calls.length === 1 ? 5 : 7 } });
      if (calls.length === 2) return Response.json({ ok: true, data: { ...record, version: 4,
        evaluation: { ...record.evaluation, status: "failed" } } });
      return Response.json({ ok: true, data: { ...record, version: 6 } });
    }
  });
  t.after(() => {
    poll.stop();
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  await poll.check();
  assert.equal(record.version, 1);
  assert.equal(failures, 1);
  t.mock.timers.tick(5000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(record.version, 6);
  await poll.check();
  assert.equal(record.version, 7);
  assert.deepEqual(calls, ["status", "full", "full", "status"]);
});

test("poll delays and actual wait messages", () => {
  assert.equal(assessmentDelay(0), 2000);
  assert.equal(assessmentDelay(9999), 2000);
  assert.equal(assessmentDelay(10000, 0.5), 3000);
  assert.equal(assessmentDelay(29999, 0), 2700);
  assert.equal(assessmentDelay(30000, 1), 5000);
  assert.match(tutorErrorMessage("zh-CN", 429, '{"retryAfterMs":1201}'), /2 秒/);
  assert.match(tutorErrorMessage("en-GB", 429, '{"retryAfterMs":999}'), /1 second\./);
});

test("merging partial scores rejects stale, foreign and incomplete snapshots but accepts corrections", () => {
  const record = pending();
  const status = { evaluationId: "e", status: "pending" as const, version: 2 };
  const progress = record.evaluation!.progress!;
  assert.equal(mergeProgress(record, { ...status, version: 0 }), undefined);
  assert.equal(mergeProgress(record, { ...status, evaluationId: "other" }), undefined);
  assert.equal(mergeProgress(record, { ...status, progress: { ...progress, rows: [] } }), undefined);
  assert.equal(mergeProgress(record, { ...status, stage: "repairing" })?.changed, false);
  const update = mergeProgress(record, { ...status, progress: { ...progress, rows: [{ ...row, reason: "corrected" }] } });
  assert.equal(update?.changed, true);
  assert.equal(update?.record.evaluation?.progress?.rows[0].reason, "corrected");
});

test("one foreground poll at a time, reset only on progress, honour backoff, reconcile final GET without regrading", async (t) => {
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  t.after(() => {
    poll.stop();
    if (previous) Object.defineProperty(globalThis, "document", previous);
    else Reflect.deleteProperty(globalThis, "document");
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  t.mock.method(Math, "random", () => 0.5);
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  let record = pending(), failures = 0;
  const calls: string[] = [];
  const status = { evaluationId: "e", version: 2, status: "pending", progressToken: "one" };
  const poll = pollAssessment({
    current: () => record,
    accept(data) { record = data!; return true; },
    failed() { failures++; },
    async read(params) {
      calls.push(params?.get("progressToken") ?? (params ? "status" : "full"));
      if (calls.length === 3) return Response.json({ ok: true, status: { ...status, version: 3, progressToken: "two",
        progress: { ...record.evaluation!.progress, rows: [row, { ...row, key: "two" }] } } });
      if (calls.length === 4) return new Response("slow down", { status: 429, headers: { "Retry-After": "8" } });
      if (calls.length === 5) return Response.json({ ok: true, status: { ...status, version: 4, status: "failed" } });
      if (calls.length === 6) throw new Error("offline");
      if (calls.length === 7) return Response.json({ ok: true, data: { ...record, version: 4,
        evaluation: { ...record.evaluation, status: "failed", failureReason: "timedOut" } } });
      return Response.json({ ok: true, status });
    },
  });
  await tick(1999);
  assert.equal(calls.length, 0);
  await tick(1);
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  await tick(31000);
  assert.equal(calls.length, 1);
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  await poll.check();
  await tick(0);
  assert.deepEqual(calls, ["status", "one"]);
  await tick(4999);
  assert.equal(calls.length, 2);
  await tick(1);
  assert.equal(record.evaluation?.progress?.rows.length, 2);
  await tick(2000);
  assert.equal(failures, 1);
  await tick(7999);
  assert.equal(calls.length, 4);
  await tick(1);
  assert.equal(failures, 2);
  assert.equal(record.evaluation?.progress?.rows.length, 2);
  await tick(5000);
  await tick(60000);
  assert.deepEqual(calls.slice(2), ["one", "two", "two", "full", "full"]);
  assert.equal(record.evaluation?.status, "failed");
  assert.equal(record.evaluation?.failureReason, "timedOut");
});
