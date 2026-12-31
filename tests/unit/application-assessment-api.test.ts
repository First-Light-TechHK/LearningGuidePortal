import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { isolate, jsonRequest, setCookie, clearCookies, SESSION_COOKIE } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";

test("application failure exposes its request reference to the UI only for an opted-in local development request", async t => {
  const { restore } = await isolate("lg-assessment-request-reference-");
  try {
    const { POST } = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
    const context = { params: Promise.resolve({ courseId: "course", lessonId: "lesson" }) };
    const warn = t.mock.method(console, "warn", () => {});
    const loopback = "http://127.0.0.1:5173";
    const cases = [
      { runtime: "development", flag: undefined, url: loopback, visible: false },
      { runtime: "development", flag: "0", url: loopback, visible: false },
      { runtime: "development", flag: "1", url: loopback, visible: true },
      { runtime: "development", flag: "1", url: "http://localhost:3014", visible: true },
      { runtime: "development", flag: "1", url: "http://[::1]:5173", visible: true },
      { runtime: "development", flag: "1", url: "http://192.0.2.1:5173", visible: false },
      { runtime: "development", flag: "1", url: loopback, host: "dev.example.test", visible: false },
      { runtime: "production", flag: "1", url: loopback, visible: false },
    ];
    for (const { runtime, flag, url, host, visible } of cases) {
      // The test needs to simulate both the local dev server and the cloud image.
      Reflect.set(process.env, "NODE_ENV", runtime);
      if (flag === undefined) delete process.env.LOCAL_ASSESSMENT_SHOW_REQUEST_ID;
      else process.env.LOCAL_ASSESSMENT_SHOW_REQUEST_ID = flag;
      const endpoint = url + "/api/evaluate?showRequestReference=1";
      const response = await POST(jsonRequest("POST", endpoint, {}, host ? { host, "x-forwarded-host": new URL(url).host } : undefined), context);
      const body = await response.json();
      assert.equal(response.status, 401);
      assert.equal(body.showRequestReference, visible ? true : undefined);
      assert.match(body.requestId, /^[a-f0-9-]{36}$/);
      assert.equal(JSON.parse(warn.mock.calls.at(-1)!.arguments[0]).requestId, body.requestId);
    }
  } finally {
    t.mock.restoreAll();
    await restore();
  }
});

test("application evaluation uses real persistence, enforces access, replays, retries and rejects forged completion", async t => {
  const {restore}=await isolate("lg-app-evaluation-");
  try {
    process.env.KS_TUTOR_BASE_URL="https://ks.example.test";process.env.KS_TUTOR_API_KEY="test-key";
    const store=await import("../../services/productStore");
    const route=await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route");
    const records=await import("../../services/lessonAssessmentService");
    const {submitApplicationAssessment}=await import("../../services/applicationAssessmentService");
    const {applicationTutor, assessmentFeedbackTurns}=await import("../../services/applicationTutorService");
    const user=await verifiedUser(store,"assessment@example.test");
    const courseId="modeling-life",lessonId="modeling-life-lesson-1";
    const context={params:Promise.resolve({courseId,lessonId})};
    const value={clientEventId:randomUUID(),expectedVersion:0,attempt:{kind:"application",answer:String.raw`My answer: $x=\frac{2}{3}$.`,phase:"answer"},locale:"en-GB"};
    const post=(body:unknown=value)=>route.POST(jsonRequest("POST","http://localhost/api/evaluate",body),context);
    assert.equal((await post()).status,401);
    setCookie(SESSION_COOKIE,(await store.createSession(user.id)).token);
    assert.equal((await post()).status,403);
    const {quote}=await store.createQuote(user.id,"science-pc-6");await store.completeDemoCheckout(user.id,quote.id);
    let calls=0,fail=false,release: (()=>void)|undefined;
    let liveRelease="existing-live";
    let lookupError: "missing-route" | "missing-course" | undefined;
    const releaseRequests: string[]=[];
    const evaluations: { releaseId: string; question: string; requestId: string | null }[]=[];
    let tutorRequests=0;
    let signalSend!:()=>void, releaseSend!:()=>void;
    const sending=new Promise<void>(resolve=>{signalSend=resolve;});
    const held=new Promise<void>(resolve=>{releaseSend=resolve;});
    const fetchMock = t.mock.method(globalThis,"fetch",async (url: unknown,init: RequestInit)=>{
      const endpoint = new URL(String(url));
      const headers=new Headers(init.headers);
      assert.equal(headers.get("X-API-Key"),process.env.KS_TUTOR_API_KEY || null);
      const requestId=headers.get("X-Request-Id");
      assert.match(requestId ?? "",/^[a-f0-9-]{36}$/);
      if (endpoint.searchParams.get("source") !== "legacy" || endpoint.searchParams.get("courseKey") !== courseId) {
        return Response.json({ error: { code: "NOT_FOUND", message: "COURSE_NOT_FOUND" } }, { status: 404 });
      }
      if(init.method==="GET"){
        assert.match(endpoint.pathname,/application-assessment\/release\/modeling-life$/);
        releaseRequests.push(requestId!);
        if (lookupError) {
          const message = lookupError === "missing-route" ? `Cannot GET ${new URL(String(url)).pathname}` : "COURSE_NOT_FOUND";
          return Response.json({error:{code:"NOT_FOUND",message}},{status:404});
        }
        return Response.json({data:{releaseId:liveRelease}});
      }
      if(endpoint.pathname.endsWith("/application-assessment/tutor/stream")){
        tutorRequests++;
        signalSend();
        await held;
        const pending=JSON.parse(String(init.body)).state;
        assert.equal(pending.depth,"medium");
        assert.equal(pending.followUpId,"private-qa");
        const data={text:"核对符号。\n\nHow do you represent a loss?",
          state:{...pending,prompted:true,firstAttempt:"hint",hint:"核对符号。"}};
        const bytes=new TextEncoder().encode(JSON.stringify({delta:"核对符号。\n\n"})+"\n"+JSON.stringify({done:true,data})+"\n");
        return new Response(new ReadableStream({start(controller){
          controller.enqueue(bytes.slice(0,11));
          controller.enqueue(bytes.slice(11));
          controller.close();
        }}),{headers:{"Content-Type":"application/x-ndjson"}});
      }
      if(endpoint.pathname.endsWith("/application-assessment/tutor")){
        tutorRequests++;
        const body=JSON.parse(String(init.body));
        assert.equal(body.uiLocale,"en-GB");
        assert.equal(body.userId,user.id);
        assert.equal(body.releaseId,"existing-live");
        assert.equal(body.assessment.overallBand,"developing");
        if (!body.state || body.state.session) assert.equal(body.dialogueVersion,"socratic.v2");
        if(body.message==="My provisional conclusion."){
          assert.deepEqual(body.seen,[]);
          return Response.json({data:{status:"active",text:"What evidence supports your conclusion?",
            state:{...body.state,guidanceVersion:1,prompted:false,firstAttempt:body.message,
              observation:{key:body.state.key,kind:"clarification",quote:body.message},
              progress:[{...body.state.progress[0],verified:true}]}}});
        }
        if(body.message==="I constructed a model."){
          assert.equal(body.state.retryable,undefined);
          assert.equal(body.state.prompted,false);
          assert.equal(body.state.progress[0].contribution,"private-progress");
          const retryable=++modelChecks===1;
          return Response.json({data:{status:"active",text:retryable?"Saved.":"How did you apply your model?",
            state:{...body.state,guidanceVersion:1,retryable}}});
        }
        if (body.message === "I can explain the conclusion.") return Response.json({data:{
          status:"completed", completion:"explained", completed:[{key:"private-card",outcome:"explained"}], text:"Check complete."
        }});
        if (body.message === "another exercise") {
          assert.equal(body.state.session.learning,"explained");
          return Response.json({data:{status:"active",state:body.state,text:"What follows?"}});
        }
        if(body.regenerate){
          assert.equal(body.state.firstAttempt,"hint");
          assert.equal(body.state.progress[0].contribution,"private-progress");
          assert.deepEqual(body.state.usedFollowUps,["private-qa"]);
        }
        return Response.json({data:{
          text: body.regenerate ? "Try checking the sign." : body.message ? "Check the sign." : "How do you represent a loss?",
          state:{session:{version:2},key:"private-card",question:"How do you represent a loss?",prompted:!!body.message,completed:[],returns:[],
            depth:"medium",followUpId:"private-qa",usedFollowUps:["private-qa"],
            progress:[{key:"task",question:"Why?",contribution:"private-progress"}]}
        }});
      }
      calls++;if(release) await new Promise<void>(resolve=>{release=resolve;});
      const input=JSON.parse(String(init.body));
      assert.equal(input.feedbackVersion,"application_feedback.v4");
      assert.equal(input.teachingVersion,"teaching.v1");
      evaluations.push({releaseId:input.releaseId,question:input.question,requestId});
      if(fail) return Response.json({error:{code:"INTERNAL_ERROR"}},{status:502});
      assert.equal(input.externalCourseId,courseId);assert.equal(input.userId,user.id);assert.ok(input.question.includes("hawks"));
      return Response.json({data:{evaluationId:input.evaluationId,status:"evaluated",yourAnswer:input.answer,releaseId:input.releaseId ?? liveRelease,referenceAnswer:{status:"unavailable",contentMarkdown:null,sourceTitle:null},feedback:{schemaVersion:"application_feedback.v2",overallBand:"developing",whatYouDidWell:[],areasToImprove:["Explain the model."],needsReview:false,reviewReason:null}}});
    });
    const response=await post();assert.equal(response.status,200);
    const {data: firstResult, requestId}=await response.json();
    let saved=firstResult;
    assert.equal(releaseRequests[0],requestId);
    assert.equal(evaluations[0].requestId,requestId);
    assert.equal(saved.evaluation.releaseId,"existing-live");
    assert.equal(saved.attempt.answer,value.attempt.answer);assert.equal(saved.evaluation.result.feedback.overallBand,"developing");
    const chat=(action:string,version:number,message="",eventId=randomUUID())=>applicationTutor(user.id,courseId,lessonId,
      {evaluationId:firstResult.evaluation.id,locale:"en-GB",action,version,message,eventId},randomUUID());
    const tutorRoute=await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/tutor/route");
    const restoreChat=(eventId:string)=>tutorRoute.GET(jsonRequest("GET",
      `http://localhost/api/tutor?locale=en-GB&evaluationId=${firstResult.evaluation.id}&eventId=${eventId}`),context);
    assert.equal((await (await restoreChat(randomUUID())).json()).data,null);
    assert.equal(tutorRequests,0,"reading an absent session must not generate an opening");
    const [initial,secondTab]=await Promise.all([chat("start",0),chat("start",0)]);
    assert.deepEqual(secondTab,initial);
    assert.equal(tutorRequests,1,"two tabs coalesce the opening");
    assert.equal(initial.version,1);
    assert.ok(!JSON.stringify(initial).includes("private-card"));
    // V1.2 neutral evidence requests persist without consuming assistance.
    const repository=await import("../../repositories/lessonAssessmentRepository");
    const key=JSON.stringify(["application-tutor",lessonId,firstResult.evaluation.id]);
    const neutral=await chat("send",initial.version,"My provisional conclusion.");
    assert.deepEqual(await chat("start",0),neutral);
    const stored=await repository.readTutorSession(user.id,courseId,key);
    const persisted=(stored as unknown as {tutorSession:{seen:string[];turns:{state:{prompted:boolean;progress:{verified:boolean}[]}}[]}}).tutorSession;
    assert.deepEqual(persisted.seen,[]);
    assert.equal(persisted.turns[1].state.prompted,false);
    assert.equal(persisted.turns[1].state.progress[0].verified,true);
    const reset=await chat("undo",neutral.version);
    assert.deepEqual(reset.turns,initial.turns);
    const beforeHint=tutorRequests;
    const event=randomUUID();
    const sendStream=(eventId:string)=>tutorRoute.POST(jsonRequest("POST","http://localhost/api/tutor",
      {evaluationId:firstResult.evaluation.id,locale:"en-GB",action:"send",version:reset.version,message:"hint",eventId},
      {Accept:"application/x-ndjson"}),context);
    const firstStream=sendStream(event);
    await Promise.race([sending,firstStream.then(()=>assert.fail("send should still be running"))]);
    const restoredDuringSend=restoreChat(event);
    const duplicateStream=sendStream(event);
    releaseSend();
    const stream=await firstStream;
    assert.match(stream.headers.get("Content-Type")??"",/application\/x-ndjson/);
    const wire=await stream.text();
    assert.doesNotMatch(wire,/private-card|private-progress|private-qa/);
    const frames=wire.trim().split("\n").map(line=>JSON.parse(line));
    assert.deepEqual(frames.slice(0,-1),[{delta:"核对符号。\n\n"},{delta:"How do you represent a loss?"}]);
    assert.equal(frames.at(-1).done,true);
    const hint=frames.at(-1).data;
    const snapshot=await (await restoredDuringSend).json();
    assert.equal(snapshot.recorded,true);
    assert.deepEqual(snapshot.data,hint);
    assert.doesNotMatch(JSON.stringify(snapshot),/private-card|private-progress|private-qa/);
    assert.equal((await (await restoreChat(randomUUID())).json()).recorded,false);
    assert.deepEqual(JSON.parse((await (await duplicateStream).text()).trim().split("\n").at(-1)!).data,hint);
    assert.equal(tutorRequests,beforeHint+1,"interrupted send recovery and duplicate delivery do not ask the model again");
    assert.equal(hint.turns.length,2);
    assert.equal(hint.turns[1].text,frames[0].delta+frames[1].delta);
    assert.equal((await sendStream(randomUUID())).status,409);
    assert.deepEqual(await chat("send",reset.version,"hint",event),hint);
    assert.deepEqual(await chat("start",0),hint);
    await assert.rejects(chat("send",1,"stale"),{status:409});
    const regenerated=await chat("regenerate",hint.version);
    assert.equal(regenerated.turns.length,2);
    assert.equal(regenerated.turns[1].text,"Try checking the sign.");
    assert.deepEqual((await chat("undo",regenerated.version)).turns,initial.turns);
    const afterUndo=await (await restoreChat(event)).json();
    assert.equal(afterUndo.recorded,true,"an undone event must not be sent again");
    assert.deepEqual(afterUndo.data.turns,JSON.parse(JSON.stringify(initial.turns)));
    const old=await repository.readTutorSession(user.id,courseId,key);
    assert.ok(old);
    assert.deepEqual((old as unknown as {tutorSession:{seen:string[]}}).tutorSession.seen,["private-card"]);
    let modelChecks=0;
    const failedCheck=await chat("send",old.version,"I constructed a model.");
    assert.equal(failedCheck.retryable,true);
    assert.equal(failedCheck.turns.length,2);
    assert.deepEqual(await chat("start",0),failedCheck);
    assert.doesNotMatch(JSON.stringify(failedCheck),/private-qa|guidanceVersion|private-progress/);
    await assert.rejects(chat("retry",failedCheck.version,"forged replacement"),{code:"ASSESSMENT_INVALID"});
    await assert.rejects(chat("regenerate",failedCheck.version),{code:"ASSESSMENT_INVALID"});
    await assert.rejects(chat("retry",old.version),{status:409});
    const retryEvent=randomUUID();
    const [checked,duplicate]=await Promise.all([chat("retry",failedCheck.version,"",retryEvent),
      chat("retry",failedCheck.version,"",retryEvent)]);
    assert.deepEqual(duplicate,checked);
    assert.deepEqual(await chat("retry",failedCheck.version,"",retryEvent),checked);
    assert.equal(modelChecks,2);
    assert.equal(checked.turns.length,2);
    assert.equal(checked.turns[1].message,"I constructed a model.");
    assert.equal(checked.turns[1].text,"How did you apply your model?");
    assert.equal(checked.turns[1].sentAt,failedCheck.turns[1].sentAt);
    assert.equal(checked.retryable,undefined);
    assert.deepEqual(await chat("start",0),checked);
    await assert.rejects(chat("retry",checked.version),{code:"ASSESSMENT_INVALID"});
    const restored=await chat("undo",checked.version);
    assert.deepEqual(restored.turns,initial.turns);
    const done = await chat("send",restored.version,"I can explain the conclusion.");
    assert.equal(done.finished,true);
    const more=await chat("send",done.version,"another exercise");
    assert.equal(more.finished,true);
    assert.equal(more.turns.at(-1)?.text,"What follows?");
    const owned=await assessmentFeedbackTurns(user.id,courseId,lessonId,firstResult.evaluation.id);
    assert.equal(owned?.at(-1)?.content,"What follows?");
    assert.equal(owned?.[0].content,value.attempt.answer);
    assert.equal(await assessmentFeedbackTurns("another-learner",courseId,lessonId,firstResult.evaluation.id),undefined);
    await assert.rejects(applicationTutor(user.id,courseId,lessonId,{
      evaluationId:firstResult.evaluation.id,locale:"en-GB",action:"send",version:more.version,message:"What about this?",eventId:randomUUID(),
      courseware:{instanceId:"forged",referenceId:"unknown",state:{}},
    },randomUUID()),{code:"ASSESSMENT_INVALID"});
    assert.doesNotMatch(JSON.stringify(more),/private-card|private-progress|private-qa/);
    assert.deepEqual(await records.readAssessment(user.id,courseId,lessonId,"application","en-GB"),firstResult);
    const completedSession=await repository.readTutorSession(user.id,courseId,key);
    assert.ok(completedSession);
    const corrupt={...completedSession,version:completedSession.version+1,tutorSession:{turns:[{message:"",text:"Premature solution"}],seen:[],events:[]}};
    await repository.saveLessonAssessment(user.id,courseId,key,"application",completedSession.version,randomUUID(),"legacy",corrupt);
    const recovered=await chat("start",0);
    assert.equal(recovered.version,corrupt.version+1);
    assert.equal(recovered.status,"active");
    assert.equal(recovered.finished,false);
    assert.equal(recovered.turns.length,1);
    assert.equal(recovered.turns[0].text,initial.turns[0].text);
    assert.deepEqual(await chat("start",0),recovered);
    assert.ok(!JSON.stringify(recovered).includes("Premature solution"));
    assert.deepEqual(await records.readAssessment(user.id,courseId,lessonId,"application","en-GB"),firstResult);
    assert.deepEqual((await (await post()).json()).data,saved);assert.equal(calls,1,"same event reuses saved result");
    // The lesson only has English material, so changing the site locale keeps the same
    // effective learning language and replays the completed evaluation without a conflict.
    const replay = await post({...value,locale:"zh-CN"});
    assert.equal(replay.status,200,"effective learning language is unchanged");
    assert.deepEqual((await replay.json()).data,saved);
    assert.equal(calls,1);
    assert.equal((await post({...value,attempt:{...value.attempt,answer:"changed"}})).status,409);
    await assert.rejects(records.writeAssessment(user.id,courseId,lessonId,"application",{...value,expectedVersion:saved.version,attempt:{...value.attempt,phase:"submitted"}}),{code:"ASSESSMENT_INVALID"});
    const draft={...value,clientEventId:randomUUID(),expectedVersion:saved.version,attempt:{...value.attempt,answer:"Retake"}};
    saved=await records.writeAssessment(user.id,courseId,lessonId,"application",draft);
    assert.equal((await restoreChat(event)).status,409,"a replaced evaluation cannot restore its old tutor");
    assert.equal(saved.latestResult?.band,"developing");
    assert.equal(saved.submissions?.[0].answer,value.attempt.answer);assert.ok(saved.submissions?.[0].result,"autosaving a revision preserves submitted feedback");
    fail=true;
    const retry={...draft,clientEventId:randomUUID(),expectedVersion:saved.version};
    const unavailable = await post(retry);
    assert.equal(unavailable.status, 503);
    assert.equal((await unavailable.json()).reason, "serviceUnavailable");
    saved=await records.readAssessment(user.id,courseId,lessonId,"application");
    assert.equal(saved?.evaluation?.status,"failed");assert.equal(saved?.attempt.answer,"Retake");
    assert.equal(saved?.evaluation?.failureReason, "serviceUnavailable");
    const failedVersion=saved!.version;
    const failedId=saved!.evaluation!.id;
    const originalQuestion=saved!.evaluation!.questionParagraphs!.join("\n\n");
    liveRelease="next-live";
    fail=false;
    const retried=await post({...retry,expectedVersion:failedVersion});
    assert.equal(retried.status,200);
    const retryResult=(await retried.json()).data;
    assert.equal(retryResult.evaluation.id,failedId);
    assert.equal(evaluations.at(-1)!.releaseId,"existing-live");
    assert.equal(evaluations.at(-1)!.question,originalQuestion);
    assert.equal(releaseRequests.length,2,"retry uses the previously bound Release");
    saved=await records.readAssessment(user.id,courseId,lessonId,"application");
    const concurrent={...value,clientEventId:randomUUID(),expectedVersion:saved!.version,attempt:{...value.attempt,answer:"Concurrent"}};
    release=()=>{};
    const first=submitApplicationAssessment(user.id,courseId,lessonId,concurrent);
    while(calls<4) await new Promise(resolve=>setTimeout(resolve,5));
    await assert.rejects(submitApplicationAssessment(user.id,courseId,lessonId,concurrent),{code:"ASSESSMENT_CONFLICT"});
    release!();release=undefined;await first;
    assert.equal(evaluations.at(-1)!.releaseId,"next-live","a new submission binds the new live Release");
    saved=await records.readAssessment(user.id,courseId,lessonId,"application");
    const originalRename=fs.rename;
    let writeFault: "before" | "after" | undefined = "before";
    const renameMock=t.mock.method(fs,"rename",async (source: Parameters<typeof fs.rename>[0], target: Parameters<typeof fs.rename>[1])=>{
      if (!writeFault || !String(target).includes("lesson_assessments")) return originalRename(source,target);
      const rows=JSON.parse(await fs.readFile(source,"utf8")) as { record: { evaluation?: { status: string } } }[];
      if (!rows.some(row=>row.record.evaluation?.status==="done")) return originalRename(source,target);
      const fault=writeFault;
      writeFault=undefined;
      if(fault==="after") await originalRename(source,target);
      throw new Error("fixture lost result write acknowledgement");
    });
    syncBuiltinESMExports();
    try {
      for (const fault of ["before","after"] as const) {
        writeFault=fault;
        const previousCalls: number=calls;
        const next={...value,clientEventId:randomUUID(),expectedVersion:saved!.version};
        const recovered=await post(next);
        assert.equal(recovered.status,200);
        saved=(await recovered.json()).data;
        assert.equal(writeFault,undefined,"the result write fault was exercised");
        assert.equal(saved!.evaluation!.status,"done");
        assert.equal(calls,previousCalls+1,"recovery keeps the existing feedback");
      }
    } finally {
      renameMock.mock.restore();
      syncBuiltinESMExports();
    }
    const sixth = await post({ ...value, background: true, clientEventId: randomUUID(), expectedVersion: saved!.version });
    assert.equal(sixth.status, 429);
    const cooldown = await sixth.json();
    assert.equal(cooldown.code, "ASSESSMENT_RATE_LIMITED");
    assert.ok(cooldown.retryAfterMs > 0 && cooldown.retryAfterMs <= 60000);
    assert.equal(sixth.headers.get("Retry-After"), String(Math.ceil(cooldown.retryAfterMs / 1000)));
    assert.equal((await records.readAssessment(user.id,courseId,lessonId,"application"))?.version, saved!.version);
    // Later scenarios intentionally exercise unrelated failures in fresh submission windows.
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60001 });
    const abandoned={...saved!,version:saved!.version+1,evaluation:{id:randomUUID(),eventId:randomUUID(),requestHash:"abandoned",status:"pending" as const,startedAt:new Date(Date.now()-90001).toISOString()}};
    await repository.saveLessonAssessment(user.id,courseId,lessonId,"application",saved!.version,randomUUID(),"abandoned",abandoned);
    delete process.env.KS_TUTOR_API_KEY;
    const recoveredAbandoned = await post({...value,clientEventId:randomUUID(),expectedVersion:abandoned.version});
    assert.equal(recoveredAbandoned.status,200,"expired pending claims recover without waiting forever");
    saved = (await recoveredAbandoned.json()).data;
    assert.equal((await post({...value,clientEventId:randomUUID(),attempt:{...value.attempt,answer:" "}})).status,400);
    assert.equal((await route.POST(jsonRequest("POST","http://localhost/api/evaluate",value),{params:Promise.resolve({courseId,lessonId:"foreign"})})).status,404);
    for(const [oldBand,expected] of [["strong","strong"],["mostly_good","developing"],["partial","developing"],["weak","needs_review"],["insufficient_evidence","needs_review"]]) {
      const historical=JSON.parse(JSON.stringify(saved));
      historical.evaluation.result.feedback.overallBand=oldBand;
      const before=JSON.stringify(historical);
      assert.equal(records.summariseAssessment(historical,"application").latestResult,expected);
      assert.equal(JSON.stringify(historical),before,"summary display does not rewrite history");
      delete historical.evaluation;historical.latestResult.band=oldBand;
      assert.equal(records.summariseAssessment(historical,"application").latestResult,expected,"Retake history also uses three bands");
    }
    const answers = ["鹰", "The equilibrium is two-thirds hawks and one-third doves."];
    for (const length of [3999, 4000]) {
      const conclusion = String.raw`\(x=2/3\)`;
      answers.push("推".repeat(length - conclusion.length) + conclusion);
    }
    for (const answer of answers) {
      const draft = { ...value, clientEventId: randomUUID(), expectedVersion: saved!.version, attempt: { ...value.attempt, answer } };
      const storedDraft = await records.writeAssessment(user.id, courseId, lessonId, "application", draft);
      assert.deepEqual((await records.readAssessment(user.id, courseId, lessonId, "application"))?.attempt, draft.attempt);
      const response = await post({ ...draft, clientEventId: randomUUID(), expectedVersion: storedDraft.version });
      assert.equal(response.status, 200);
      saved = (await response.json()).data;
      assert.equal(saved.evaluation.result.yourAnswer, answer);
    }
    t.mock.timers.tick(60001);
    const overLimit = { ...value, clientEventId: randomUUID(), expectedVersion: saved!.version, attempt: { ...value.attempt, answer: "推".repeat(4000) + "\n" } };
    const draftRoute = await import("../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route");
    const draftResponse = await draftRoute.PUT(jsonRequest("PUT", "http://localhost/api/application", overLimit), { params: Promise.resolve({ courseId, lessonId, kind: "application" }) });
    assert.equal(draftResponse.status, 400);
    const previousCalls = calls;
    assert.equal((await post(overLimit)).status, 400);
    assert.equal(calls, previousCalls);
    assert.equal((await records.readAssessment(user.id, courseId, lessonId, "application"))?.version, saved!.version);
    lookupError = "missing-route";
    const legacyAnswer = "推".repeat(2000);
    const legacy = { ...value, clientEventId: randomUUID(), expectedVersion: saved!.version, attempt: { ...value.attempt, answer: legacyAnswer } };
    const legacyResponse = await post(legacy);
    assert.equal(legacyResponse.status, 200);
    saved = (await legacyResponse.json()).data;
    assert.equal(saved.evaluation.result.yourAnswer, legacyAnswer);
    assert.equal(saved.evaluation.releaseId, liveRelease);
    assert.equal(evaluations.at(-1)!.releaseId, undefined, "legacy evaluation never receives the new request field");

    const legacyDraft = { ...legacy, clientEventId: randomUUID(), expectedVersion: saved.version, attempt: { ...legacy.attempt, answer: legacyAnswer + "多" } };
    const countBeforeDraft = saved.submissions.length;
    const limited = await post(legacyDraft);
    assert.equal(limited.status, 422);
    assert.equal((await limited.json()).code, "ASSESSMENT_EVALUATION_LIMIT");
    saved = await records.readAssessment(user.id, courseId, lessonId, "application");
    assert.deepEqual(saved.attempt, legacyDraft.attempt);
    assert.equal(saved.evaluation, undefined);
    assert.equal(saved.submissions.length, countBeforeDraft);
    assert.equal(calls, previousCalls + 1, "an over-limit draft never calls the legacy evaluator");

    lookupError = "missing-course";
    const unknownCourse = await post({ ...legacy, clientEventId: randomUUID(), expectedVersion: saved.version });
    assert.equal(unknownCourse.status, 503);
    assert.equal((await unknownCourse.json()).reason, "courseMappingUnavailable");
    assert.equal(calls, previousCalls + 1, "a missing course does not fall back to evaluation");
    saved = await records.readAssessment(user.id, courseId, lessonId, "application");
    const missingReleaseForLongAnswer = await post({ ...legacyDraft, clientEventId: randomUUID(), expectedVersion: saved.version });
    assert.equal(missingReleaseForLongAnswer.status, 503);
    assert.equal((await missingReleaseForLongAnswer.json()).reason, "courseMappingUnavailable");

    const knowledgeCourseId = "cd41c40b-b3cd-4aac-8549-ed690b562d87";
    await store.editProductData(data => {
      data.courses.find(course => course.id === courseId)!.tutorKnowledgeCourseId = knowledgeCourseId;
    });
    const scopedRequests: string[] = [];
    fetchMock.mock.mockImplementation(async (url: unknown, init: RequestInit) => {
      const endpoint = new URL(String(url));
      if (endpoint.searchParams.get("source") !== "legacy" || endpoint.searchParams.get("courseKey") !== courseId ||
          endpoint.searchParams.get("knowledgeCourseId") !== knowledgeCourseId) {
        return Response.json({ error: { code: "NOT_FOUND", message: "COURSE_NOT_FOUND" } }, { status: 404 });
      }
      scopedRequests.push(init.method!);
      if (init.method === "GET") return Response.json({ data: { releaseId: "mapped-release" } });
      const body = JSON.parse(String(init.body));
      assert.equal(body.releaseId, "mapped-release");
      return Response.json({ data: { evaluationId: body.evaluationId, status: "evaluated", yourAnswer: body.answer, releaseId: body.releaseId,
        referenceAnswer: { status: "unavailable", contentMarkdown: null, sourceTitle: null },
        feedback: { schemaVersion: "application_feedback.v2", overallBand: "developing", whatYouDidWell: [], areasToImprove: ["Explain the model."], needsReview: false, reviewReason: null },
      } });
    });
    saved = await records.readAssessment(user.id, courseId, lessonId, "application");
    const scopedResponse = await post({ ...value, clientEventId: randomUUID(), expectedVersion: saved!.version });
    assert.equal(scopedResponse.status, 200);
    assert.equal((await scopedResponse.json()).data.evaluation.releaseId, "mapped-release");
    assert.deepEqual(scopedRequests, ["GET", "POST"]);

    for (const [code, reason] of [
      ["ASSESSMENT_MODEL_TIMEOUT", "timedOut"],
      ["ASSESSMENT_MODEL_RATE_LIMITED", "rateLimited"],
      ["ASSESSMENT_RELEASE_UNAVAILABLE", "releaseUnavailable"],
      ["ASSESSMENT_MODEL_CONNECTION_FAILED", "modelConnectionFailed"],
      ["ASSESSMENT_MODEL_UNAVAILABLE", "modelUnavailable"],
      ["ASSESSMENT_KNOWLEDGE_UNAVAILABLE", "knowledgeUnavailable"],
      ["ASSESSMENT_FEEDBACK_INVALID", "invalidFeedback"],
    ]) {
      t.mock.timers.tick(60001);
      fetchMock.mock.mockImplementation(async (_url: unknown, init: RequestInit) =>
        init.method === "GET" ? Response.json({ data: { releaseId: "mapped-release" } })
          : Response.json({ error: { code, message: "Private upstream diagnostic" } }, { status: 502 }));
      saved = await records.readAssessment(user.id, courseId, lessonId, "application");
      const failed = await post({ ...value, clientEventId: randomUUID(), expectedVersion: saved!.version });
      assert.equal(failed.status, 503);
      const body = await failed.json();
      assert.equal(body.code, "ASSESSMENT_UNAVAILABLE");
      assert.equal(body.reason, reason);
      assert.doesNotMatch(JSON.stringify(body), /Private upstream diagnostic/);
      assert.equal((await records.readAssessment(user.id, courseId, lessonId, "application"))?.evaluation?.failureReason, reason);
    }
    clearCookies();assert.equal((await post()).status,401);
  } finally {t.mock.restoreAll();await restore();}
});

for (const schemaVersion of ["application_feedback.v2", "application_feedback.v3", "application_feedback.v4"] as const) {
  test(`V1.4 W08 X06 persists help by goal without rewriting ${schemaVersion} or its submission`, async t => {
    const { restore } = await isolate("lg-application-tutor-history-");
    try {
      process.env.KS_TUTOR_BASE_URL = "https://ks.example.test";
      process.env.KS_TUTOR_API_KEY = "test-key";
      const store = await import("../../services/productStore");
      const repository = await import("../../repositories/lessonAssessmentRepository");
      const { applicationTutor, publicTutor } = await import("../../services/applicationTutorService");
      const { parseApplicationFeedback } = await import("../../contracts/application-assessment");
      const user = await verifiedUser(store, "tutor-history@example.test");
      const { quote } = await store.createQuote(user.id, "science-pc-6");
      await store.completeDemoCheckout(user.id, quote.id);
      const course = "modeling-life", lesson = "modeling-life-lesson-1";
      const evaluationId = randomUUID(), event = randomUUID(), releaseId = "saved-release";
      const key = JSON.stringify(["application-tutor", lesson, evaluationId]);
      const answer = "The outcome depends on the starting population.";
      const now = new Date().toISOString();
      const feedback = parseApplicationFeedback({
        schemaVersion, overallBand: "developing", needsReview: false, reviewReason: null,
        whatYouDidWell: ["Identified a condition."], areasToImprove: ["Explain the effect."],
        ...(schemaVersion !== "application_feedback.v2" && { dimensions: [{
          name: "Reasoning", evidence: answer, reason: "Missing a link.", result: "partial", process: "partial",
          ...(schemaVersion === "application_feedback.v4" && { key: "reasoning" }),
        }] }),
        ...(schemaVersion === "application_feedback.v4" && { diagnosis: "Show the effect of the initial condition." }),
      });
      const result = {
        evaluationId, feedback, status: "evaluated" as const, yourAnswer: answer, releaseId,
        referenceAnswer: { status: "unavailable" as const, contentMarkdown: null, sourceTitle: null },
      };
      const record = await repository.saveLessonAssessment(user.id, course, lesson, "application", 0, event, "history", {
        lessonId: lesson, kind: "application", version: 1, completedAt: now, updatedAt: now,
        attempt: { kind: "application", answer, phase: "submitted" },
        evaluation: { id: evaluationId, eventId: event, releaseId, status: "done", startedAt: now,
          requestHash: "history", locale: "en-GB", questionParagraphs: ["What determines the outcome?"], result },
        latestResult: { completedAt: now, score: null, band: feedback.overallBand },
        submissions: [{ id: evaluationId, submittedAt: now, answer, result }],
      });
      const original = structuredClone(record);
      const opening = {
        session: { version: 2 }, guidanceVersion: 1, key: "task", prompted: false,
        question: "Which population do you mean?", completed: [], returns: [],
      };
      const clue = "Which group is described by the initial condition?";
      const revised = "Look at the initial condition. Which group is it about?";
      const helped = { ...opening, prompted: true, hint: clue, firstAttempt: "I am stuck." };
      const next = { ...opening, key: "reasoning", question: "How could you test your prediction?",
        completed: [{ key: "task", outcome: "explained" }] };
      const explanation = "The starting population refers to the group before the change.";
      const replies = [
        { text: opening.question, state: opening },
        { text: clue, state: helped },
        { text: revised, state: { ...helped, hint: revised } },
        { text: explanation + "\n\n" + next.question, state: next },
        { text: "Please retry.", state: { ...next, retryable: true } },
        { text: "What evidence would make you change your mind?", state: next },
      ];
      const requests: { state?: unknown; seen: string[]; message: string }[] = [];
      t.mock.method(globalThis, "fetch", async (url: unknown, init: RequestInit) => {
        assert.match(new URL(String(url)).pathname, /\/application-assessment\/tutor$/);
        const body = JSON.parse(String(init.body));
        assert.deepEqual(body.assessment, feedback);
        assert.equal(body.answer, answer);
        assert.equal(body.releaseId, releaseId);
        assert.equal(body.dialogueVersion, "socratic.v2");
        const reply = replies[requests.length];
        assert.ok(reply);
        requests.push(body);
        return Response.json({ data: { ...reply, status: "active" } });
      });
      const send = (action: string, version: number, message = "", eventId = randomUUID()) =>
        applicationTutor(user.id, course, lesson, { evaluationId, action, message, version, eventId, locale: "en-GB" }, randomUUID());
      const check = async (visible: Awaited<ReturnType<typeof send>>, expected: unknown, seen: string[]) => {
        const saved = await repository.readTutorSession(user.id, course, key) as Parameters<typeof publicTutor>[0];
        assert.deepEqual(saved.tutorSession.seen, seen);
        assert.deepEqual(saved.tutorSession.turns.at(-1)?.state, expected);
        assert.deepEqual(publicTutor(saved), visible);
        assert.deepEqual(await send("start", 0), visible);
        assert.deepEqual(await repository.readTutorSession(user.id, course, lesson), original);
        assert.deepEqual(await repository.listLessonAssessments(user.id, course), [original]);
      };
      const initial = await send("start", 0);
      await check(initial, opening, []);
      const hint = await send("send", initial.version, helped.firstAttempt);
      await check(hint, helped, ["task"]);
      const alternate = await send("regenerate", hint.version);
      await check(alternate, { ...helped, hint: revised }, ["task"]);
      const explained = await send("send", alternate.version, "I still need help.");
      assert.deepEqual(requests.at(-1)?.state, { ...helped, hint: revised });
      await check(explained, next, ["task"]);
      const failed = await send("send", explained.version, "I would compare the results.");
      await check(failed, { ...next, retryable: true }, ["task"]);
      const retry = randomUUID();
      const recovered = await send("retry", failed.version, "", retry);
      assert.deepEqual(await send("retry", failed.version, "", retry), recovered);
      assert.equal(requests.at(-1)?.message, failed.turns.at(-1)?.message);
      assert.deepEqual(requests.at(-1)?.state, next);
      await check(recovered, next, ["task"]);
      await check(await send("undo", recovered.version), next, ["task"]);
      assert.deepEqual(requests.map(request => request.seen), [[], [], ["task"], ["task"], ["task"], ["task"]]);
    } finally {
      t.mock.restoreAll();
      await restore();
    }
  });
}
