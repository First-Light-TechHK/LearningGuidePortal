import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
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
  } finally {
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
      const dimension = { key:"d1",name:"Reasoning" };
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
    assert.equal(stopped.submissions?.find(s => s.id === second.evaluation?.id)?.result?.referenceAnswer.contentMarkdown,"Answer v4");
  } finally {
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  }
});
