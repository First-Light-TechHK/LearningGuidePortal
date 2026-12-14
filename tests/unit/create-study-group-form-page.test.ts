import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { chromium } from "playwright";
import { getMessages } from "../../lib/i18n/messages";

test("Ant Design create-group form validates, counts, selects inside the modal and preserves retry/busy behavior", async () => {
  const bundle=await build({stdin:{resolveDir:process.cwd(),loader:"tsx",contents:`import React from 'react';import {createRoot} from 'react-dom/client';import {flushSync} from 'react-dom';import {CreateStudyGroupForm} from './components/portal/CreateStudyGroupForm';import {PortalDialog} from './components/portal/PortalDialog';import styles from './components/portal/study-groups.module.css';const root=createRoot(document.getElementById('root'));function Fixture(p){const [open,setOpen]=React.useState(true),[busy,setBusy]=React.useState(false),[error,setError]=React.useState('');return open?<PortalDialog className={styles.modal} labelledBy="study-group-dialog-title" busy={busy} onClose={()=>setOpen(false)}><CreateStudyGroupForm {...p} className={styles.createForm} creating={busy} error={error} onInvalid={()=>{}} onCancel={()=>setOpen(false)} onSubmit={async data=>{setBusy(true);setError('');try{const response=await fetch('/api/study-groups',{method:'POST',body:JSON.stringify(Object.fromEntries(data))});if(response.ok)setOpen(false);else setError(p.duplicateMessage);}finally{setBusy(false)}}}/></PortalDialog>:<p role="status">Closed</p>};window.mount=p=>flushSync(()=>root.render(<Fixture key={p.key} {...p}/>));`},bundle:true,write:false,outfile:"create-group.js",platform:"browser",jsx:"automatic",
    // Match Next's public URL root and make a missing SVG a build failure.
    loader: { ".css": "local-css", ".svg": "dataurl" },
    plugins: [{
      name: "portal-public-svg",
      setup(builder) {
        builder.onResolve({ filter: /^\/portal\/.*\.svg$/ }, args =>
          args.kind === "url-token" ? { path: join(process.cwd(), "public", args.path) } : undefined);
      },
    }],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser=await chromium.launch();await mkdir("test-results/create-study-group-antd",{recursive:true});
  try {for(const locale of ["en-GB","zh-CN"] as const) {
    const page=await browser.newPage({viewport:{width:1280,height:900}}),copy=getMessages(locale).studyGroupsPage;
    const payloads:unknown[]=[];let release:(()=>void)|undefined;
    await page.route('http://group.test/**',async route=>{
      if(route.request().method()==='POST') {payloads.push(route.request().postDataJSON());await new Promise<void>(resolve=>release=resolve);return route.fulfill({status:payloads.length===1?409:200,json:{ok:payloads.length!==1}});}
      return route.fulfill({contentType:'text/html',body:'<!doctype html><div id="root"></div>'});
    });
    await page.goto('http://group.test');
    for(const file of ['app/styles.css','app/portal-design.css'])await page.addStyleTag({content:await readFile(file,'utf8')});
    await page.addStyleTag({content:bundle.outputFiles.find(file=>file.path.endsWith('css'))!.text});
    await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith('js'))!.text});
    const mount=(key:string,courses=[{id:'course-1',title:'Stoicism',shortDescription:'A guided introduction to judgement, impression and the Stoic distinction between what is up to us and what is not.'},{id:'course-2',title:'Modeling life',shortDescription:'See how mathematics models life, from population growth to neural activity and disease. Simulate real biological systems with Euler’s method, no prior background in differential equations required.'},{id:'course-3',title:'Course Three',shortDescription:''},{id:'course-4',title:'A'.repeat(60),shortDescription:''}])=>page.evaluate(props=>(window as unknown as {mount:(props:unknown)=>void}).mount(props),{key,locale,courses,nickname:'Alex',duplicateMessage:copy.errors.group_already_exists});
    await mount('start');const dialog=page.getByRole('dialog'),submit=dialog.getByRole('button',{name:copy.create,exact:true}),cancel=dialog.getByRole('button',{name:copy.cancel,exact:true});
    assert.equal(await dialog.getByRole('combobox').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await dialog.locator('input[name="title"]').evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Tab');
    assert.equal(await dialog.locator('textarea[name="about"]').evaluate(el => el === document.activeElement), true);
    await submit.click();await dialog.locator('.lg-ant-form-item-explain-error').first().waitFor();assert.equal(payloads.length,0);
    const title=dialog.locator('input[name="title"]'),about=dialog.locator('textarea[name="about"]');
    await title.fill('a'.repeat(60));assert.equal((await title.inputValue()).length,50);
    await title.clear();
    await about.fill('b'.repeat(300));assert.equal((await about.inputValue()).length,200);
    await dialog.getByRole('combobox').click();
    await dialog.locator('.lg-ant-select-dropdown').waitFor({state:'visible'});
    await dialog.locator('.lg-ant-select-item-option').filter({hasText:'Stoicism'}).click();
    assert.equal(await title.inputValue(), 'Stoicism (Alex)');
    await title.fill('Shared learning');
    await about.fill('Read and discuss together.');
    await page.screenshot({path:`test-results/create-study-group-antd/${locale}-desktop.png`});
    await page.setViewportSize({width:320,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
    await dialog.getByRole('combobox').click();await dialog.locator('.lg-ant-select-dropdown').waitFor({state:'visible'});
    const popup=await dialog.locator('.lg-ant-select-dropdown').boundingBox();assert.ok(popup && popup.x>=0 && popup.x+popup.width<=320,'course popup stays inside the phone viewport');
    await page.keyboard.press('Escape');assert.equal(await dialog.isVisible(),true,'Escape closes only the course menu');await dialog.locator('.lg-ant-select-dropdown').waitFor({state:'hidden'});await page.screenshot({path:`test-results/create-study-group-antd/${locale}-mobile.png`});
    const formBox=(await dialog.locator('form').boundingBox())!;
    for(const action of [cancel,submit]) {const box=(await action.boundingBox())!;assert.ok(box.x>=formBox.x && box.x+box.width<=formBox.x+formBox.width,'mobile form actions stay inside the card');}
    const posting=page.waitForRequest(request=>request.method()==='POST');await submit.click();await posting;
    assert.equal(await cancel.isDisabled(),true);assert.equal(await submit.isDisabled(),true);
    await page.keyboard.press('Escape');assert.equal(await dialog.count(),1,'Escape cannot dismiss an in-flight create');
    release!();await dialog.getByRole('alert').filter({hasText:copy.errors.group_already_exists}).waitFor();
    assert.equal(await title.inputValue(),'Shared learning');assert.equal(await about.inputValue(),'Read and discuss together.');
    const retry=page.waitForRequest(request=>request.method()==='POST');await submit.click();await retry;release!();await page.getByRole('status',{name:''}).waitFor();
    assert.deepEqual(payloads,[{title:'Shared learning',courseId:'course-1',about:'Read and discuss together.'},{title:'Shared learning',courseId:'course-1',about:'Read and discuss together.'}]);
    await mount('empty',[]);assert.equal(await submit.isDisabled(),true);assert.equal(await dialog.getByRole('link',{name:copy.viewCourses}).getAttribute('href'),`/${locale}/portal/courses`);await cancel.click();await page.getByText('Closed',{exact:true}).waitFor();
    await mount('reopen');assert.equal(await title.inputValue(),'');assert.equal(await about.inputValue(),'');
    const selectCourse = async (label: string) => {
      await dialog.getByRole('combobox').click();
      await dialog.locator('.lg-ant-select-item-option').filter({hasText: label}).click();
      await dialog.locator('.lg-ant-select-dropdown').waitFor({state: 'hidden'});
    };
    await selectCourse('Stoicism');
    assert.equal(await title.inputValue(), 'Stoicism (Alex)');
    assert.equal(await about.inputValue(), 'A guided introduction to judgement, impression and the Stoic distinction between what is up to us and what is not.');
    await page.screenshot({path: `test-results/create-study-group-antd/${locale}-course-selected.png`});
    await selectCourse('Modeling life');
    assert.equal(await title.inputValue(), 'Modeling life (Alex)');
    assert.equal(await about.inputValue(), 'See how mathematics models life, from population growth to neural activity and disease. Simulate real biological systems with Euler’s method, no prior background in differential equations required.');
    await title.fill('My own group');
    await about.fill('My own introduction');
    await selectCourse('Modeling life');
    assert.equal(await title.inputValue(), 'My own group');
    assert.equal(await about.inputValue(), 'My own introduction', 'reselecting the current course by mouse preserves About');
    const course = dialog.getByRole('combobox');
    await course.press('Enter');
    await dialog.locator('.lg-ant-select-dropdown').waitFor({state: 'visible'});
    await course.press('Enter');
    await dialog.locator('.lg-ant-select-dropdown').waitFor({state: 'hidden'});
    assert.equal(await title.inputValue(), 'My own group');
    assert.equal(await about.inputValue(), 'My own introduction', 'reselecting the current course by keyboard preserves About');
    await selectCourse('Stoicism');
    assert.equal(await title.inputValue(), 'My own group', 'changing course preserves a title edited by the learner');
    assert.equal(await about.inputValue(), 'A guided introduction to judgement, impression and the Stoic distinction between what is up to us and what is not.');
    await about.fill('Edited again');
    assert.equal(await about.inputValue(), 'Edited again');
    await title.clear();
    await selectCourse('Course Three');
    assert.equal(await title.inputValue(), 'Course Three (Alex)');
    await selectCourse('A'.repeat(60));
    assert.equal(await title.inputValue(), 'A'.repeat(43) + ' (Alex)');
    assert.equal(await about.inputValue(), '');
    await title.clear();
    await submit.click();
    await dialog.locator('.lg-ant-form-item-explain-error').first().waitFor();
    assert.equal(payloads.length, 2, 'no new submission after clearing the group name');
    await page.close();
  }} finally {await browser.close();}
});
