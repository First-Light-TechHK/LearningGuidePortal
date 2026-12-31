import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import type { JobRecord } from "../../repositories/lessonAssessmentRepository";
import { isolate, jsonRequest, setCookie, SESSION_COOKIE } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";

test("step contract rejects malformed and replaced private proof, preserving legacy rows", async (t) => {
  const { restore } = await isolate("lg-proof-");
  try {
    process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
    process.env.KS_TUTOR_API_KEY = "test-key";
    const { evaluateStep } = await import("../../services/ksTutorClient");
    const dims = [{ key: "c1", name: "Claim" }, { key: "c2", name: "Reason" }];
    const row = { ...dims[0], result: "correct" as const, process: "unknown" as const, reason: "Supported", evidence: "A" };
    const proof = { scope: "a".repeat(64), result: ["S1@0+1"], process: [] };
    const prior = { ...row, proof };
    const input = { evaluationId: "case", attempt: 2, attemptId: "two", externalCourseId: "course",
      userId: "test", answer: "A", question: "Explain", locale: "en-GB" as const, releaseId: "pin",
      issues: ["c2.missing"], accepted: [prior] };
    const data = { evaluationId: "case", releaseId: "pin", attemptId: "two", dimensions: dims,
      errors: ["c2.missing"], referenceAnswer: { status: "available", contentMarkdown: "Published" } };
    let returned: unknown = row;
    t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json({ data: { ...data, accepted: [returned] } })));
    const run = (legacy = false) => evaluateStep({ ...input, accepted: legacy ? [row] : [prior] }, "test",
      new AbortController().signal, { source: "legacy", key: "course" });
    assert.deepEqual((await run(true)).accepted, [row]);
    await assert.rejects(run(), /INVALID_STEP_HISTORY/);
    returned = { ...prior, proof: { ...proof, scope: "b".repeat(64) } };
    await assert.rejects(run(), /INVALID_STEP_HISTORY/);
    for (const result of [[], ["S1@0+401"], ["S1@0+1", "S1@0+1"], ["S0"]]) {
      returned = { ...prior, proof: { ...proof, result } };
      await assert.rejects(run(), /INVALID_STEP/);
    }
    returned = prior;
    data.releaseId = "changed";
    await assert.rejects(run(), /PLAN_CHANGED/);
    data.releaseId = "pin";
    const bindingId = "b".repeat(64);
    Object.assign(data, { dimensions: [dims[0]], errors: [], bindingId,
      feedback: { schemaVersion: "application_feedback.v4", dimensions: [row], diagnosis: "Please explain.",
        overallBand: "developing", needsReview: false, reviewReason: null, whatYouDidWell: [], areasToImprove: [] } });
    await assert.rejects(evaluateStep({ ...input, teachingVersion: "teaching.v1", issues: ["teaching_incomplete"] },
      "test", new AbortController().signal, { source: "legacy", key: "course" }), /INVALID_FINAL_STEP/);
  } finally {
    await restore();
  }
});

test("assessment retries respect longer upstream waits without losing millisecond precision", async (t) => {
  const { restore } = await isolate("lg-assessment-retry-after-");
  try {
    process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
    process.env.KS_TUTOR_API_KEY = "test-key";
    const { resolveApplicationRelease } = await import("../../services/ksTutorClient");
    const now = Date.UTC(2026, 5, 4);
    t.mock.timers.enable({ apis: ["Date"], now });
    let reply: Response;
    t.mock.method(globalThis, "fetch", async () => reply);
    for (const [status, header, ms, expected] of [
      [429, "4", 3456, 3456],
      [429, "5", 3456, 5000],
      [503, "2", 3456, 3456],
      [503, new Date(now + 8000).toUTCString(), 3456, 8000],
      [429, "8", 0, 8000],
    ] as const) {
      reply = Response.json({ error: { details: { retryAfterMs: ms } } }, { status, headers: { "Retry-After": header } });
      await assert.rejects(resolveApplicationRelease("course", "test", new AbortController().signal),
        { status, retryAfterMs: expected });
    }
    reply = Response.json({ retryAfterMs: 3456 }, { status: 503, headers: { "Retry-After": "4" } });
    await assert.rejects(resolveApplicationRelease("course", "test", new AbortController().signal),
      { status: 503, retryAfterMs: 3456 });
  } finally {
    t.mock.restoreAll();
    await restore();
  }
});

test("submission survives disconnects, competing workers, a deferred tutor and selective repair", async (t) => {
  const { restore } = await isolate("lg-assessment-worker-");
  try {
    process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
    process.env.KS_TUTOR_API_KEY = "test-key";
    const store = await import("../../services/productStore");
    const route =
      await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
    const { readAssessment, writeAssessment } = await import("../../services/lessonAssessmentService");
    const { applicationTutor } = await import("../../services/applicationTutorService");
    const { runAssessmentJob } = await import("../../services/applicationAssessmentWorker");
    const { dueAssessments, saveLessonAssessment } = await import("../../repositories/lessonAssessmentRepository");
    const user = await verifiedUser(store, "worker@example.test");
    const courseId = "modeling-life",
      lessonId = "modeling-life-lesson-1";
    const context = { params: Promise.resolve({ courseId, lessonId }) };
    setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
    const { quote } = await store.createQuote(user.id, "science-pc-6");
    await store.completeDemoCheckout(user.id, quote.id);
    const submission = {
      background: true,
      clientEventId: randomUUID(),
      expectedVersion: 0,
      attempt: { kind: "application", phase: "answer", answer: "50%" },
      locale: "zh-CN",
    };
    const post = (body = submission) => route.POST(jsonRequest("POST", "http://localhost/api/evaluate", body), context);
    const read = () => readAssessment(user.id, courseId, lessonId, "application", "zh-CN");
    const due = async () => (await dueAssessments("9999-01-01T00:00:00.000Z"))[0];
    const calls: number[] = [];
    const referenceAnswer = {
      status: "available",
      contentMarkdown: "Published reference",
      sourceTitle: "Application Assessment",
    };
    const dimensions = [
      { key: "d1", name: "Payoff" },
      { key: "d2", name: "Equilibrium" },
    ];
    const proof = { scope: "a".repeat(64), result: ["S1@0+3"], process: [] };
    const accepted = dimensions.map((d) => ({
      ...d,
      result: d.key === "d1" ? "partial" : "unknown",
      process: "unknown",
      reason: "No steps",
      evidence: d.key === "d1" ? "50%" : "Not shown",
      ...(d.key === "d1" && { proof }),
    }));
    let limited = false;
    let fail = false,
      releaseReads = 0;
    let suspend = false;
    let resumeFirst!: () => void, signalClaim!: () => void;
    const firstHeld = new Promise<void>((resolve) => { resumeFirst = resolve; });
    const claimed = new Promise<void>((resolve) => { signalClaim = resolve; });
    t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
      if (init.method === "GET") {
        releaseReads++;
        return Response.json({ data: { releaseId: "pinned" } });
      }
      const input = JSON.parse(String(init.body));
      assert.equal(input.teachingVersion, "teaching.v1");
      assert.equal(input.locale, "en-GB", "evaluation and tutor feedback follow the lesson's effective language");
      if (String(url).includes("/tutor?")) {
        assert.equal(input.uiLocale, "zh-CN", "tutor interface copy remains the site language");
        if (limited) return Response.json({ error: { code: "AI_USER_RATE_LIMITED", details: { retryAfterMs: 3456 } } }, { status: 429 });
        assert.equal(input.teaching.scope, "private-scope");
        assert.equal(input.assessment.dimensions.length, 2);
        return Response.json({
          data: {
            status: "active",
            text: "Why this ratio?",
            state: { question: "Why this ratio?", key: "basis", prompted: false, completed: [], returns: [] },
          },
        });
      }
      calls.push(input.attempt);
      assert.equal(input.discipline, "Science");
      assert.ok(input.contentLanguage);
      const meta = {
        evaluationId: input.evaluationId,
        releaseId: input.releaseId,
        attemptId: input.attemptId,
        referenceAnswer,
        dimensions,
      };
      if (!input.attempt) return Response.json({ data: { ...meta, accepted: [], errors: [] } });
      if (fail) return Response.json({ error: { code: "TEMPORARY" } }, { status: 503 });
      if (input.attempt === 1) {
        if (suspend) {
          signalClaim();
          await firstHeld;
        }
        return Response.json({ data: { ...meta, accepted: accepted.slice(0, 1), errors: ["d2.missing"] } });
      }
      assert.equal(input.accepted.length, suspend ? 0 : 1);
      if (!suspend) assert.deepEqual(input.accepted[0].proof, proof);
      assert.equal(input.issues[0], suspend ? undefined : "d2.missing");
      return Response.json({
        data: {
          ...meta,
          accepted,
          errors: [],
          teaching: { version: "teaching.v1", scope: "private-scope" },
          feedback: {
            schemaVersion: "application_feedback.v4",
            diagnosis: "Please show steps.",
            dimensions: accepted.map(({ key, name, result, process, reason, evidence }) => ({ key, name, result, process, reason, evidence })),
            overallBand: "needs_review",
            needsReview: false,
            reviewReason: null,
            whatYouDidWell: [],
            areasToImprove: [],
          },
        },
      });
    });
    const response = await post();
    assert.equal(response.status, 202);
    const saved = await response.json();
    const id = saved.data.evaluation.id;
    assert.ok(!JSON.stringify(saved).includes("assessmentJob"));
    assert.equal((await (await post()).json()).data.evaluation.id, id);
    assert.equal(calls.length, 0);
    const initial = await due();
    const race = await Promise.allSettled([runAssessmentJob(initial), runAssessmentJob(initial)]);
    assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
    assert.deepEqual(calls, [0]);
    const chat = () =>
      applicationTutor(
        user.id,
        courseId,
        lessonId,
        { evaluationId: id, locale: "zh-CN", action: "start", message: "", eventId: randomUUID(), version: 0 },
        randomUUID()
      );
    await assert.rejects(chat(), { code: "ASSESSMENT_CONFLICT" });
    await runAssessmentJob(await due());
    const partial = await read();
    assert.equal(partial?.evaluation?.progress?.rows.length, 1);
    assert.ok(!partial?.latestResult && !partial?.evaluation?.result);
    const statusRoute = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
    const status = (query = "", evaluation = id) => statusRoute.GET(
      jsonRequest("GET", "http://localhost/api/application?view=status&evaluationId=" + evaluation + query, undefined,
        { "x-learning-content-language": "zh-CN" }),
      { params: Promise.resolve({ courseId, lessonId, kind: "application" }) });
    const snapshot = await (await status()).json();
    assert.equal(snapshot.status.progress.rows.length, 1);
    assert.equal(JSON.stringify(snapshot).includes(proof.scope), false);
    assert.equal(/50%|assessmentJob|teaching|diagnosis|submissions|definition/.test(JSON.stringify(snapshot)), false);
    assert.equal((await (await status("&knownVersion=" + partial!.version)).json()).status.progress, undefined);
    assert.equal((await (await status("&progressToken=" + snapshot.status.progressToken)).json()).status.progress, undefined);
    assert.equal((await status("", randomUUID())).status, 409);
    await assert.rejects(chat(), { code: "ASSESSMENT_CONFLICT" });
    const resume = async () => {
      const task = await due();
      task.assessmentJob.dueAt = new Date(0).toISOString();
      await runAssessmentJob(task);
    };
    await resume();
    const done = await read();
    assert.equal(done?.evaluation?.status, "done");
    assert.deepEqual(calls, [0, 1, 2]);
    assert.equal(done?.evaluation?.id, id);
    assert.equal(done?.submissions?.length, 1);
    assert.equal(await due(), undefined);
    assert.equal(JSON.stringify(done).includes("private-scope"), false);
    assert.equal(JSON.stringify(await (await post()).json()).includes("private-scope"), false);
    const terminal = (await (await status()).json()).status;
    assert.equal(terminal.status, "done");
    assert.equal(terminal.progress, undefined);
    const tutor = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/tutor/route");
    limited = true;
    const rejection = await tutor.POST(jsonRequest("POST", "http://localhost/api/tutor", {
      evaluationId: id, locale: "zh-CN", action: "start", message: "", eventId: randomUUID(), version: 0,
    }), context);
    assert.equal(rejection.status, 429);
    assert.equal(rejection.headers.get("Retry-After"), "4");
    assert.equal((await rejection.json()).retryAfterMs, 3456);
    limited = false;
    const first = await chat();
    assert.equal(first.status, "active");
    assert.deepEqual(await chat(), first);
    assert.equal((await post()).status, 200);
    fail = true;
    const retryBody = { ...submission, clientEventId: randomUUID(), expectedVersion: done!.version };
    assert.equal((await post(retryBody)).status, 202);
    for (let i = 0; i < 5; i++) await resume();
    const stopped = await read();
    assert.equal(stopped?.evaluation?.progress?.stage, "unavailable");
    assert.equal(stopped?.evaluation?.result, undefined);
    assert.deepEqual(calls.slice(3), [0, 1, 2, 3, 4]);
    assert.equal(await due(), undefined);
    assert.equal((await post(retryBody)).status, 200);
    assert.equal(await due(), undefined);
    const legacy = {
      ...stopped!,
      version: stopped!.version + 1,
      evaluation: { ...stopped!.evaluation!, progress: undefined, failureReason: "invalidFeedback" as const },
    };
    await saveLessonAssessment(
      user.id,
      courseId,
      lessonId,
      "application",
      stopped!.version,
      randomUUID(),
      "legacy",
      legacy
    );
    const recovery = { ...retryBody, expectedVersion: legacy.version };
    fail = false;
    const before = releaseReads;
    assert.equal((await post(recovery)).status, 202);
    assert.equal((await post(recovery)).status, 202);
    await resume();
    await resume();
    await resume();
    const restored = await read();
    assert.equal(restored!.evaluation!.id, legacy.evaluation.id);
    assert.equal(restored!.evaluation!.status, "done");
    assert.equal(restored!.submissions!.length, legacy.submissions!.length);
    assert.equal(releaseReads, before);
    const newTask = { ...submission, clientEventId: randomUUID(), expectedVersion: restored!.version };
    await post(newTask);
    await resume();
    suspend = true;
    const late = resume();
    await claimed;
    try {
      assert.equal((await dueAssessments(new Date().toISOString())).length, 0);
      assert.equal((await due()).assessmentJob.attempts, 1);
      // Simulate another instance taking over after the old lease expires.
      await resume();
    } finally {
      resumeFirst();
    }
    await assert.rejects(late, { status: 409 });
    const afterTakeover = await read();
    assert.equal(afterTakeover!.evaluation!.status, "done");
    assert.equal(afterTakeover!.submissions!.filter(s => s.id === afterTakeover!.evaluation!.id).length, 1);
    await post({ ...submission, clientEventId: randomUUID(), expectedVersion: afterTakeover!.version });
    const stale = await due();
    await writeAssessment(
      user.id,
      courseId,
      lessonId,
      "application",
      {
        ...newTask,
        replacing: stale.evaluation!.id,
        clientEventId: randomUUID(),
        expectedVersion: stale.version,
        attempt: { ...newTask.attempt, answer: "new draft" },
      },
      "zh-CN"
    );
    await assert.rejects(runAssessmentJob(stale), { status: 409 });
    assert.equal(await due(), undefined);
  } finally {
    t.mock.restoreAll();
    await restore();
  }
});

test("published course pins source across publication, basic mode, replay and tutor", async (t) => {
  const {restore} = await isolate("lg-course-application-");
  const { resetAdminCatalogueForTests } = await import("../../services/adminCatalogue");
  const { resetAdminCourseMirrorForTests } = await import("../../services/adminCourseMirror");
  try {
    Object.assign(process.env, {
      PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://mirror.invalid",
      ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
      KS_TUTOR_BASE_URL: "https://ks.example.test", KS_TUTOR_API_KEY: "test-key",
    });
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    const store = await import("../../services/productStore");
    const { readAssessmentBundle } = await import("../../services/lessonAssessmentService");
    const { submitApplicationAssessment } = await import("../../services/applicationAssessmentService");
    const { applicationTutor } = await import("../../services/applicationTutorService");
    const { runAssessmentJob } = await import("../../services/applicationAssessmentWorker");
    const { dueAssessments } = await import("../../repositories/lessonAssessmentRepository");
    const user = await verifiedUser(store, "course-assessment@example.test");
    const id = randomUUID(), lessonId = randomUUID();
    let version = "v1";
    let mismatchedBinding = false;
    const calls: unknown[][] = [];
    t.mock.method(globalThis,"fetch",(raw: unknown, init: RequestInit) => {
      const url = new URL(String(raw));
      if (url.hostname === "mirror.invalid") {
        const summary = {id,slug:"modeling-life",title:"Modeling Life",category:"Science",publishedVersionId:version};
        const application = { id:"L001", paragraphs:["Question"], reference:["Answer " + version], revision:"hash-"+version,
          ...(version === "converted" && {questions:[
            {id:"legacy",paragraphs:["Question"],reference:["Updated private answer"]},
            {id:"new",paragraphs:["Question"],reference:["Another answer"]},
          ]}),
          ...(version === "v4" && {questions:[
            {id:"a",paragraphs:["Question"],reference:["First private answer"]},
            {id:"b",paragraphs:["Question"],reference:["Answer v4"]},
          ]}) };
        const data = url.pathname.endsWith("/courses") ? [summary] : {
          ...summary, defaultContentLanguage:version === "v3" ? "zh-CN" : "en-GB", learningLanguages:["en-GB","zh-CN"],
          sections:[{id:"all",title:"Lessons",lessons:[{id:lessonId,title:"First",contents:[],
            mediaByLanguage:{"en-GB":{durationSeconds:60,contents:[{id:"published-video",type:"video",mode:"lecture",url:`/api/portal/v1/media/${id}/assets/published-video`,nodes:[]}]}},
            assessmentByLanguage:{"en-GB":{knowledge:[],application}}}]}]
        };
        return Promise.resolve(Response.json({success:true,data}));
      }
      const body = JSON.parse(String(init.body));
      assert.equal(body.assessmentId, "default");
      if (body.courseVersionId === "v4") assert.equal(body.applicationQuestionId, "b");
      assert.equal(body.bindingId, body.attempt === 0 ? undefined : "b".repeat(64));
      calls.push([url.searchParams.get("source"),url.searchParams.get("courseKey"),body.courseVersionId,
        body.lessonId,body.contentLanguage,body.releaseId,body.attempt ?? "tutor"]);
      if(url.pathname.endsWith("/tutor")) return Promise.resolve(Response.json({data:{
        status:"active",text:"What supports your answer?",
        state:{key:"basis",question:"What supports your answer?",prompted:false,completed:[],returns:[]}
      }}));
      const dimension = { key:"d1",name:body.courseVersionId === "v4" ? "Overall assessment" : "Reasoning" };
      const accepted = [{...dimension, result:"unknown",process:"unknown",reason:"No steps",evidence:"Not shown"}];
      return Promise.resolve(Response.json({data:{
        evaluationId:body.evaluationId,attemptId:body.attemptId,releaseId:null,
        bindingId:(mismatchedBinding && body.attempt !== 0 ? "f" : "b").repeat(64),
        dimensions:[dimension],errors:[],accepted:body.attempt ? accepted : [],
        referenceAnswer:{status:"available",sourceTitle:"Application Test",contentMarkdown:"Answer " + body.courseVersionId},
        ...(body.attempt === undefined && {yourAnswer:body.answer,status:"evaluated"}),
        ...(body.attempt !== 0 && {feedback:{schemaVersion:"application_feedback.v4",diagnosis:"Please show steps.",
          dimensions:accepted,overallBand:"needs_review",needsReview:false,reviewReason:null,whatYouDidWell:[],areasToImprove:[]}})
      }}));
    });
    const courseId = (await store.listPublishedCourses()).find(c=>c.adminCourseId===id)!.id;
    await store.editProductData(data=>{data.entitlements.push({id:randomUUID(),userId:user.id,courseId,state:"active",
      source:"purchase",validTo:"2099-01-01T00:00:00Z",scope:"course",scopeId:courseId});});
    const read = () => readAssessmentBundle(user.id,courseId,lessonId,"application","zh-CN");
    const first = await read();
    assert.equal(first.definition?.application?.revision,"hash-v1");
    assert.equal(JSON.stringify(first).includes("Answer v1"),false);
    const input = {background:true,expectedVersion:0,clientEventId:randomUUID(),locale:"zh-CN",
      displayedQuestion:["Question"], displayedRevision:"hash-v1", courseVersionId:"forged", assessmentId:"forged", releaseId:"forged",
      attempt:{kind:"application",phase:"answer",answer:"50%"}};
    const submit=(body:typeof input)=>submitApplicationAssessment(user.id,courseId,lessonId,body);
    const queued = await submit(input);
    const run = async()=>runAssessmentJob((await dueAssessments("9999-01-01T00:00:00.000Z"))[0]);
    await run();
    version = "v2";
    assert.equal((await submit(input)).evaluation?.id,queued.evaluation?.id);
    await run();
    const done = (await read()).data!;
    assert.equal(done.evaluation?.result?.referenceAnswer.contentMarkdown,"Answer v1");
    assert.equal(done.evaluation?.releaseId,null);
    version = "v3";
    const afterLanguageSwitch = await readAssessmentBundle(user.id, courseId, lessonId, "application", "en-GB");
    assert.equal(afterLanguageSwitch.data?.evaluation?.id, done.evaluation?.id);
    version = "v2";
    await applicationTutor(user.id,courseId,lessonId,{evaluationId:done.evaluation!.id,locale:"zh-CN",
      action:"start",message:"",eventId:randomUUID(),version:0},randomUUID());
    assert.deepEqual(calls, [0,1,"tutor"].map(step=>["commerce",id,"v1",lessonId,"en-GB",step===0?undefined:null,step]));
    const next = {...input,clientEventId:randomUUID(),expectedVersion:done.version};
    await assert.rejects(submit(next),{code:"ASSESSMENT_SOURCE_CHANGED"});
    const revised = await submit({...next,background:false,displayedRevision:"hash-v2"});
    assert.equal(revised.evaluation?.courseSource?.courseVersionId,"v2");
    assert.equal(revised.evaluation?.result?.referenceAnswer.contentMarkdown,"Answer v2");
    assert.equal(calls.at(-1)?.[5],null);
    const retryInput = {...next, background:false, displayedRevision:"hash-v2", expectedVersion:revised.version, clientEventId:randomUUID()};
    mismatchedBinding = true;
    await assert.rejects(submit(retryInput), {code:"ASSESSMENT_SOURCE_CHANGED"});
    const failedOld = (await read()).data!;
    mismatchedBinding = false;
    version = "converted";
    const replay = {...retryInput, expectedVersion:failedOld.version, questionId:"legacy"};
    const recovered = await submit(replay);
    assert.equal(recovered.evaluation?.id, failedOld.evaluation?.id);
    assert.equal(recovered.evaluation?.courseSource?.applicationQuestionId, undefined);
    assert.equal(recovered.evaluation?.result?.referenceAnswer.contentMarkdown,"Answer v2");
    assert.equal(recovered.submissions?.filter(item => item.id === failedOld.evaluation?.id).length, 1);
    // Exercise the multi-question phase in a fresh submission window.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
    version = "v4";
    const readQuestion = (questionId: string) => readAssessmentBundle(user.id,courseId,lessonId,"application","zh-CN",questionId);
    const before = JSON.stringify(await readQuestion("b"));
    assert.doesNotMatch(before, /First private answer|Answer v4/);
    const multi = {...input, questionId:"b", clientEventId:randomUUID(), displayedRevision:"hash-v4"};
    await assert.rejects(submit({...multi,displayedRevision:"hash-v2"}),{code:"ASSESSMENT_SOURCE_CHANGED"});
    const second = await submit(multi);
    await run();
    assert.equal((await submit(multi)).evaluation?.id,second.evaluation?.id);
    await run();
    assert.equal((await readQuestion("b")).data?.evaluation?.result?.referenceAnswer.contentMarkdown,"Answer v4");
    assert.ok(!(await readQuestion("a")).data?.evaluation);
    const savedB = (await readQuestion("b")).data!;
    assert.equal(savedB.evaluation?.result?.feedback.dimensions?.[0].name, "Overall assessment");
    mismatchedBinding = true;
    await assert.rejects(submit({...multi, clientEventId:randomUUID(), expectedVersion:savedB.version, background:false}),
      {code:"ASSESSMENT_SOURCE_CHANGED"});
    const failed = (await readQuestion("b")).data!;
    assert.equal(failed.evaluation?.status,"failed");
    assert.equal(failed.evaluation?.result,undefined);
    await submit({...multi, clientEventId:randomUUID(), expectedVersion:failed.version});
    await run();
    await run();
    const stopped = (await readQuestion("b")).data!;
    assert.equal(stopped.evaluation?.status,"failed");
    assert.equal(stopped.evaluation?.result,undefined);
    assert.equal(stopped.evaluation?.recovery, undefined, "a changed binding is not recoverable");
    assert.equal(stopped.submissions?.find(s => s.id === second.evaluation?.id)?.result?.referenceAnswer.contentMarkdown,"Answer v4");
  } finally {
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  }
});

test("recover only missing teaching with the last private proof, once after a cooldown", async (t) => {
  const { restore } = await isolate("lg-assessment-recovery-");
  const host = globalThis as typeof globalThis & { __lgAssessmentWake?: (reason: string) => void };
  const wakeups: string[] = [];
  assert.equal(host.__lgAssessmentWake, undefined);
  host.__lgAssessmentWake = reason => wakeups.push(reason);
  try {
    process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
    process.env.KS_TUTOR_API_KEY = "test-key";
    const store = await import("../../services/productStore");
    const { submitApplicationAssessment } = await import("../../services/applicationAssessmentService");
    const { runAssessmentJob } = await import("../../services/applicationAssessmentWorker");
    const { dueAssessments, publicAssessment, readTutorSession } = await import("../../repositories/lessonAssessmentRepository");
    const { readAssessment } = await import("../../services/lessonAssessmentService");
    const user = await verifiedUser(store, "recover@example.test");
    const course = "modeling-life", lesson = "modeling-life-lesson-1";
    const { quote } = await store.createQuote(user.id, "science-pc-6");
    await store.completeDemoCheckout(user.id, quote.id);
    const submit = (body: unknown) => submitApplicationAssessment(user.id, course, lesson, body);
    const read = () => readAssessment(user.id, course, lesson, "application", "en-GB");
    const submission = { background: true, clientEventId: randomUUID(), expectedVersion: 0, locale: "en-GB",
      attempt: { kind: "application", phase: "answer", answer: "50%" } };
    const bindingId = "b".repeat(64);
    const dimensions = [{ key: "d1", name: "Payoff" }, { key: "d2", name: "Equilibrium" }];
    const accepted = dimensions.map(d => ({ ...d, result: "correct", process: "unknown", reason: "No steps",
      evidence: "50%", proof: { scope: "a".repeat(64), result: ["S1@0+3"], process: [] } }));
    const calls: { attempt: number; attemptId: string; accepted: unknown[]; issues: string[] }[] = [];
    let mode: "recover" | "limited" | "offline" = "recover";
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      if (init.method === "GET") return Response.json({ data: { releaseId: "pinned" } });
      const input = JSON.parse(String(init.body));
      calls.push(input);
      const meta = { evaluationId: input.evaluationId, attemptId: input.attemptId, releaseId: "pinned", bindingId,
        dimensions, referenceAnswer: { status: "available", contentMarkdown: "Published", sourceTitle: "Core" } };
      if (mode === "offline") return new Response("", { status: 503, headers: { "Retry-After": "2" } });
      if (input.attempt === 0) return Response.json({ data: { ...meta, errors: [], accepted: [] } });
      if (mode === "limited") return Response.json({ error: { details: { retryAfterMs: 1000 } } },
        { status: 429, headers: { "Retry-After": "500" } });
      if (input.attempt < 4) return Response.json({ data: { ...meta, accepted: accepted.slice(0, 1), errors: ["d2.missing"] } });
      if (input.accepted.length < 2) return Response.json({ data: { ...meta, accepted, errors: ["teaching_incomplete"],
        retryAfterMs: 15000 } });
      return Response.json({ data: { ...meta, accepted, errors: [], teaching: { version: "teaching.v1", scope: "private-scope" },
        feedback: { schemaVersion: "application_feedback.v4", diagnosis: "Please show your method.",
          dimensions: accepted.map(({ proof: _proof, ...row }) => row), overallBand: "developing", needsReview: false,
          reviewReason: null, whatYouDidWell: [], areasToImprove: [] } } });
    });
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const due = async () => (await dueAssessments("9999-01-01T00:00:00.000Z"))[0];
    const run = async () => {
      const job = await due();
      t.mock.timers.tick(Math.max(0, Date.parse(job.assessmentJob.dueAt) - Date.now()));
      await runAssessmentJob(job);
    };
    const queued = await submit(submission);
    const evaluationId = queued.evaluation!.id;
    assert.deepEqual(wakeups, ["queued"]);
    assert.ok(!queued.evaluation?.delayed);
    t.mock.timers.tick(91000);
    assert.equal((await read())?.evaluation?.delayed, true);
    assert.equal(calls.length, 0);
    for (let i = 0; i < 5; i++) await run();
    const stopped = (await read())!;
    assert.equal(stopped.evaluation?.status, "failed");
    assert.equal(stopped.evaluation?.teachingPending, true);
    assert.equal(stopped.evaluation?.progress?.rows.length, 2);
    assert.equal(stopped.latestResult, undefined);
    assert.equal(stopped.completedAt, null);
    assert.equal(stopped.evaluation?.recovery?.retryAt, new Date(Date.now() + 15000).toISOString());
    assert.doesNotMatch(JSON.stringify(stopped), /assessmentJob|proof|teaching_incomplete|private-scope/);
    const internal = (await readTutorSession(user.id, course, lesson))!;
    assert.deepEqual(internal.assessmentJob?.accepted, accepted);
    assert.equal(publicAssessment({ ...internal, assessmentJob: undefined }).evaluation?.recovery, undefined);
    assert.equal(await due(), undefined);
    assert.equal((await submit(submission)).version, stopped.version);
    const action = { action: "resume", evaluationId, expectedVersion: stopped.version, clientEventId: randomUUID(), locale: "en-GB" };
    await assert.rejects(submit(action), { status: 429, retryAfterMs: 15000 });
    t.mock.timers.tick(15000);
    await assert.rejects(submit({ ...action, evaluationId: randomUUID() }), { status: 409 });
    await assert.rejects(submit({ ...action, expectedVersion: 1 }), { status: 409 });
    await assert.rejects(submit({ ...action, accepted }), { status: 400 });
    await assert.rejects(submit({ ...action, clientEventId: submission.clientEventId }), { status: 409 });
    assert.deepEqual(wakeups, ["queued"], "reading, replay and rejected recovery must not dispatch");
    const [a, b] = await Promise.all([submit(action), submit(action)]);
    assert.equal(a.version, b.version);
    assert.equal(a.evaluation?.status, "pending");
    assert.equal(a.evaluation?.id, evaluationId);
    assert.equal(a.evaluation?.recovery, undefined);
    await assert.rejects(submit({ ...action, clientEventId: randomUUID() }), { status: 409 });
    // The completion write may succeed even when the writer loses its acknowledgement.
    const rename = fs.rename;
    let durableWrites = 0;
    const brokenAck = t.mock.method(fs, "rename", async (oldPath: string, newPath: string) => {
      await rename(oldPath, newPath);
      if (String(newPath).includes("lesson_assessments") && ++durableWrites === 2) throw new Error("lost acknowledgement");
    });
    try {
      await run();
      assert.equal(durableWrites, 2);
    } finally { brokenAck.mock.restore(); }
    assert.deepEqual(calls.map(c => c.attempt), [0, 1, 2, 3, 4, 4]);
    assert.deepEqual(calls.at(-1)?.accepted, accepted);
    assert.ok(calls.at(-1)?.issues.includes("teaching_incomplete"));
    assert.notEqual(calls.at(-1)?.attemptId, calls.at(-2)?.attemptId);
    const done = await submit(action);
    assert.equal(done.evaluation?.status, "done");
    assert.deepEqual(wakeups, ["queued", "resumed"], "wake once for the durable resume, not its replays");
    assert.equal(done.evaluation?.teachingPending, undefined);
    assert.equal(done.submissions?.length, 1);
    assert.equal(done.latestResult?.band, "developing");
    assert.doesNotMatch(JSON.stringify(done), /assessmentJob|proof|private-scope/);
    assert.equal(await due(), undefined);

    mode = "limited";
    await submit({ ...submission, expectedVersion: done.version, clientEventId: randomUUID() });
    await run();
    await run();
    const limited = (await read())!;
    assert.equal(limited.evaluation?.failureReason, "rateLimited");
    assert.equal(limited.evaluation?.progress?.rows.length, 0);
    assert.equal(limited.evaluation?.recovery?.retryAt, new Date(Date.now() + 500000).toISOString());
    const retry = { ...action, expectedVersion: limited.version, evaluationId: limited.evaluation!.id, clientEventId: randomUUID() };
    await assert.rejects(submit(retry), { status: 429 });
    t.mock.timers.tick(500000);
    await submit(retry);
    const lastSlot = await due();
    assert.deepEqual(lastSlot.assessmentJob.accepted, []);
    assert.equal(lastSlot.assessmentJob.resume?.attempts, 1);
    assert.equal(lastSlot.submissions?.length, limited.submissions?.length);
    await run();
    const exhausted = (await read())!;
    assert.equal(exhausted.evaluation?.status, "failed");
    assert.equal(exhausted.evaluation?.recovery, undefined);
    assert.equal((await submit(retry)).version, exhausted.version);
    await assert.rejects(submit({ ...retry, expectedVersion: exhausted.version, clientEventId: randomUUID() }), { status: 409 });
    assert.equal(await due(), undefined);

    mode = "offline";
    await submit({ ...submission, expectedVersion: exhausted.version, clientEventId: randomUUID() });
    await run();
    assert.equal((await due()).assessmentJob.dueAt, new Date(Date.now() + 2000).toISOString());
    const beforeEarlyScan = calls.length;
    assert.equal((await dueAssessments(new Date().toISOString())).length, 0);
    await runAssessmentJob(await due());
    assert.equal(calls.length, beforeEarlyScan, "a release notification cannot bypass Retry-After");
    await run();
    await run();
    const offline = (await read())!;
    assert.ok(offline.evaluation?.recovery);
    t.mock.timers.tick(3000);
    await submit({ ...action, expectedVersion: offline.version, evaluationId: offline.evaluation!.id, clientEventId: randomUUID() });
    mode = "recover";
    await run();
    await run();
    assert.deepEqual(calls.slice(-5).map(c => c.attempt), [0, 0, 0, 0, 4]);
    assert.equal((await read())?.evaluation?.recovery, undefined);
    assert.equal(await due(), undefined);
    const prior = (await read())!;
    await submit({ ...submission, expectedVersion: prior.version, clientEventId: randomUUID() });
    t.mock.timers.tick(360001);
    const count = calls.length;
    assert.equal((await read())?.evaluation?.delayed, true);
    await run();
    assert.equal(calls.length, count);
    const expired = (await read())!;
    assert.equal(expired.evaluation?.failureReason, "timedOut");
    assert.ok(expired.evaluation?.recovery);
    assert.equal(await due(), undefined);
  } finally {
    delete host.__lgAssessmentWake;
    t.mock.restoreAll();
    await restore();
  }
});

const schedulingJob = (id: number) => ({
  evaluation: { id: String(id) },
  assessmentJob: { requestId: "request-" + id },
}) as JobRecord;

test("active scans coalesce and immediately refill freed slots without exceeding three jobs", async t => {
  const { createAssessmentScheduler } = await import("../../services/applicationAssessmentWorker");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const due = Array.from({ length: 10 }, (_, i) => schedulingJob(i));
  const claimed: string[] = [];
  const running = new Map<string, () => void>();
  let scans = 0;
  const worker = createAssessmentScheduler(async () => {
    scans++;
    // Repeating the same ID also simulates the lease write still in flight.
    return due.length ? [due[0], ...due.slice(0, 5)] : [];
  }, async job => {
    const id = job.evaluation!.id;
    claimed.push(id);
    await new Promise<void>(resolve => running.set(id, resolve));
    running.delete(id);
    due.splice(due.indexOf(job), 1);
    return true;
  });
  async function advance() {
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
  }
  for (let i = 0; i < 10; i++) worker.wake("queued");
  assert.equal(scans, 0, "the submitter never waits for a scan");
  await advance();
  assert.equal(scans, 1);
  assert.deepEqual(claimed, ["0", "1", "2"]);
  worker.wake("resumed");
  await advance();
  assert.equal(scans, 1);
  running.get("0")!();
  await advance();
  assert.deepEqual([...running.keys()], ["1", "2", "3"]);
  for (const count of [7, 10, 10]) {
    for (const finish of running.values()) finish();
    await advance();
    assert.equal(claimed.length, count);
    assert.ok(running.size <= 3);
  }
  assert.deepEqual(claimed, Array.from({ length: 10 }, (_, i) => String(i)));
  assert.equal(running.size, 0);
  assert.equal(scans, 5);
  await advance();
  assert.equal(scans, 5, "an empty queue must stop active scans");
});

test("work submitted during a scan runs once, including a second claim after preparation", async t => {
  const { createAssessmentScheduler } = await import("../../services/applicationAssessmentWorker");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let finishRead!: () => void;
  const held = new Promise<void>(resolve => { finishRead = resolve; });
  let scans = 0;
  const reasons: string[] = [];
  const scanNumbers: number[] = [];
  const job = schedulingJob(1);
  const worker = createAssessmentScheduler(async () => {
    if (++scans === 1) { await held; return []; }
    return scans <= 3 ? [job] : [];
  }, async (_job, scan) => {
    reasons.push(scan.scanReason);
    scanNumbers.push(scan.scanNumber);
    return true;
  });
  const first = worker.tick();
  worker.wake("resumed");
  worker.wake("queued");
  t.mock.timers.tick(100);
  assert.equal(scans, 1);
  finishRead();
  await first;
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(scans, 4);
  assert.deepEqual(reasons, ["resumed", "released"]);
  assert.deepEqual(scanNumbers, [2, 3]);
});

test("conflicts, skipped rows and failed writes cannot trigger a worker retry loop", async t => {
  const { createAssessmentScheduler } = await import("../../services/applicationAssessmentWorker");
  const { AssessmentError } = await import("../../contracts/lesson-assessment");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  let scans = 0;
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: string) => warnings.push(JSON.parse(line).event));
  const worker = createAssessmentScheduler(async () => {
    scans++;
    return [1, 2, 3].map(schedulingJob);
  }, async job => {
    if (job.evaluation!.id === "1") throw new AssessmentError("ASSESSMENT_CONFLICT", 409);
    if (job.evaluation!.id === "2") throw new Error("write failed");
    return false;
  });
  await worker.tick();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000);
  assert.equal(scans, 1);
  assert.deepEqual(warnings, ["assessment_worker_interrupted"]);
});

test("the worker reports a failed scan, recovers, and keeps a single timer", async t => {
  const { restore } = await isolate("lg-assessment-worker-scan-");
  const host = globalThis as typeof globalThis & {
    __lgAssessmentTimer?: ReturnType<typeof setInterval>;
    __lgAssessmentStop?: () => Promise<void>;
    __lgAssessmentWake?: (reason: string) => void;
  };
  const env = process.env.NODE_ENV;
  try {
    const { startAssessmentWorker, notifyAssessmentWorker } = await import("../../services/applicationAssessmentWorker");
    assert.equal(host.__lgAssessmentTimer, undefined);
    Object.assign(process.env, { NODE_ENV: "development" });
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
    const events: string[] = [];
    const log = (raw: string) => { events.push(JSON.parse(raw).event); };
    t.mock.method(console, "warn", log);
    t.mock.method(console, "info", log);
    const scan = t.mock.method(fs, "readdir", async () => {
      if (!events.includes("assessment_scan_failed")) throw new Error("storage offline");
      return [];
    });
    startAssessmentWorker();
    const first = host.__lgAssessmentTimer;
    startAssessmentWorker();
    assert.ok(first && first === host.__lgAssessmentTimer);
    for (let i = 0; i < 2; i++) {
      t.mock.timers.tick(2000);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(scan.mock.callCount(), 2);
    assert.deepEqual(events, ["assessment_worker_health", "assessment_scan_failed", "assessment_scan_recovered"]);
    notifyAssessmentWorker("queued");
    notifyAssessmentWorker("resumed");
    t.mock.timers.tick(100);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(scan.mock.callCount(), 3);
    t.mock.timers.tick(1000);
    assert.equal(scan.mock.callCount(), 3);
  } finally {
    if (host.__lgAssessmentTimer) clearInterval(host.__lgAssessmentTimer);
    await host.__lgAssessmentStop?.();
    delete host.__lgAssessmentStop;
    delete host.__lgAssessmentTimer;
    delete host.__lgAssessmentWake;
    t.mock.restoreAll();
    t.mock.timers.reset();
    if (env === undefined) Reflect.deleteProperty(process.env, "NODE_ENV");
    else Object.assign(process.env, { NODE_ENV: env });
    await restore();
  }
});

test("the shutdown deadline aborts a woken worker and leaves its claim recoverable", { timeout: 15000 }, async t => {
  const { restore } = await isolate("lg-assessment-deadline-");
  const host = globalThis as typeof globalThis & {
    __lgAssessmentTimer?: ReturnType<typeof setInterval>;
    __lgAssessmentStop?: (deadline?: number) => Promise<void>;
    __lgAssessmentWake?: (reason: string) => void;
  };
  try {
    Object.assign(process.env, { NODE_ENV: "development", KS_TUTOR_BASE_URL: "https://ks.example.test", KS_TUTOR_API_KEY: "test-key" });
    const store = await import("../../services/productStore");
    const { startAssessmentWorker, notifyAssessmentWorker } = await import("../../services/applicationAssessmentWorker");
    const { submitApplicationAssessment } = await import("../../services/applicationAssessmentService");
    const { dueAssessments } = await import("../../repositories/lessonAssessmentRepository");
    const user = await verifiedUser(store, "retiring@example.test");
    const { quote } = await store.createQuote(user.id, "science-pc-6");
    await store.completeDemoCheckout(user.id, quote.id);
    let dispatched!: (signal: AbortSignal) => void;
    const step = new Promise<AbortSignal>(resolve => { dispatched = resolve; });
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
      if (init.method === "GET") return Response.json({ data: { releaseId: "pinned" } });
      const signal = init.signal!;
      dispatched(signal);
      return new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    const saved = await submitApplicationAssessment(user.id, "modeling-life", "modeling-life-lesson-1", {
      background: true, clientEventId: randomUUID(), expectedVersion: 0, locale: "en-GB",
      attempt: { kind: "application", phase: "answer", answer: "50%" },
    });
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const stop = startAssessmentWorker();
    assert.ok(stop);
    notifyAssessmentWorker("queued");
    t.mock.timers.tick(100);
    const signal = await step;
    const stopping = stop(Number(process.hrtime.bigint()) / 1e6 + 2000);
    assert.equal(stop(), stopping);
    assert.equal(host.__lgAssessmentWake, undefined);
    assert.equal(signal.aborted, false);
    t.mock.timers.tick(1100);
    assert.equal(signal.aborted, true);
    await stopping;
    const [claimed] = await dueAssessments("9999-01-01T00:00:00.000Z");
    assert.equal(claimed.evaluation?.id, saved.evaluation?.id);
    assert.equal(claimed.evaluation?.status, "pending");
    assert.ok(claimed.assessmentJob.leaseId);
    assert.equal(claimed.evaluation?.failureReason, undefined);
  } finally {
    const stopped = host.__lgAssessmentStop?.(0);
    if (stopped) t.mock.timers.tick(3000);
    await stopped;
    delete host.__lgAssessmentStop;
    delete host.__lgAssessmentTimer;
    delete host.__lgAssessmentWake;
    t.mock.restoreAll();
    await restore();
  }
});

test("draining stops queued wakeups, rejects new claims and waits for both a scan and a running job", async () => {
  const { createAssessmentScheduler } = await import("../../services/applicationAssessmentWorker");
  let finishJob!: () => void, finishScan!: () => void;
  const job = new Promise<void>(resolve => { finishJob = resolve; });
  const scan = new Promise<void>(resolve => { finishScan = resolve; });
  let reads = 0, runs = 0;
  const scheduler = createAssessmentScheduler(async () => {
    if (++reads === 2) await scan;
    return [schedulingJob(reads)];
  }, async () => { runs++; await job; return true; });
  await scheduler.tick();
  const scanning = scheduler.tick();
  scheduler.wake("queued");
  const stop = scheduler.drain();
  assert.equal(stop, scheduler.drain());
  let ended = false;
  void stop.then(() => { ended = true; });
  finishScan();
  await scanning;
  assert.equal(ended, false);
  finishJob();
  await stop;
  scheduler.wake("resumed");
  await scheduler.tick();
  assert.deepEqual([reads, runs, ended], [2, 1, true]);
});
