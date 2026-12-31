import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";

test("persisted application evaluates, retries, renders five regions and restores LaTeX in both locales", async () => {
  const bundle=await build({stdin:{contents:`import React from 'react';import{createRoot}from'react-dom/client';import{PersistedAssessmentDialog}from'./components/portal/PersistedAssessmentDialog';const root=createRoot(document.getElementById('root'));let key=0;window.mount=locale=>root.render(<PersistedAssessmentDialog key={++key} locale={locale} courseId="course" lessonId="lesson" lessonNumber="01" kind="application" onExit={()=>{}}/>);`,loader:"tsx",resolveDir:process.cwd()},bundle:true,write:false,outfile:"test.js",platform:"browser",jsx:"automatic",loader:{".css":"local-css",".woff2":"dataurl"},plugins:[{name:"image",setup(b){b.onResolve({filter:/^mathlive$/},()=>({path:"http://assessment.test/mathlive.mjs",external:true}));b.onResolve({filter:/^next\/image$/},()=>({path:"image",namespace:"mock"}));b.onLoad({filter:/.*/,namespace:"mock"},()=>({contents:"export default function Image(){return null}",loader:"tsx"}));}}]});
  const browser=await chromium.launch();await mkdir("test-results/application-assessment",{recursive:true});
  try {for(const locale of ["en-GB","zh-CN"] as const){
    const copy=getMessages(locale),page=await browser.newPage({viewport:{width:1440,height:1024}});
    const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
    let record:any={version:1,attempt:{kind:"application",answer:String.raw`\frac{2}{3}`,phase:"answer"}},failed=true,calls=0,writes=0,knowledgeUnavailable=false,conflictOnce=false,evaluationFailsAfterSave=false;
    let legacyLimit = false, longChat=false, pendingCheck=false;
    const draftWrites: {expectedVersion:number;clientEventId:string}[]=[];
    const tutorEventIds: string[] = [];
    await page.route("http://assessment.test/**",async route=>{
      const url=new URL(route.request().url());
      if(url.pathname==="/mathlive.mjs")return route.fulfill({contentType:"application/javascript",body:await readFile("node_modules/mathlive/mathlive.min.mjs","utf8")});
      if(url.pathname==="/editor.js")return route.fulfill({contentType:"application/javascript",body:bundle.outputFiles.find(file=>file.path.endsWith("js"))!.text});
      if(url.pathname.startsWith('/fonts/'))return route.fulfill({body:await readFile('node_modules/katex/dist'+url.pathname),contentType:'font/woff2'});
      if(!url.pathname.startsWith("/api/"))return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
      if(url.pathname.endsWith("/knowledge")&&knowledgeUnavailable)return route.abort();
      if(url.pathname.endsWith("/knowledge"))return route.fulfill({json:{ok:true,data:null}});
      if (route.request().method() === "GET" && url.pathname.endsWith("/tutor")) {
        assert.equal(url.searchParams.get("eventId"), tutorEventIds[1]);
        return route.fulfill({ json: { ok: true, recorded: false, data: {
          version: 1, finished: false, turns: [{ message: "", text: "What was your first step?" }],
        } } });
      }
      if(route.request().method()==="GET")return route.fulfill({json:{ok:true,data:record,definition:{knowledge:[],application:{id:"question",paragraphs:["Question"],reference:["MUST NOT DISPLAY PORTAL REFERENCE"]}}}});
      const body=route.request().postDataJSON();
      if(url.pathname.endsWith("/tutor")) {
        tutorEventIds.push(body.eventId);
        if (pendingCheck) {
          assert.ok(["start","retry"].includes(body.action));
          if(body.action==="retry"){
            assert.equal(body.version,2);
            assert.equal(body.message,"");
            pendingCheck=false;
          }
          return route.fulfill({json:{ok:true,data:{version:pendingCheck?2:3,finished:false,retryable:pendingCheck,
            turns:[{message:"",text:"What method did you use?"},{message:"My method",text:pendingCheck?"Saved for retry.":"Show your working."}]}}});
        }
        return route.fulfill({json:{ok:true,data:{
          version:body.version+1,finished:longChat,turns:[{message:"",text:"What was your first step?"},
            ...(longChat ? Array.from({length:15},(_,i)=>({message:"Step "+i,text:"What follows from that condition?"})) : []),
            ...(body.action==="send"?[{message:body.message,text:"Which condition applies?"}]:[])]
        }}});
      }
      if(url.pathname.endsWith("/evaluate")){
        if(body.clientEventId==="legacy-event"){
          calls++;
          assert.equal(body.background,true);
          assert.deepEqual(body.displayedQuestion,["Original question"]);
          record={...record,version:record.version+1,attempt:{...body.attempt,phase:"evaluating"},
            evaluation:{...record.evaluation,status:"pending",progress:{stage:"queued",dimensions:[],rows:[]}}};
          return route.fulfill({status:202,json:{ok:true,data:record}});
        }
        calls++;if(failed){failed=false;return route.fulfill({status:503,json:{ok:false,requestId:"84969580-8001-4bf4-af59-5eb24c737869",showRequestReference:true}});}
        if (legacyLimit) {
          record = { ...record, version: body.expectedVersion + 1, attempt: body.attempt, evaluation: undefined };
          return route.fulfill({ status: 422, json: { ok: false, code: "ASSESSMENT_EVALUATION_LIMIT" } });
        }
        if (evaluationFailsAfterSave) {
          record = { ...record, version: (record?.version || 0) + 2, attempt: body.attempt, evaluation: {
            status: "failed", id: "evaluation", eventId: body.clientEventId, startedAt: new Date().toISOString(), failureReason: "invalidFeedback",
          } };
          return route.fulfill({status:503,json:{ok:false,reason:"invalidFeedback",requestId:"84969580-8001-4bf4-af59-5eb24c737869"}});
        }
        record={...record,version:(record?.version||0)+2,attempt:{...body.attempt,phase:"submitted"},evaluation:{status:"done",result:{evaluationId:"fixture",status:"evaluated",yourAnswer:body.attempt.answer,releaseId:"existing",referenceAnswer:{status:"available",contentMarkdown:"Reference $x^2$\n\nThe next paragraph explains the model and remains clearly separated from the preceding paragraph, including when it wraps on a narrow screen.\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\nFinal paragraph after the table.",sourceTitle:"Existing Q&A"},feedback:{schemaVersion:"application_feedback.v2",overallBand:"developing",whatYouDidWell:["Confirmed step $x^2$."],areasToImprove:["Explain the next step."],needsReview:false,reviewReason:null}}}};
      }else{
        draftWrites.push(body);
        if(conflictOnce){conflictOnce=false;return route.fulfill({status:409,json:{ok:false,code:"ASSESSMENT_CONFLICT"}});}
        writes++;record={...record,version:body.expectedVersion+1,attempt:body.attempt,completedAt:null,evaluation:undefined};
      }
      return route.fulfill({json:{ok:true,data:record}});
    });
    await page.goto("http://assessment.test/");
    await page.addStyleTag({content:await readFile("app/styles.css","utf8")});
    await page.addStyleTag({content:await readFile("node_modules/katex/dist/katex.min.css","utf8")});
    await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith("css"))!.text});
    await page.addScriptTag({url:"http://assessment.test/editor.js"});
    const mount=()=>page.evaluate(locale=>(window as unknown as {mount:(locale:string)=>void}).mount(locale),locale);
    await mount();
    await page.locator('.tiptap [data-type="block-math"] .katex').waitFor();
    assert.equal(await page.getByRole("switch",{name:copy.assessmentEditor.sourceMode,exact:true}).count(),1,"existing bare LaTeX opens visually");
    assert.equal(record.attempt.answer,String.raw`\frac{2}{3}`);
    assert.equal(writes,0,"opening a visual formula does not save a migration");
    await page.getByRole("textbox").fill("");
    await page.getByRole("textbox").evaluate(el=>{
      const clipboard=new DataTransfer();clipboard.setData("text/plain",String.raw`Result: \(x^2\).`);
      el.dispatchEvent(new ClipboardEvent("paste",{clipboardData:clipboard,bubbles:true,cancelable:true}));
    });
    await page.locator('.tiptap [data-type="inline-math"] .katex').waitFor();
    await page.getByRole("textbox").fill("Visual answer: ");
    await page.getByRole("button",{name:copy.applicationAssessment.formula,exact:true}).click();
    await page.locator("math-field").waitFor({timeout:3000});
    await page.getByRole("button",{name:"a/b",exact:true}).click();
    assert.ok((await page.locator("math-field").evaluate((el:any)=>el.value)).includes("frac"),"template creates an editable fraction");
    await page.getByRole("button",{name:copy.assessmentEditor.mathKeyboard,exact:true}).click();
    await page.waitForTimeout(400);await page.screenshot({path:`test-results/application-assessment/${locale}-formula-editor.png`});
    await page.locator("summary").filter({hasText:"LaTeX"}).click();
    await page.getByLabel("LaTeX",{exact:true}).fill("\\frac{2}{3}");
    await page.getByRole("button",{name:locale === "zh-CN" ? "应用" : "Apply",exact:true}).click();
    await page.locator(".tiptap .katex").first().waitFor({timeout:3000});
    for (let reopen=0;reopen<3;reopen++) {
      await page.locator('.tiptap [data-type="inline-math"]').click();
      await page.locator("math-field").waitFor({timeout:3000});
      assert.equal(await page.locator("math-field").evaluate((el:any)=>el.value),"\\frac{2}{3}","editing an existing formula restores its value after the module is cached");
      await page.getByRole("button",{name:copy.assessmentEditor.mathKeyboard,exact:true}).click();
      assert.equal(await page.evaluate(()=>window.mathVirtualKeyboard.visible),true);
      await page.locator("math-field").focus();
      if (reopen === 2) await page.getByRole("dialog",{name:copy.assessmentEditor.insertEquation,exact:true}).evaluate(el=>el.dispatchEvent(new Event("cancel",{cancelable:true})));
      else await page.keyboard.press("Escape");
      await page.getByRole("dialog",{name:copy.assessmentEditor.insertEquation,exact:true}).waitFor({state:"detached",timeout:3000});
      assert.equal(await page.getByRole("dialog").count(),1,"Escape closes only the equation dialog");
      await page.waitForTimeout(250);
      assert.equal(await page.evaluate(()=>window.mathVirtualKeyboard.visible),false,"Escape leaves no keyboard on the page");
      assert.equal(await page.evaluate(()=>window.mathVirtualKeyboard.container===document.body),true);
    }
    await page.getByRole("button",{name:copy.applicationAssessment.formula,exact:true}).click();
    await page.locator("summary").filter({hasText:"LaTeX"}).click();
    await page.getByLabel("LaTeX",{exact:true}).fill("x^2");
    await page.getByRole("checkbox",{name:copy.assessmentEditor.separateLine}).check();
    await page.setViewportSize({width:390,height:844});
    const equationDialog=page.getByRole("dialog",{name:copy.assessmentEditor.insertEquation,exact:true});
    assert.equal(await equationDialog.evaluate(el=>el.scrollWidth>el.clientWidth),false,"mobile formula dialog fits its viewport");
    await page.screenshot({path:`test-results/application-assessment/${locale}-formula-mobile.png`});
    await page.getByRole("button",{name:copy.assessmentEditor.apply,exact:true}).click();
    await page.locator('.tiptap [data-type="block-math"] .katex').waitFor();
    await page.setViewportSize({width:1440,height:1024});

    await page.getByRole("switch",{name:copy.assessmentEditor.sourceMode,exact:true}).click();const input=page.getByRole("textbox");await input.waitFor();
    await input.fill("x^2");await input.evaluate((field:HTMLTextAreaElement)=>{field.focus();field.select();});
    await page.getByRole("button",{name:copy.applicationAssessment.formula,exact:true}).click();
    await page.locator("summary").filter({hasText:"LaTeX"}).click();await page.getByLabel("LaTeX",{exact:true}).fill("x^2");await page.getByRole("button",{name:locale === "zh-CN" ? "应用" : "Apply",exact:true}).click();
    assert.equal(await input.inputValue(),String.raw`\(x^2\)`);
    const answer=String.raw`My result: \(x^2\).`;
    await input.fill(answer);await page.getByRole("switch",{name:copy.assessmentEditor.sourceMode,exact:true}).click();
    assert.ok(await page.locator(".tiptap .katex").count());
    await page.getByRole("switch",{name:copy.assessmentEditor.sourceMode,exact:true}).click();assert.equal(await input.inputValue(),answer);
    const writesBeforeDebounce=writes;await page.waitForTimeout(1000);assert.equal(writes,writesBeforeDebounce,"autosave waits for three seconds of inactivity");
    await page.waitForTimeout(2200);assert.equal(record.attempt.answer,answer);
    const submit=page.getByRole("button",{name:copy.applicationTest.submit,exact:true});
    await submit.click();await page.getByRole("button",{name:copy.assessmentFlow.cancel,exact:true}).waitFor();assert.equal(await page.getByRole("button",{name:copy.assessmentFlow.cancel,exact:true}).evaluate(el=>el===document.activeElement),true);await page.screenshot({path:`test-results/application-assessment/${locale}-confirm.png`});assert.equal(calls,0);await page.getByRole("button",{name:copy.assessmentFlow.cancel,exact:true}).click();assert.equal(calls,0);assert.equal(await input.inputValue(),answer);
    await submit.click();await page.getByRole("button",{name:copy.assessmentFlow.confirm,exact:true}).click();await page.getByRole("alert").waitFor({timeout:3000});assert.equal(await input.inputValue(),answer);
    assert.equal((await page.getByRole("alert").textContent())?.trim(),copy.assessmentFlow.submissionError);
    await page.getByText("84969580-8001-4bf4-af59-5eb24c737869", { exact: true }).waitFor();
    await input.fill(answer+" Revised");assert.equal(await page.getByRole("alert").count(),0);
    await page.getByText(copy.assessmentFlow.dirty,{exact:true}).waitFor();await input.fill(answer);
    await submit.click();await page.getByRole("button",{name:copy.assessmentFlow.confirm,exact:true}).click();await page.getByRole("heading",{name:copy.applicationTest.feedback,exact:true}).waitFor();
    assert.equal(calls,2);assert.equal(await page.getByText(copy.applicationAssessment.developing,{exact:true}).count(),1);
    assert.equal(await page.getByText("MUST NOT DISPLAY PORTAL REFERENCE").count(),0);
    assert.ok(await page.locator(".katex").count()>=3);assert.equal(await page.locator("table").count(),1);
    const tutor=page.getByRole("region",{name:copy.learning.tutor,exact:true});
    await tutor.getByRole("heading",{name:copy.learning.tutor,exact:true}).waitFor();
    const tutorHeight=()=>tutor.evaluate(el=>Math.round(el.getBoundingClientRect().height));
    await tutor.getByText("What was your first step?").waitFor();
    const reply=tutor.getByRole("textbox");
    // Playwright route.fulfill buffers the entire response. Hold the two chunks independently in the page.
    await page.evaluate(()=>{
      const original=window.fetch;
      let attempts=0;
      window.fetch=async (url,init)=>{
        const response=await original(url,init);
        if(!String(url).endsWith("/tutor") || JSON.parse(String(init?.body)).action!=="send")return response;
        if(new Headers(init?.headers).get("Accept")!=="application/x-ndjson")throw new Error("stream not requested");
        const {data}=await response.json();
        const encoder=new TextEncoder();
        const interrupted=++attempts===1;
        return new Response(new ReadableStream({start(controller){
          controller.enqueue(encoder.encode(JSON.stringify({delta:"Which condition"})+"\n"));
          window.addEventListener("finish-turn",()=>{
            if(!interrupted){
              controller.enqueue(encoder.encode(JSON.stringify({delta:" applies?"})+"\n"+JSON.stringify({done:true,data})+"\n"));
            }
            controller.close();
          },{once:true});
        }}),{headers:{"Content-Type":"application/x-ndjson"}});
      };
    });
    await reply.fill("My reasoning");
    await reply.press("Enter");
    await tutor.getByText("My reasoning",{exact:true}).waitFor({timeout:3000});
    assert.equal(await reply.inputValue(),"");
    await tutor.getByText("Which condition",{exact:true}).waitFor({timeout:3000});
    await reply.fill("Next draft");
    await reply.press("Enter");
    assert.equal(tutorEventIds.length,2);
    await page.evaluate(()=>window.dispatchEvent(new Event("finish-turn")));
    await tutor.getByRole("alert").getByRole("button").click({timeout:3000});
    await tutor.getByText("Which condition",{exact:true}).waitFor({timeout:3000});
    assert.equal(tutorEventIds[1],tutorEventIds[2]);
    await page.evaluate(()=>window.dispatchEvent(new Event("finish-turn")));
    await tutor.getByText("Which condition applies?").waitFor();
    assert.equal(await reply.inputValue(),"Next draft");
    assert.equal(await tutor.getByText("My reasoning",{exact:true}).count(),1);
    await reply.fill("");
    assert.equal(await tutor.locator(".tutor-message.user p").evaluate(el=>getComputedStyle(el).color),"rgb(255, 255, 255)");
    await tutor.getByRole("button",{name:locale==="zh-CN"?"撤回":"Undo"}).click();
    await tutor.getByText("Which condition applies?").waitFor({state:"detached"});
    assert.equal(await reply.inputValue(),"My reasoning");
    assert.equal(new Set(tutorEventIds).size, 3, "start, send and undo use distinct event IDs on HTTP");
    for (const id of tutorEventIds) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    const assertReferenceSpacing = async () => {
      const details=page.locator('section[class*="reference"] details');
      assert.equal(await details.evaluate((el:HTMLDetailsElement)=>el.open),false);
      await details.locator("summary").click();
      assert.equal(await details.getByText("Final paragraph after the table.", { exact: true }).isVisible(), true, "show the reference from the evaluation result");
      const paragraphs=page.locator('section[class*="reference"] .tutor-answer > p');
      const layout=await paragraphs.evaluateAll(elements=>elements.map(element=>({top:element.getBoundingClientRect().top,bottom:element.getBoundingClientRect().bottom,margin:getComputedStyle(element).marginBottom,lineHeight:getComputedStyle(element).lineHeight})));
      assert.equal(layout.length,3);
      assert.equal(layout[0].margin,"14px");assert.equal(layout[0].lineHeight,"25.5px");
      assert.ok(layout[1].top-layout[0].bottom>=13.9,"reference paragraphs retain a visible gap without overlap");
      assert.equal(layout[2].margin,"0px","the last paragraph adds no trailing gap");
    };
    await assertReferenceSpacing();
    await page.screenshot({path:`test-results/application-assessment/${locale}-desktop.png`});
    await mount();await page.getByRole("heading",{name:copy.applicationTest.feedback,exact:true}).waitFor();assert.equal(calls,2,"reopening never re-evaluates");
    const oldFeedback=record.evaluation.result.feedback;
    const report=copy.applicationAssessment.report;
    const table=page.getByRole("table",{name:report.title});
    for (const schemaVersion of ["application_feedback.v3","application_feedback.v4"]){
      const original=record.evaluation.result.yourAnswer;
      record.evaluation.result.feedback={...oldFeedback,schemaVersion,diagnosis:schemaVersion.endsWith("4")?"Check your assumptions.":undefined,
        dimensions:["Payoffs","Stability"].map((name,i)=>({name,key:"d"+i,result:"incorrect",process:"unknown",evidence:original,reason:"Missing "+name}))};
      await Promise.all([page.waitForRequest(request=>request.url().endsWith("/tutor"),{timeout:5000}),mount()]);
      await table.waitFor({timeout:5000});
      await tutor.locator(".tutor-avatar-ai").first().waitFor({timeout:5000});
      assert.equal(await table.getByRole("columnheader").count(),3);
      assert.equal(await table.getByRole("rowheader").count(),2);
      assert.equal((await table.innerText()).includes("My result"),false);
      assert.equal(await page.getByText(report.diagnosis,{exact:true}).count(),1);
      assert.equal(await page.getByText(copy.applicationTest.improvement,{exact:true}).count(),0);
      assert.equal(await tutor.locator(".tutor-composer textarea").isEnabled(),true);
      await tutor.locator(".tutor-message-actions summary").waitFor({timeout:3000});
      assert.equal(await tutor.locator(".tutor-message-actions summary").count(),1);
      assert.equal(await tutorHeight(),Math.round(1024*550/900));
      await reply.fill("Still thinking");
      await page.locator('section[class*="reference"] summary').click();
      assert.equal(await reply.inputValue(),"Still thinking");
      if(schemaVersion.endsWith("4")){
        await page.getByText("Check your assumptions.").waitFor({timeout:3000});
        await page.screenshot({path:`test-results/application-assessment/${locale}-report.png`});
      }
    }
    pendingCheck=true;
    await mount();
    await tutor.getByText("Saved for retry.").waitFor({timeout:5000});
    assert.equal(await tutor.getByRole("button",{name:report.regenerate}).count(),0);
    await page.screenshot({path:`test-results/application-assessment/${locale}-tutor-retry.png`});
    await tutor.getByRole("button",{name:report.retry,exact:true}).click({timeout:3000});
    await tutor.getByText("Show your working.").waitFor({timeout:5000});
    assert.equal(await tutor.getByText("My method",{exact:true}).count(),1);
    assert.equal(await tutor.getByRole("button",{name:report.retry,exact:true}).count(),0);
    longChat=true;
    await mount();
    await tutor.getByText("Step 14",{exact:true}).waitFor({timeout:5000});
    await tutor.getByText(report.complete, {exact:true}).waitFor({timeout:3000});
    assert.equal(await reply.isEnabled(), true, "A10 original problem completion keeps discussion open");
    for(const [width,height,expected] of [[1440,900,550],[1440,720,440],[1920,1080,660],[901,900,550],[900,900,480],[681,600,420],[680,600,360],[390,500,325],[390,844,360]]){
      await page.setViewportSize({width,height});
      assert.equal(await tutorHeight(),expected,`AI tutor at ${width}x${height}`);
      assert.equal(await tutor.getByRole("log").evaluate(el=>el.scrollHeight>el.clientHeight),true);
      assert.equal(await tutor.evaluate(el=>el.scrollWidth>el.clientWidth),false);
      assert.equal(await tutor.evaluate(el=>el.querySelector("textarea")!.getBoundingClientRect().bottom<=el.getBoundingClientRect().bottom),true);
      assert.equal(await tutor.getByRole("button",{name:report.regenerate}).count(),1);
    }
    longChat=false;
    const originalRecord=record;
    const partialResult=record.evaluation.result;
    const partialRows=partialResult.feedback.dimensions;
    record={...record,version:record.version+1,attempt:{...record.attempt,phase:"evaluating"},evaluation:{
      id:partialResult.evaluationId,status:"pending",startedAt:new Date(Date.now()-95000).toISOString(),
      progress:{stage:"repairing",referenceAnswer:partialResult.referenceAnswer,
        dimensions:partialRows.map(({name,key}:{name:string;key:string})=>({name,key})),rows:partialRows.slice(0,1)}}};
    const openingCount=tutorEventIds.length;
    await mount();
    await page.getByText(report.repairing,{exact:true}).waitFor({timeout:4000});
    await page.getByText(report.waiting,{exact:true}).waitFor({timeout:4000});
    assert.equal(await page.getByRole("button",{name:copy.assessmentFlow.retryEvaluation}).count(),0);
    assert.equal(await reply.count(),0);
    assert.equal(tutorEventIds.length,openingCount);
    record={...originalRecord,version:record.version+1};
    await page.getByText("Check your assumptions.",{exact:true}).waitFor({timeout:6000});
    await reply.waitFor({timeout:5000});
    assert.equal(tutorEventIds.length,openingCount+1);
    await page.setViewportSize({width:1440,height:1024});
    record.evaluation.result.feedback=oldFeedback;
    for (const [oldBand, newBand] of [["strong","strong"],["mostly_good","developing"],["partial","developing"],["weak","needs_review"],["insufficient_evidence","needs_review"]] as const) {
      record.evaluation.result.feedback.schemaVersion="application_feedback.v1";
      record.evaluation.result.feedback.overallBand=oldBand;
      const historical=JSON.stringify(record);
      await mount();await page.getByText(copy.applicationAssessment[newBand],{exact:true}).waitFor();
      assert.equal(JSON.stringify(record),historical,"displaying an old grade never rewrites the saved evaluation");
      assert.equal(calls,2,"historical mapping never calls the evaluator again");
    }
    record.evaluation.result.feedback.schemaVersion="application_feedback.v2";
    record.evaluation.result.feedback.overallBand="developing";
    await mount();await page.getByText(copy.applicationAssessment.developing,{exact:true}).waitFor();
    await page.setViewportSize({width:390,height:844});assert.equal(await page.getByRole("dialog").evaluate(e=>e.scrollWidth>e.clientWidth),false);
    await assertReferenceSpacing();
    await page.screenshot({path:`test-results/application-assessment/${locale}-mobile.png`});
    await page.getByRole("button",{name:copy.applicationTest.retake,exact:true}).click();await page.getByRole("switch",{name:copy.assessmentEditor.sourceMode,exact:true}).click();await input.waitFor();assert.equal(await input.inputValue(),answer,"revision starts with the submitted answer");
    await input.fill("");
    assert.equal(await submit.isEnabled(), false);
    await input.fill("   ");
    assert.equal(await submit.isEnabled(), false);
    await input.fill("鹰");
    await page.getByText(copy.assessmentFlow.characterCount.replace("{count}", "1").replace("{limit}", (4000).toLocaleString(locale)), { exact: true }).waitFor();
    assert.equal(await submit.isEnabled(), true);
    await input.fill("The equilibrium is two-thirds hawks and one-third doves.");
    assert.equal(await submit.isEnabled(), true);
    const limit = (4000).toLocaleString(locale);
    const atLimit = "鹰".repeat(4000);
    const waitForLimitDraftSave = () => page.waitForResponse(response => {
      const request = response.request();
      return request.method() === "PUT" && new URL(request.url()).pathname.endsWith("/assessments/application")
        && request.postDataJSON().attempt?.answer === atLimit;
    }, { timeout: 10000 });
    const initialLimitSave = waitForLimitDraftSave();
    await input.fill(atLimit);
    await page.getByText(copy.assessmentFlow.characterCount.replace("{count}", limit).replace("{limit}", limit), { exact: true }).waitFor();
    assert.equal(await submit.isEnabled(), true);
    const toggle = page.getByRole("switch", { name: copy.assessmentEditor.sourceMode, exact: true });
    await toggle.click();
    const richText = page.locator(".tiptap");
    await richText.focus();
    await page.keyboard.press("Control+End");
    await richText.evaluate(el => {
      const clipboard = new DataTransfer();
      clipboard.setData("text/plain", "x");
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }));
    });
    await page.getByText(copy.assessmentEditor.answerExceedsTheLengthLimit, { exact: true }).waitFor();
    await toggle.click();
    assert.ok(await input.inputValue() === atLimit, "rejected paste preserves the existing source text");
    assert.equal((await initialLimitSave).ok(), true);
    await page.getByText(copy.assessmentFlow.draftSaved, { exact: true }).waitFor({ timeout: 7000 });
    assert.ok(record.attempt.answer === atLimit, "a draft of exactly 4,000 characters saves");

    const oldDraft = atLimit + "多余";
    record = { ...record, attempt: { kind: "application", answer: oldDraft, phase: "answer" }, evaluation: undefined };
    await mount();
    await page.getByText(copy.assessmentFlow.shortenAnswer.replace("{limit}", limit), { exact: true }).waitFor();
    assert.equal(await submit.isEnabled(), false);
    assert.ok(await richText.textContent() === oldDraft, "an existing oversized draft opens in full");
    await richText.fill(atLimit + "多");
    await page.getByText(copy.assessmentFlow.characterCount.replace("{count}", (4001).toLocaleString(locale)).replace("{limit}", limit), { exact: true }).waitFor({ timeout: 3000 });
    await toggle.click();
    assert.ok(await input.inputValue() === atLimit + "多", "editing preserves the portion still over the limit");
    assert.equal(await submit.isEnabled(), false);
    const shortenedDraftSave = waitForLimitDraftSave();
    await input.fill(atLimit);
    assert.ok(await input.inputValue() === atLimit, "an oversized draft can be shortened in source mode");
    assert.equal(await submit.isEnabled(), true);
    assert.equal((await shortenedDraftSave).ok(), true);
    await page.getByText(copy.assessmentFlow.draftSaved, { exact: true }).waitFor({ timeout: 7000 });
    assert.ok(record.attempt.answer === atLimit, "a shortened draft saves at the limit");
    legacyLimit = true;
    await submit.click();
    await page.getByRole("button", { name: copy.assessmentFlow.confirm, exact: true }).click();
    await page.getByRole("alert").filter({ hasText: copy.assessmentFlow.legacyEvaluationLimit.replace("{limit}", (2000).toLocaleString(locale)) }).waitFor();
    assert.equal(await input.inputValue(), atLimit, "the legacy evaluation limit keeps the full answer editable");
    assert.equal(await input.isEditable(), true);
    legacyLimit = false;
    record={...record,attempt:{kind:"application",answer:"Expired submission",phase:"evaluating"},evaluation:{id:"expired",eventId:"expired-event",status:"pending",startedAt:new Date(Date.now()-90001).toISOString()}};
    await mount();await page.locator('.tiptap[contenteditable="false"]').waitFor();
    assert.equal(await page.getByRole("button",{name:copy.assessmentFlow.retryEvaluation,exact:true}).count(),0);
    assert.ok(await page.getByRole("button",{name:copy.assessmentFlow.revise,exact:true}).isEnabled());
    const done = { ...record, version: record.version + 2, attempt: { kind: "application", answer, phase: "submitted" }, evaluation: { ...record.evaluation, status: "done", result: {
      evaluationId: "expired", status: "evaluated", yourAnswer: answer, releaseId: "existing",
      referenceAnswer: { status: "unavailable", contentMarkdown: null, sourceTitle: null },
      feedback: { schemaVersion: "application_feedback.v2", overallBand: "developing", whatYouDidWell: [], areasToImprove: [], needsReview: false, reviewReason: null },
    } } };
    record = { ...record, evaluation: { ...record.evaluation, startedAt: new Date().toISOString() } };
    knowledgeUnavailable = true;
    await mount();
    await page.locator('.tiptap[contenteditable="false"]').waitFor();
    const initialWriteCount = draftWrites.length;
    record = done;
    await page.getByRole("heading", { name: copy.applicationTest.feedback, exact: true }).waitFor({ timeout: 7000 });
    assert.equal(await reply.count(),0,"without a verified reference the tutor cannot ask grounded questions");

    knowledgeUnavailable = false;
    record = { version: 20, attempt: { kind: "application", answer: "Initial draft", phase: "answer" } };
    await mount();
    const editor = page.getByRole("textbox");
    await editor.fill("Keep these local edits");
    assert.equal(draftWrites.length, initialWriteCount, "closing a polled result must not save the previous answer as a draft");
    const longDraft = Array.from({ length: 22 }, (_, index) =>
      `Saved draft paragraph ${index + 1}. This version records the assumptions and the result.`
    ).join("\n\n");
    record = { version: 21, attempt: { kind: "application", answer: longDraft, phase: "answer" } };
    conflictOnce = true;
    await page.getByRole("button", { name: copy.assessmentFlow.keepLocalDraft }).waitFor({ timeout: 7000 });
    assert.equal(draftWrites.length, initialWriteCount + 1);
    assert.equal(draftWrites.at(-1)!.expectedVersion, 20);
    assert.equal(await editor.textContent(), "Keep these local edits");
    const previewButton = page.getByRole("button", { name: copy.assessmentFlow.showSavedDraft, exact: true });
    await previewButton.click();
    const preview = page.getByRole("dialog", { name: copy.assessmentFlow.savedDraftTitle, exact: true });
    const previewBody = preview.getByRole("region", { name: copy.assessmentFlow.savedDraftTitle, exact: true });
    await previewBody.waitFor();
    assert.equal(await previewBody.evaluate(body => body.scrollHeight > body.clientHeight), true);
    await previewBody.evaluate(body => { body.scrollTop = body.scrollHeight; });
    assert.ok(await previewBody.evaluate(body => body.scrollTop > 0));
    assert.ok(await previewBody.textContent().then(text => text?.includes("Saved draft paragraph 22.")));
    const closePreview = preview.getByRole("button", { name: copy.learning.close, exact: true });
    assert.equal(await closePreview.isVisible(), true);
    await previewBody.focus();
    await page.keyboard.press("Tab");
    assert.equal(await closePreview.evaluate(button => button === document.activeElement), true);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await previewBody.evaluate(body => body === document.activeElement), true);
    await page.screenshot({ path: `test-results/application-assessment/${locale}-saved-draft-mobile.png` });
    await page.keyboard.press("Escape");
    await preview.waitFor({ state: "hidden" });
    assert.equal(await previewButton.evaluate(button => button === document.activeElement), true);
    assert.equal(await editor.textContent(), "Keep these local edits", "previewing does not replace the draft");
    assert.equal(draftWrites.length, initialWriteCount + 1, "previewing does not save anything");
    await page.getByRole("button", { name: copy.assessmentFlow.keepLocalDraft }).click();
    await page.getByText(copy.assessmentFlow.draftSaved, { exact: true }).waitFor({ timeout: 7000 });
    assert.equal(record.attempt.answer, "Keep these local edits");
    assert.equal(draftWrites.at(-1)!.expectedVersion, 21);
    assert.notEqual(draftWrites.at(-1)!.clientEventId, draftWrites.at(-2)!.clientEventId);

    evaluationFailsAfterSave = true;
    const postsBeforeFailure = calls;
    await submit.click();
    await page.getByRole("button", { name: copy.assessmentFlow.confirm, exact: true }).click();
    const retryEvaluation = page.getByRole("button", {name: copy.assessmentFlow.retryEvaluation, exact: true});
    await page.getByRole("button",{name:copy.assessmentFlow.revise,exact:true}).waitFor();
    assert.equal(await retryEvaluation.count(), 0);
    assert.equal(await page.getByText("84969580-8001-4bf4-af59-5eb24c737869", { exact: true }).count(), 0, "the response ID is hidden without the server opt-in");
    assert.equal(await page.getByText(copy.assessmentFlow.answerSubmitted, { exact: true }).count(), 1);
    assert.equal(await page.getByRole("alert").count(), 1);
    const count = copy.assessmentFlow.characterCount.replace("{count}", String("Keep these local edits".length)).replace("{limit}", (4000).toLocaleString(locale));
    const counter = page.getByText(count, { exact: true });
    await counter.waitFor();
    assert.ok(await counter.evaluate(element => {
      const editor = element.closest('[class*="inputBox"]');
      return !editor?.querySelector('[role="alert"]') && Boolean(editor?.nextElementSibling?.querySelector('[role="alert"]'));
    }), "the error alert is outside the editor and its counter");
    await page.setViewportSize({ width: 1440, height: 1024 });
    await page.screenshot({ path: `test-results/application-assessment/${locale}-separate-feedback-notice.png` });
    await page.getByRole("alert").filter({ hasText: copy.assessmentFlow.evaluationFailures.invalidFeedback }).waitFor();
    await mount();
    await page.getByRole("alert").filter({ hasText: copy.assessmentFlow.evaluationFailures.invalidFeedback }).waitFor();
    await page.getByRole("button", { name: copy.assessmentFlow.clear, exact: true }).click();
    await page.getByRole("dialog", { name: copy.assessmentFlow.clearTitle }).getByRole("button", { name: copy.assessmentFlow.clearConfirm }).click();
    await page.getByText(copy.assessmentFlow.draftSaved, { exact: true }).waitFor({ timeout: 7000 });
    assert.equal(record.attempt.answer, "", "clearing a failed submission persists an empty draft");
    assert.equal(calls, postsBeforeFailure + 1, "clearing a draft does not resubmit the answer");
    assert.equal(await submit.isDisabled(), true);
    const beforeRecovery=calls;
    record={version:record.version+1,attempt:{kind:"application",answer:"50%",phase:"answer"},evaluation:{
      id:"recover-once",eventId:"legacy-event",releaseId:"original-release",questionParagraphs:["Original question"],
      locale,status:"failed",failureReason:"invalidFeedback",startedAt:new Date(0).toISOString()}};
    await mount();
    await page.getByText(report.queued,{exact:true}).waitFor({timeout:5000});
    await mount();
    await page.getByText(report.queued,{exact:true}).waitFor({timeout:5000});
    assert.equal(calls,beforeRecovery+1);
    record={...record,version:record.version+1,evaluation:{...record.evaluation,status:"failed",
      progress:{...record.evaluation.progress,stage:"unavailable"}}};
    await page.getByText("recover-once",{exact:true}).waitFor({timeout:6000});
    assert.equal(calls,beforeRecovery+1);
    assert.equal(await retryEvaluation.count(),0);
    assert.equal(await reply.count(),0);
    assert.deepEqual(errors,[]);await page.close();
  }}finally{await browser.close();}
});
