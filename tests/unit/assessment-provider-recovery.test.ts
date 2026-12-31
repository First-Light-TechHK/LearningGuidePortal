import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isolate } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";

const scope = "c".repeat(64);
const outage = { errors: ["provider_403"], stop: true, failureCategory: "provider_region_unavailable",
  recoveryPolicy: "after_service_recovery", providerScope: scope };
const blocked = { ...outage, failureCategory: "provider_policy", recoveryPolicy: "never" };

for (const count of [0, 2, 3, 4]) test(`provider 403 after ${count} rows waits for newer matching service success, then resumes once (lesson ${count===2?2:1})`, async t => {
  const { restore } = await isolate("lg-provider-resume-");
  try {
    process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
    process.env.KS_TUTOR_API_KEY = "test-key";
    const store = await import("../../services/productStore");
    const { submitApplicationAssessment } = await import("../../services/applicationAssessmentService");
    const { runAssessmentJob } = await import("../../services/applicationAssessmentWorker");
    const { assessmentRecovery } = await import("../../services/assessmentRecovery");
    const { observeProvider } = await import("../../repositories/assessmentAvailability");
    const { dueAssessments, readTutorSession } = await import("../../repositories/lessonAssessmentRepository");
    const { readAssessment } = await import("../../services/lessonAssessmentService");
    const course = "modeling-life", lesson = count === 2 ? "modeling-life-lesson-2" : "modeling-life-lesson-1";
    const user = await verifiedUser(store, "resume@example.test");
    const witness = await verifiedUser(store, "other@example.test");
    for (const student of [user,witness]) {
      const { quote } = await store.createQuote(student.id, "science-pc-6");
      await store.completeDemoCheckout(student.id, quote.id);
    }
    const submit = (body: unknown) => submitApplicationAssessment(user.id, course, lesson, body);
    const read = () => readAssessment(user.id, course, lesson, "application", "en-GB");
    const raw = () => readTutorSession(user.id, course, lesson);
    const newAnswer = (version = 0) => ({ background: true, clientEventId: randomUUID(), expectedVersion: version,
      locale: "en-GB", attempt: {kind: "application", phase: "answer", answer: "50%"} });
    const dimensions = [1,2,3,4].map(i => ({key:"d"+i, name:"Criterion "+i}));
    const accepted = dimensions.map(d => ({...d, result:"correct", process:"unknown", reason:"No steps", evidence:"50%",
      proof:{scope:"a".repeat(64), result:["S1@0+3"], process:[]}}));
    const calls: {attempt:number; accepted:unknown[]; issues:string[]}[] = [];
    let mode: "outage"|"policy"|"success"|"disconnect"|"timeout"|"protocol" = "outage";
    let fault: Record<string,unknown> = {};
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const aborts = new WeakMap<AbortSignal,AbortController>();
    t.mock.method(AbortSignal, "timeout", (ms:number) => {
      if (mode !== "timeout") return timeout(ms);
      const controller = new AbortController();
      aborts.set(controller.signal,controller);
      return controller.signal;
    });
    let activeScope = scope;
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      if (init.method === "GET") return Response.json({data:{releaseId:"pinned"}});
      const input = JSON.parse(String(init.body));
      const ids = {evaluationId:input.evaluationId, attemptId:input.attemptId, releaseId:"pinned"};
      const meta = {...ids, bindingId:"b".repeat(64), dimensions,
        referenceAnswer:{status:"available",contentMarkdown:"Published",sourceTitle:"Core"}};
      if (!input.attempt) return Response.json({data:{...meta, errors:[], accepted:[]}});
      calls.push(input);
      if (mode === "protocol") return Response.json({data:{...ids,...fault}});
      if (mode === "policy") return Response.json({data:{...ids,...blocked}});
      if (mode !== "success") {
        if (count && input.attempt === 1) return Response.json({data:{...meta, accepted:accepted.slice(0,count),
          errors:[count===4?"teaching_incomplete":"d4.missing"],providerScope:scope,providerSucceeded:true}});
        if (mode === "timeout") aborts.get(init.signal!)!.abort();
        if (mode !== "outage") throw new TypeError("Connection closed");
        return Response.json({data:{...ids,...outage}});
      }
      return Response.json({data:{...meta,accepted,errors:[],providerScope:activeScope,providerSucceeded:true,
        teaching:{version:"teaching.v1",scope:"private-scope"},
        feedback:{schemaVersion:"application_feedback.v4",diagnosis:"Show your steps.",dimensions:accepted.map(({proof:_proof,...row})=>row),
          overallBand:"developing",needsReview:false,reviewReason:null,whatYouDidWell:[],areasToImprove:[]}}});
    });
    t.mock.timers.enable({apis:["Date"], now:Date.now()});
    const run = async () => {
      const [job] = await dueAssessments("9999-01-01T00:00:00.000Z");
      t.mock.timers.tick(Math.max(1,Date.parse(job.assessmentJob.dueAt)-Date.now()));
      await runAssessmentJob(job);
    };
    const initial = await submit(newAnswer());
    await run(); await run(); if (count) await run();
    const failed = (await read())!;
    assert.equal(failed.evaluation?.status,"failed");
    assert.equal(failed.evaluation?.progress?.rows.length,count);
    assert.equal(failed.evaluation?.recovery?.waitingForService,true);
    const checkpoint = (await raw())!;
    assert.equal(checkpoint.assessmentJob?.recovery,undefined,"a rolled-back worker cannot bypass the readiness check");
    const original = checkpoint.assessmentJob!;
    if (count === 0) {
      const budget = structuredClone(checkpoint);
      const failure = budget.assessmentJob!.providerFailure!;
      failure.category = "provider_budget";
      assert.equal((await assessmentRecovery(budget))?.waitingForService,true);
      failure.resetAt = Date.now() + 10000;
      assert.equal((await assessmentRecovery(budget))?.waitingForService,true);
      t.mock.timers.tick(10001);
      assert.equal((await assessmentRecovery(budget))?.waitingForService,undefined);
      assert.equal((await assessmentRecovery(checkpoint))?.waitingForService,true);
    }
    const legacy = { ...checkpoint, assessmentJob: {...original, providerFailure:undefined} };
    assert.equal((await assessmentRecovery(legacy))?.waitingForService,true);
    for (const issues of [["http_403"],["provider_403","provider_policy"],["PLAN_CHANGED"],[]]) {
      assert.equal(await assessmentRecovery({...legacy,assessmentJob:{...legacy.assessmentJob,issues}}),undefined);
    }
    assert.equal(await assessmentRecovery({...legacy,submissions:[]}),undefined);
    assert.equal(await assessmentRecovery({...legacy,assessmentJob:{...legacy.assessmentJob,leaseId:"held"}}),undefined);
    assert.equal(await assessmentRecovery({...legacy,attempt:{kind:"application",phase:"answer",answer:"different"}}),undefined);
    if (count) {
      const bad = structuredClone(legacy);
      bad.assessmentJob.accepted[0].evidence = "";
      assert.equal(await assessmentRecovery(bad),undefined);
    }
    assert.doesNotMatch(JSON.stringify(failed),/provider_|providerScope|assessmentJob|private-scope/);
    const action = {action:"resume",evaluationId:initial.evaluation!.id,clientEventId:randomUUID(),locale:"en-GB",expectedVersion:failed.version};
    t.mock.timers.tick(120000);
    await assert.rejects(submit(action),{status:409});
    assert.equal((await raw())?.assessmentJob?.resume,undefined);
    assert.equal(calls.length,count?2:1);
    mode = "success";
    const signal = async () => {
      const version = (await readAssessment(witness.id,course,lesson,"application","en-GB"))?.version;
      await submitApplicationAssessment(witness.id,course,lesson,newAnswer(version));
      await run(); await run();
    };
    activeScope = "d".repeat(64);
    await signal();
    assert.equal((await read())!.evaluation?.recovery?.waitingForService,true);
    activeScope = scope;
    await signal();
    assert.ok((await read())!.evaluation?.recovery);
    assert.equal((await read())!.evaluation?.recovery?.waitingForService,undefined);
    if (count === 4) {
      const before = calls.length;
      const grants = new Map<string,string>();
      await store.editProductData(data => {
        for (const grant of data.entitlements.filter(g=>g.userId===user.id)) {
          grants.set(grant.id,grant.validTo);
          grant.validTo = new Date(Date.now()-1).toISOString();
        }
      });
      assert.ok(grants.size);
      await assert.rejects(submit(action), (err: {status?:number}) => err.status===403 || err.status===404);
      assert.equal(calls.length,before);
      assert.equal((await raw())?.assessmentJob?.resume,undefined);
      await store.editProductData(data => {
        for (const grant of data.entitlements) if (grants.has(grant.id)) grant.validTo=grants.get(grant.id)!;
      });
    }
    const [queued,replay] = await Promise.all([submit(action),submit(action)]);
    assert.equal(queued.version,replay.version);
    if (count !== 4) {
      const before = calls.length;
      if (!count) {
        t.mock.timers.tick(360001);
      } else {
        t.mock.timers.tick(10);
        await observeProvider(checkpoint,{at:Date.now(),scope,available:false});
        await observeProvider(checkpoint,{at:Date.now()-1,scope,available:true});
      }
      await run();
      const deferred = (await read())!;
      assert.equal(deferred.evaluation?.status,"failed");
      assert.equal((await raw())?.assessmentJob?.resume,undefined);
      assert.equal((await raw())?.assessmentJob?.attempts,original.attempts);
      assert.equal(calls.length,before);
      if (count) {
        assert.equal(deferred.evaluation?.recovery?.waitingForService,true);
        await signal();
      }
      action.expectedVersion=deferred.version;
      action.clientEventId=randomUUID();
      await submit(action);
    }
    await run();
    const done = (await read())!;
    assert.equal(done.evaluation?.id,initial.evaluation?.id);
    assert.equal(done.evaluation?.status,"done");
    assert.equal(done.submissions?.length,1);
    assert.equal(done.submissions?.[0].submittedAt,failed.submissions?.[0].submittedAt);
    assert.equal(calls.at(-1)?.attempt,4);
    assert.deepEqual(calls.at(-1)?.accepted,accepted.slice(0,count));
    assert.equal(calls.at(-1)?.issues.includes("teaching_incomplete"),count===4);
    assert.equal((await submit(action)).version,done.version);
    mode = "policy";
    const revision = newAnswer(done.version);
    revision.attempt.answer = "I revised my answer to 60%.";
    const replacement = await submit(revision);
    assert.notEqual(replacement.evaluation?.id,done.evaluation?.id);
    assert.equal(replacement.submissions?.length,2);
    assert.deepEqual(replacement.submissions?.[0],done.submissions?.[0]);
    assert.equal(replacement.submissions?.[1].answer,revision.attempt.answer);
    await run();await run();
    const refused = (await read())!;
    assert.equal(refused.evaluation?.recovery,undefined);
    assert.equal((await raw())?.assessmentJob?.providerFailure?.policy,"never");
    await assert.rejects(submit({...action,clientEventId:randomUUID(),evaluationId:refused.evaluation!.id,expectedVersion:refused.version}),{status:409});
    if (count === 3) for (const kind of ["disconnect","timeout"] as const) {
      mode = kind;
      t.mock.timers.tick(60001);
      const start: number = calls.length;
      await submit(newAnswer((await read())!.version));
      for (let i=0; i<5; i++) await run();
      const saved = (await read())!;
      assert.equal(saved.evaluation?.status,"failed");
      assert.equal(saved.evaluation?.failureReason,kind==="timeout"?"timedOut":"serviceUnavailable");
      assert.ok(saved.evaluation?.recovery?.retryAt);
      assert.equal(saved.evaluation?.progress?.rows.length,3);
      assert.equal((await raw())?.assessmentJob?.dueAt,undefined);
      assert.deepEqual(calls.slice(start).map(c=>c.attempt),[1,2,3,4]);
      t.mock.timers.tick(15000);
      await submit({...action,clientEventId:randomUUID(),evaluationId:saved.evaluation!.id,expectedVersion:saved.version});
      await run();
      const exhausted = (await read())!;
      assert.equal(exhausted.evaluation?.recovery,undefined);
      assert.deepEqual(exhausted.evaluation?.progress?.rows,saved.evaluation?.progress?.rows);
      assert.equal(calls.length,start+5);
    }
    if (!count) for (fault of [
      {...blocked,recoveryPolicy:"transient"},
      {...outage,stop:false},
      {...outage,providerSucceeded:true},
      {...outage,providerScope:"invalid"},
      {...outage,failureCategory:"unrecognised"},
      {errors:["provider_403","provider_policy"],stop:true},
    ]) {
      mode="protocol";
      // These are independent new submissions. Respect the normal rate limit.
      t.mock.timers.tick(60001);
      await submit(newAnswer((await read())!.version));
      await run(); await run();
      assert.equal((await read())!.evaluation?.status,"failed");
      assert.equal((await read())!.evaluation?.recovery,undefined);
    }
  } finally {await restore();}
});
