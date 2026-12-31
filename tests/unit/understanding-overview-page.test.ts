import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { getMessages } from '../../lib/i18n/messages';
import { isolate } from '../io/harness';
import { verifiedUser, readProductData, writeProductData, COURSE_ID, PREVIEW_LP, PRIVATE_LP } from './helpers/my-learning';

test('Understanding reads real API records, saves/resumes both tests, retries failures and isolates users in both locales', {timeout:120000}, async t=>{
  const originalCwd=process.cwd();
  const bundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {UnderstandingOverview} from './components/portal/UnderstandingOverview';import {LearningHeader} from './components/portal/LearningHeader';const root=createRoot(document.getElementById('root'));window.mount=(locale,data)=>root.render(<main className="portal-page portal-public-lesson-page"><LearningHeader locale={locale} courseHref={'/'+locale+'/portal/courses/${COURSE_ID}'}/><UnderstandingOverview ownerId={window.pageOwnerId} locale={locale} courseId="${COURSE_ID}" backHref={'/'+locale+'/account/learn/${COURSE_ID}'} data={data}/></main>);`,resolveDir:originalCwd,loader:'tsx'},bundle:true,write:false,outfile:'overview.js',platform:'browser',external:['/portal/*'],jsx:'automatic',loader:{'.css':'local-css', ".woff2": "dataurl"},plugins:[{name:'next',setup(b){b.onResolve({filter:/^next\/(image|link)$/},args=>({path:args.path,namespace:'mock'}));b.onLoad({filter:/.*/,namespace:'mock'},args=>({contents:args.path.endsWith('image')?"import React from 'react';export default function Image(props){return <img {...props}/>}":"import React from 'react';export default function Link({prefetch,...props}){return <a {...props}/>}",loader:'tsx',resolveDir:originalCwd}));}}]});
  await mkdir(path.join(originalCwd,'test-results/understanding-real'),{recursive:true});
  const {restore}=await isolate('lg-understanding-browser-');
  const store=await import('../../services/productStore');
  let evaluations=0, failNextEvaluation=false;
  const {dueAssessments}=await import('../../repositories/lessonAssessmentRepository');
  const {runAssessmentJob}=await import('../../services/applicationAssessmentWorker');
  const tutorRoute=await import('../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/tutor/route');
  const runStep=async()=>{
    const due=await dueAssessments(new Date().toISOString());
    assert.equal(due.length,1);
    await runAssessmentJob(due[0]);
  };
  process.env.KS_TUTOR_BASE_URL='https://ks.example.test';process.env.KS_TUTOR_API_KEY='test';
  t.mock.method(globalThis,'fetch',async(_url:unknown,init:RequestInit)=>{
    if(init.method==='GET')return Response.json({data:{releaseId:'existing-live'}});
    const input=JSON.parse(String(init.body));
    if(String(_url).includes('/tutor/stream')){
      assert.equal(input.dialogueVersion,'socratic.v2');
      const data={status:'active',text:'Which detail supports your answer?',state:{key:'basis',question:input.question,prompted:false,completed:[],returns:[],session:{version:2}}};
      return new Response(JSON.stringify({done:true,data})+'\n',{headers:{'content-type':'application/x-ndjson'}});
    }
    const dimensions=[{key:'d1',name:'Reasoning'}];
    const meta={evaluationId:input.evaluationId,releaseId:input.releaseId,attemptId:input.attemptId,dimensions,
      referenceAnswer:{status:'available',contentMarkdown:'Published course reference',sourceTitle:'Application Assessment'}};
    if(!input.attempt)return Response.json({data:{...meta,accepted:[],errors:[]}});
    evaluations++;
    if(failNextEvaluation){failNextEvaluation=false;return Response.json({data:{...meta,accepted:[],stop:true,errors:['invalid_feedback']}});}
    const accepted=dimensions.map(row=>({...row,result:'correct',process:'correct',reason:'Supported by the course.',evidence:input.answer}));
    return Response.json({data:{...meta,accepted,errors:[],feedback:{schemaVersion:'application_feedback.v4',diagnosis:'Fixture feedback.',dimensions:accepted,overallBand:'strong',whatYouDidWell:[],areasToImprove:[],needsReview:false,reviewReason:null}}});
  });
  const evaluationRoute=await import('../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/application/evaluate/route');
  await writeProductData(await store.ensureProductData());
  const catalogue=await readProductData();catalogue.courses.find((course: import("../../services/productStore").ProductCourse)=>course.id===COURSE_ID).sections.push({id:'extra-section',title:'Further lessons',lessons:[3,4,5].map(number=>({id:`lesson-${number}`,title:`Actual Lesson ${number}`,body:'Reading',durationMinutes:1,isPublic:false}))});await writeProductData(catalogue);
  const routes=await import('../../app/api/courses/[courseId]/lessons/[lessonId]/assessments/[kind]/route');
  const overview=await import('../../app/api/courses/[courseId]/understanding/route');
  let failNextWrite=false, failNextRead=false, holdNextRead=false;let releaseRead:()=>void=()=>{};
  const server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url!,'http://localhost');let response:Response;
      if(url.pathname.startsWith('/api/')){
        const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
        const request=new Request(url,{method:req.method,headers:new Headers(req.headers as Record<string,string>),...(['PUT','POST'].includes(req.method||'')?{body:Buffer.concat(chunks).toString()}: {})});
        const match=url.pathname.match(/^\/api\/courses\/([^/]+)\/lessons\/([^/]+)\/assessments\/([^/]+)$/);
        const evaluationMatch=url.pathname.match(/^\/api\/courses\/([^/]+)\/lessons\/([^/]+)\/assessments\/application\/evaluate$/);
        if(evaluationMatch)response=await evaluationRoute.POST(request,{params:Promise.resolve({courseId:decodeURIComponent(evaluationMatch[1]),lessonId:decodeURIComponent(evaluationMatch[2])})});
        else if(url.pathname.endsWith('/application/tutor'))response=await tutorRoute.POST(request,{params:Promise.resolve({courseId:COURSE_ID,lessonId:PREVIEW_LP})});
        else if(url.pathname==='/api/ai-tutor/feedback')response=Response.json({enabled:false});
        else if(match){
          if(req.method==='GET'&&holdNextRead){holdNextRead=false;await new Promise<void>(resolve=>{releaseRead=resolve;});}
          if(req.method==='GET'&&failNextRead){failNextRead=false;response=Response.json({ok:false},{status:503});}
          else if(req.method==='PUT'&&failNextWrite){failNextWrite=false;response=Response.json({ok:false},{status:503});}
          else response=await routes[req.method==='PUT'?'PUT':'GET'](request,{params:Promise.resolve({courseId:decodeURIComponent(match[1]),lessonId:decodeURIComponent(match[2]),kind:match[3]})});
        }else response=await overview.GET(request,{params:Promise.resolve({courseId:COURSE_ID})});
        res.writeHead(response.status,Object.fromEntries(response.headers));res.end(await response.text());return;
      }
      if(url.pathname==='/bundle.js'){res.setHeader('content-type','text/javascript');res.end(bundle.outputFiles.find(f=>f.path.endsWith('js'))!.text);return;}
      const font=url.pathname.match(/^\/font-(400|500|600|700)\.woff2$/);
      if(font){res.setHeader('content-type','font/woff2');res.end(await readFile(path.join(originalCwd,`node_modules/@fontsource/inter/files/inter-latin-${font[1]}-normal.woff2`)));return;}
      if(url.pathname==='/shared.css'){res.setHeader('content-type','text/css');res.end((await Promise.all(['app/styles.css','app/portal-design.css','components/portal/lesson-authoring.css'].map(file=>readFile(path.join(originalCwd,file),'utf8')))).join('\n'));return;}
      if(url.pathname==='/bundle.css'){res.setHeader('content-type','text/css');res.end(bundle.outputFiles.find(f=>f.path.endsWith('css'))!.text);return;}
      if(url.pathname.startsWith('/portal/')){res.setHeader('content-type',url.pathname.endsWith('.png')?'image/png':'image/svg+xml');res.end(await readFile(path.join(originalCwd,'public',url.pathname)));return;}
      const locale=url.pathname.includes('zh-CN')?'zh-CN':'en-GB';
      res.setHeader('content-type','text/html');res.end(`<!doctype html><html><head><meta charset="utf-8"><style>${[400,500,600,700].map(weight=>`@font-face{font-family:Inter;src:url('/font-${weight}.woff2');font-weight:${weight}}`).join('')}body{margin:0}*{box-sizing:border-box}</style><link rel="stylesheet" href="/shared.css"><link rel="stylesheet" href="/bundle.css"></head><body><div id="root"></div><script src="/bundle.js"></script><script>fetch('/api/courses/${COURSE_ID}/understanding').then(r=>r.json()).then(r=>window.mount('${locale}',r.data));</script></body></html>`);
    }catch{res.statusCode=500;res.end('Test server failure');}
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  const browser=await chromium.launch();
  try{for(const locale of ['en-GB','zh-CN'] as const){
    const labels=getMessages(locale).understandingOverview, copy=getMessages(locale).knowledgeTest, records=getMessages(locale).assessmentRecords;
    const user=await verifiedUser(store,`browser-${locale.toLowerCase()}@example.test`,'Actual Learner');
    const {quote}=await store.createQuote(user.id,'everything-pc-6');await store.completeDemoCheckout(user.id,quote.id);
    const session=await store.createSession(user.id), context=await browser.newContext({viewport:{width:1440,height:1200}});
    await context.addCookies([{name:'learning_guide_session',value:session.token,url:base}]);
    await context.addInitScript(id => Object.assign(window, { pageOwnerId: id }), user.id);
    const page=await context.newPage();await page.goto(base+'/'+locale+'?lessonId=entry&from=preview#overview');
    const lesson=page.locator(`section[data-lesson-id="${PREVIEW_LP}"]`), knowledge=lesson.locator('[data-assessment-kind="knowledge"]'), application=lesson.locator('[data-assessment-kind="application"]');
    await knowledge.waitFor();assert.equal(await knowledge.getByText(records.notStarted,{exact:true}).count(),1);
    assert.equal(await lesson.locator('button[aria-expanded]').getByText(labels.available,{exact:true}).count(),0);
    assert.equal(await page.getByText(labels.current,{exact:true}).count(),0, 'available lessons are not all labelled as the current lesson');
    assert.equal(await page.getByText(/Fluency Test|熟练度测试|Coming soon|即将推出/,{exact:true}).count(),0);
    assert.equal(await page.getByRole('heading',{name:labels.courseAssessment,exact:true}).count(),0);
    const back=page.getByRole('link',{name:labels.back,exact:true});
    assert.equal(await back.getAttribute('href'),`/${locale}/account/learn/${COURSE_ID}`);
    const backBox=(await back.boundingBox())!, headingBlock=(await page.locator('article > header > div').boundingBox())!;
    assert.ok(backBox.x+backBox.width<headingBlock.x,'return control is left of the heading');
    assert.ok(Math.abs(backBox.height-headingBlock.height)<=1,'return control matches title/description height');
    assert.equal(await back.textContent(),'','return control keeps the current icon-only presentation');
    assert.equal(await back.locator('svg').getAttribute('aria-hidden'),'true');
    assert.equal(await back.evaluate(element=>getComputedStyle(element).borderTopWidth),'1px');
    const returnIcon=(await back.locator('svg').boundingBox())!;
    assert.ok(Math.abs(returnIcon.x+returnIcon.width/2-(backBox.x+backBox.width/2))<=1,'return arrow is horizontally centred');
    assert.ok(Math.abs(returnIcon.y+returnIcon.height/2-(backBox.y+backBox.height/2))<=1,'return arrow is vertically centred');
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-simplified-header.png`)});
    const completedTests=async()=> (await (await context.request.get(base+`/api/courses/${COURSE_ID}/understanding`)).json()).data.completed;
    assert.equal(await page.getByRole('progressbar',{name:labels.progress,exact:true}).count(),0,'the current summary layout lists tests without a Study progress panel');
    const locked=page.locator('section[data-lesson-id="lesson-3"]');assert.equal(await locked.locator('[data-assessment-kind] button').count(),2);assert.equal(await locked.getByRole('button',{name:labels.start,exact:true}).count(),2);
    assert.equal((await context.request.get(base+`/api/courses/${COURSE_ID}/lessons/lesson-3/assessments/knowledge`)).status(),200);
    const header = page.locator('[data-learning-header]');
    assert.equal(await page.locator('nav, .portal-header, .portal-language').count(), 0);
    assert.deepEqual(await header.getByRole('link').allTextContents(), [getMessages(locale).readingNavigation.backToCourse, getMessages(locale).readingNavigation.myLearning]);
    assert.equal(await header.getByRole('link').last().getAttribute('href'), `/${locale}/account/my-learning`);
    const brand = header.locator('img[src="/portal/logo.png"]').locator('..');
    assert.equal(await brand.textContent(), getMessages(locale).brand);
    for(const width of [390,1440,1920,2560]){
      await page.setViewportSize({width,height:1200});
      assert.equal((await header.boundingBox())!.y, 0);
      const box = (await brand.boundingBox())!;
      assert.ok(Math.abs(box.x + box.width / 2 - width / 2) < 1);
    }
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-wide.png`),fullPage:true});
    await page.setViewportSize({width:1440,height:1200});
    const arrow=lesson.locator('button[aria-expanded] [aria-hidden="true"]');await arrow.locator('img').evaluate(e=>(e as HTMLImageElement).decode());
    assert.deepEqual(await arrow.locator('img').evaluate(e=>({width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height})),{width:11,height:7});
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-initial.png`),fullPage:true});
    holdNextRead=true;failNextRead=true;
    await knowledge.getByRole('button',{name:labels.start,exact:true}).click();
    const dialog=page.getByRole('dialog');await dialog.getByRole('heading',{name:records.loading,exact:true}).waitFor();
    assert.equal(await dialog.evaluate(e=>e.parentElement===document.body),true);
    assert.equal((await dialog.boundingBox())?.width,420);
    assert.equal((await dialog.boundingBox())?.x,510);
    assert.equal(await dialog.locator('.portal-dialog-spinner').evaluate(e=>(e as HTMLElement).offsetWidth),28);
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-loading.png`)});
    await page.setViewportSize({width:390,height:844});
    assert.equal((await dialog.boundingBox())?.width,358);
    assert.equal(await dialog.evaluate(e=>e.scrollWidth>e.clientWidth),false);
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-loading-mobile.png`)});
    releaseRead();await dialog.getByRole('alert').waitFor();
    assert.equal(await dialog.getByRole('alert').textContent(),records.loadError);
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-loading-error.png`)});
    await dialog.getByRole('button',{name:records.retry,exact:true}).click();await dialog.getByRole('textbox').waitFor();
    await page.setViewportSize({width:1440,height:1200});
    failNextWrite=true;await dialog.getByRole('textbox').fill('My persisted note');
    await dialog.getByRole('button',{name:copy.close,exact:true}).click();
    await dialog.getByRole('alert').waitFor();assert.equal(await dialog.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),'My persisted note');
    await dialog.getByRole('button',{name:records.retry,exact:true}).click();
    await dialog.getByRole('button',{name:copy.close,exact:true}).click();await dialog.waitFor({state:'detached'});
    await knowledge.getByRole('button',{name:labels.continue,exact:true}).click();await dialog.getByRole('textbox').waitFor();assert.equal(await dialog.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),'My persisted note');
    for(let i=0;i<6;i++){
      await dialog.getByRole('button',{name:copy.check,exact:true}).click();
      await dialog.getByRole('radio',{name:i%2?copy.wrong:copy.right,exact:true}).check();
      await dialog.getByRole('button',{name:i===5?copy.seeResults:copy.next,exact:true}).click();
      if(i===0){await dialog.getByRole('textbox').waitFor();await page.reload();await dialog.getByText('02/06',{exact:true}).waitFor();}
    }
    await dialog.getByRole('heading',{name:copy.result,exact:true}).waitFor();await dialog.getByText('50%',{exact:true}).waitFor();
    await dialog.getByRole('button',{name:copy.close,exact:true}).click();await dialog.waitFor({state:'detached'});
    await knowledge.getByRole('button',{name:labels.viewResult,exact:true}).waitFor();assert.equal(await knowledge.locator('[data-latest-result]').textContent(),'50%');assert.equal(await knowledge.getByText('100%',{exact:true}).count(),0);assert.equal(await completedTests(),1);
    await knowledge.getByRole('button',{name:labels.viewResult,exact:true}).click();await dialog.getByRole('button',{name:getMessages(locale).applicationTest.retake,exact:true}).waitFor();assert.equal(await dialog.locator('footer button').count(),1);
    const retakeBox=(await dialog.locator('footer button').boundingBox())!,dialogBox=(await dialog.boundingBox())!;assert.ok(retakeBox.x>dialogBox.x+dialogBox.width/2,'Retake is at the right of the result footer');
    await dialog.getByRole('button',{name:getMessages(locale).applicationTest.retake,exact:true}).click();await dialog.getByText('01/06',{exact:true}).waitFor();assert.equal(await dialog.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),'');
    await dialog.getByRole('button',{name:copy.close,exact:true}).click();await dialog.waitFor({state:'detached'});await page.reload();await knowledge.getByRole('button',{name:labels.continue,exact:true}).waitFor();assert.equal(await knowledge.locator('[data-latest-result]').textContent(),'50%');assert.equal(await completedTests(),1);
    await knowledge.getByRole('button',{name:labels.continue,exact:true}).click();await dialog.getByRole('textbox').waitFor();for(let i=0;i<6;i++){await dialog.getByRole('button',{name:copy.check,exact:true}).click();await dialog.getByRole('radio',{name:copy.wrong,exact:true}).check();await dialog.getByRole('button',{name:i===5?copy.seeResults:copy.next,exact:true}).click();}await dialog.getByRole('button',{name:copy.close,exact:true}).click();await dialog.waitFor({state:'detached'});await knowledge.getByRole('button',{name:labels.viewResult,exact:true}).waitFor();assert.equal(await knowledge.locator('[data-latest-result]').textContent(),'0%');
    await application.getByRole('button',{name:labels.start,exact:true}).click();await dialog.getByRole('textbox').fill('Actual application draft');
    const {applicationTest:app,assessmentFlow:flow}=getMessages(locale);
    await dialog.getByText(flow.draftSaved,{exact:true}).waitFor();
    const activeUrl=new URL(page.url());
    assert.equal(activeUrl.searchParams.get('assessment'),'application');
    assert.equal(activeUrl.searchParams.get('assessmentLessonId'),PREVIEW_LP);
    assert.equal(activeUrl.searchParams.get('lessonId'),'entry');
    assert.equal(activeUrl.searchParams.get('from'),'preview');
    assert.equal(activeUrl.hash,'#overview');
    await page.reload();await dialog.getByRole('textbox').waitFor();
    assert.equal(await dialog.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),'Actual application draft');
    const report=getMessages(locale).applicationAssessment.report;
    const submitApplication=async(target:import('playwright').Locator)=>{
      await target.getByRole('button',{name:app.submit,exact:true}).click();
      const accepted=target.page().waitForResponse(response=>response.url().endsWith('/application/evaluate'));
      await target.page().getByRole('button',{name:getMessages(locale).assessmentFlow.confirm,exact:true}).click();
      assert.equal((await accepted).status(),202);
      await runStep();
    };
    const failAndRevise=async(target:import('playwright').Locator,answer:string)=>{
      failNextEvaluation=true;
      await submitApplication(target);
      await runStep();
      await target.getByText(report.delayed,{exact:true}).waitFor({timeout:8000});
      assert.equal(await target.getByText('Fixture feedback.',{exact:true}).count(),0);
      await target.page().reload();
      await target.getByText(report.delayed,{exact:true}).waitFor();
      assert.equal(await target.getByRole('progressbar').count(),0);
      await target.getByRole('button',{name:app.retake,exact:true}).click();
      await target.getByRole('textbox').waitFor();
      assert.equal(await target.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),answer);
    };
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-application-answer.png`)});
    await failAndRevise(dialog,'Actual application draft');
    const evaluationsBeforeRetry=evaluations;
    let evaluationRequests=0;
    page.on('request',request=>{
      if(request.method()==='POST' && request.url().endsWith('/application/evaluate'))evaluationRequests++;
    });
    const assessmentUrl=base+`/api/courses/${COURSE_ID}/lessons/${PREVIEW_LP}/assessments/application`;
    await submitApplication(dialog);
    await dialog.getByText(report.evaluating,{exact:true}).waitFor({timeout:8000});
    await assertPending();
    async function assertPending(){
      for(let attempt=0;attempt<50;attempt++){
        const {data}=await (await context.request.get(assessmentUrl)).json();
        if(data?.evaluation?.status==='pending')return;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.fail('Evaluation did not reach the pending state');
    }
    await page.reload();
    await dialog.getByText(report.evaluating,{exact:true}).waitFor();
    assert.equal(await dialog.getByRole('textbox').count(),0);
    const reviewing=await (await context.request.get(base+`/api/courses/${COURSE_ID}/understanding`)).json();
    assert.equal(reviewing.data.lessons[0].application.percent,0);
    assert.equal(reviewing.data.completed,1);
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-application-reviewing.png`)});
    await runStep();
    await dialog.getByText('Fixture feedback.',{exact:true}).waitFor({timeout:8000});
    const tutor=dialog.getByText('Which detail supports your answer?',{exact:true});
    await tutor.waitFor({timeout:5000});
    await page.reload();await tutor.waitFor({timeout:5000});
    assert.equal(evaluationRequests,1,'reload does not resubmit the evaluation request');
    assert.equal(evaluations,evaluationsBeforeRetry+1,'the worker completes one evaluation for the retry');
    assert.equal(await dialog.getByText(report.correct,{exact:true}).count(),1);
    assert.equal(await dialog.getByRole('button',{name:app.tryKnowledge,exact:true}).count(),0);
    assert.equal(await dialog.getByRole('button',{name:app.retake,exact:true}).count(),1);assert.equal(await dialog.getByRole('button',{name:app.nextLesson,exact:true}).count(),0);
    const completedView=await (await context.request.get(base+`/api/courses/${COURSE_ID}/understanding`)).json();
    assert.equal(completedView.data.lessons[0].application.percent,100);assert.equal(completedView.data.completed,2);assert.equal(completedView.data.percent,20);assert.equal(completedView.data.lessons[1].state,'current');
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-application-result.png`)});
    await dialog.getByRole('button',{name:getMessages(locale).applicationTest.back,exact:true}).click();await dialog.waitFor({state:'detached'});
    await application.getByText(labels.completed,{exact:true}).waitFor();await page.reload();await application.getByRole('button',{name:labels.viewResult,exact:true}).waitFor();
    assert.equal(new URL(page.url()).searchParams.has('assessment'),false);
    assert.equal(new URL(page.url()).searchParams.has('assessmentLessonId'),false);
    assert.equal(await dialog.count(),0,'explicit exit stays on the overview after reload');
    assert.equal(await lesson.getByText(labels.completed,{exact:true}).count(),2);
    assert.equal(await application.locator('[data-latest-result]').textContent(),getMessages(locale).applicationAssessment.strong);
    const nextLesson=page.locator(`section[data-lesson-id="${PRIVATE_LP}"]`);await nextLesson.locator('[data-assessment-kind="knowledge"]').getByRole('button',{name:labels.start,exact:true}).waitFor();
    await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-overview-aligned.png`),fullPage:true});
    await application.getByRole('button',{name:labels.viewResult,exact:true}).click();
    await dialog.getByRole('button',{name:app.retake,exact:true}).click();await dialog.getByRole('textbox').waitFor();assert.equal(await dialog.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),'Actual application draft');
    await dialog.getByRole('button',{name:copy.exit,exact:true}).click();await dialog.waitFor({state:'detached'});
    await page.goto(base+'/'+locale);await lesson.waitFor();
    assert.equal(await completedTests(),2);assert.equal(await application.locator('[data-latest-result]').textContent(),getMessages(locale).applicationAssessment.strong);await application.getByRole('button',{name:labels.continue,exact:true}).waitFor();
    assert.equal(await locked.locator('[data-assessment-kind] button').count(),2);
    await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(originalCwd,`test-results/understanding-real/${locale}-mobile.png`),fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await context.close();
    const other=await verifiedUser(store,`different-${locale.toLowerCase()}@example.test`,'Other Learner');const otherQuote=await store.createQuote(other.id,'everything-pc-6');await store.completeDemoCheckout(other.id,otherQuote.quote.id);await store.recordStudyEvent({userId:other.id,courseId:COURSE_ID,lessonId:PREVIEW_LP,event:'complete',seconds:0,clientEventId:`other-${locale}`});
    const otherSession=await store.createSession(other.id), otherContext=await browser.newContext();await otherContext.addCookies([{name:'learning_guide_session',value:otherSession.token,url:base}]);await otherContext.addInitScript(id => Object.assign(window, { pageOwnerId: id }), other.id);
    const otherPage=await otherContext.newPage();await otherPage.goto(base+'/'+locale);await otherPage.locator('[data-assessment-kind="knowledge"]').first().getByRole('button',{name:labels.start,exact:true}).waitFor();assert.equal(await otherPage.getByRole('button',{name:labels.viewResult,exact:true}).count(),0);
    await otherPage.locator('[data-assessment-kind="application"]').first().getByRole('button',{name:labels.start,exact:true}).click();
    const otherDialog=otherPage.getByRole('dialog');await otherDialog.getByRole('textbox').fill('A separate answer for this learner');
    // Provider failure retains the answer and allows an explicit retry.
    await failAndRevise(otherDialog,'A separate answer for this learner');
    await submitApplication(otherDialog);await runStep();
    await otherDialog.getByText('Fixture feedback.',{exact:true}).waitFor({timeout:8000});
    await otherDialog.getByText('Which detail supports your answer?',{exact:true}).waitFor({timeout:5000});
    assert.equal(await otherDialog.getByRole('button',{name:app.retake,exact:true}).count(),1);
    assert.equal(await otherDialog.getByRole('button',{name:app.tryKnowledge,exact:true}).count(),0);
    const independent=await (await otherContext.request.get(base+`/api/courses/${COURSE_ID}/understanding`)).json();
    assert.equal(independent.data.lessons[0].application.percent,100);assert.equal(independent.data.lessons[0].knowledge.answered,0);assert.equal(independent.data.completed,1);assert.equal(independent.data.lessons[1].state,'current');
    await otherDialog.getByRole('button',{name:app.back,exact:true}).click();await otherDialog.waitFor({state:'detached'});await otherPage.locator('[data-assessment-kind="knowledge"]').first().getByRole('button',{name:labels.start,exact:true}).click();
    await otherDialog.getByText('01/06',{exact:true}).waitFor();assert.equal(await otherDialog.getByRole('textbox').evaluate(element => element instanceof HTMLTextAreaElement ? element.value : element.textContent || ''),'');
    await otherContext.close();
  }}finally{releaseRead();await browser.close();await new Promise<void>(resolve=>server.close(()=>resolve()));await restore();}
});
