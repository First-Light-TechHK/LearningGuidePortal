import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium, type Locator } from "playwright";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import path from "node:path";
import { isolate } from "../io/harness";
import { COURSE_ID, PRIVATE_LP, activateThreeDayTrial, openLearningPoint, purchaseCourse, readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";
import { getMessages } from "../../lib/i18n/messages";

async function checkCoverContrast(hero: Locator, file: string) {
  // The brightest possible artwork gives the lowest contrast for light text.
  await hero.locator(":scope > div:first-child > img").evaluate(image => {
    image.style.visibility = "hidden";
    image.parentElement!.style.background = "white";
  });
  const screenshot = await hero.screenshot({ path: file });
  const ratios = await hero.evaluate(async (section, png) => {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    const ctx = document.createElement("canvas").getContext("2d")!;
    const luminance = () => {
      const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, v => v / 255)
        .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    return ["[data-course-title]", "[data-course-title] + p"].map(selector => {
      // Sample the rendered overlay in the empty top margin, then composite the browser's text colour on it.
      ctx.drawImage(image, 4, 4, 1, 1, 0, 0, 1, 1);
      const background = luminance();
      const { color, opacity } = getComputedStyle(section.querySelector(selector)!);
      ctx.fillStyle = color;
      ctx.globalAlpha = Number(opacity);
      ctx.fillRect(0, 0, 1, 1);
      ctx.globalAlpha = 1;
      return { selector, color, ratio: (luminance() + 0.05) / (background + 0.05) };
    });
  }, screenshot.toString("base64"));
  await writeFile(file.replace(/\.png$/, ".json"), JSON.stringify(ratios, null, 2));
  for (const { selector, color, ratio } of ratios)
    assert.ok(ratio >= 4.5, `${file}: ${selector} ${color} on white artwork has contrast ${ratio.toFixed(2)}:1`);
}

test("course detail hides the plan card for entitled learners and retains purchase for visitors or expired access", async () => {
  const root = process.cwd(), output = path.join(root, "test-results/course-detail-access");
  await mkdir(output, { recursive: true });
  const bundle = await build({ stdin: { contents: 'export { default } from "./app/[locale]/portal/courses/[slug]/(detail)/page"; export { CatalogueCourseCard } from "./components/portal/CatalogueCourseCard";', resolveDir: root, loader: "tsx" }, bundle: true, write: false, outfile: path.join(output, "page.cjs"), platform: "node", format: "cjs", jsx: "automatic", external: ["react", "react/jsx-runtime"], loader: { ".css": "local-css" }, plugins: [{ name: "page-context", setup(b) {
    b.onResolve({ filter: /^(next\/|@\/services\/|@\/repositories\/catalogueRows$|@\/components\/portal\/(PortalHeader|PortalFooter|StreamedContent|CourseLearningModeDialog|CourseDetailSync)$)/ }, args => args.path === "@/services/courseCoverSigning" ? undefined : ({ path: args.path, namespace: "context" }));
    b.onLoad({ filter: /.*/, namespace: "context" }, args => ({ loader: "tsx", resolveDir: root, contents:
      args.path.endsWith("productStore") ? "export const getPortalContent=()=>globalThis.courseCardTest.store.getPortalContent();export const getLessonBookmarks=(...a)=>globalThis.courseCardTest.store.getLessonBookmarks(...a);export const getCourseDetailView=(...a)=>globalThis.courseCardTest.store.getCourseDetailView(...a);export const isHiddenAdminCourse=async()=>false;export const getCourseLearningMode=(...a)=>globalThis.courseCardTest.store.getCourseLearningMode(...a);export const listPlans=(...a)=>globalThis.courseCardTest.store.listPlans(...a);"
      : args.path.endsWith("catalogueRows") ? "export const readCatalogueCategoryLabels=(...a)=>globalThis.courseCardTest.catalogue.readCatalogueCategoryLabels(...a);"
      : args.path.endsWith("courseDetailSupport") ? "export const getCourseDetailLearning=(...a)=>globalThis.courseCardTest.support.getCourseDetailLearning(...a);export const getCourseDetailPlan=(...a)=>globalThis.courseCardTest.support.getCourseDetailPlan(...a);"
      : args.path.endsWith("productAuth") ? "export const currentProductUser=async()=>globalThis.courseCardTest.user;"
      : args.path.endsWith("/s3") ? "export const signCourseMediaUrl=async value=>value?.startsWith('/courses/')?value:'/portal/course-study.jpg';"
      : args.path === "next/navigation" ? "export function notFound(){throw new Error('not-found')};export function redirect(href){throw new Error('redirect:'+href)}"
      : args.path === "next/image" ? "import React from 'react';export default function Image({unoptimized,...p}){return <img {...p}/>;}"
      : args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...p}){return <a {...p}/>;}"
      : args.path.endsWith("StreamedContent") ? "export const StreamedContent=({children})=>children;"
      : `export const ${args.path.split("/").pop()}=()=>null;` }));
  } }] });
  const compiled = bundle.outputFiles.find(file => file.path.endsWith(".cjs"))!;
  await writeFile(compiled.path, compiled.text);
  const render = createRequire(import.meta.url)(compiled.path).default;
  const Card = createRequire(import.meta.url)(compiled.path).CatalogueCourseCard;
  const css = bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text;
  const fontCss = (await Promise.all([400, 500, 600, 700].map(async weight => {
    const font = await readFile(path.join(root, `node_modules/@fontsource/inter/files/inter-latin-${weight}-normal.woff2`));
    return `@font-face{font-family:Inter;font-style:normal;font-weight:${weight};src:url(data:font/woff2;base64,${font.toString('base64')}) format('woff2')}`;
  }))).join('');
  const { restore } = await isolate("lg-course-detail-access-");
  const browser = await chromium.launch({ args: ["--mute-audio"] });
  try {
    const store = await import("../../services/productStore");
    const context = { store, support: await import("../../services/courseDetailSupport"), catalogue: await import("../../repositories/catalogueRows"), user: null as Awaited<ReturnType<typeof verifiedUser>> | null };
    (globalThis as any).courseCardTest = context;
    const buy = async (userId: string, planId: string) => { const { quote } = await store.createQuote(userId, planId); await store.completeDemoCheckout(userId, quote.id); };
    const owner = await verifiedUser(store, "card-course@example.test");await purchaseCourse(store, owner.id);
    const category = await verifiedUser(store, "card-category@example.test");await buy(category.id, "european-humanities-pc-6");
    const everything = await verifiedUser(store, "card-all@example.test");await buy(everything.id, "everything-pc-6");
    const trial = await verifiedUser(store, "card-trial@example.test");await activateThreeDayTrial(store, trial.id);
    const unrelated = await verifiedUser(store, "card-unrelated@example.test");await buy(unrelated.id, "science-pc-6");
    const expired = await verifiedUser(store, "card-expired@example.test");await purchaseCourse(store, expired.id);
    const snapshot = await readProductData();
    const fixtureCourse=snapshot.courses.find((course:{id:string})=>course.id===COURSE_ID);
    fixtureCourse.detailByLanguage = {
      "en-GB": { licensor: "Example University", professorName: "Ada Lee", shortDescription: "Short introduction", overview: "The full overview", outcomes: ["English outcome"], features: ["Videos", "Exhibits", "Study assistant", "Exercises", "Readings", "Two languages"] },
      "zh-CN": { licensor: "示例大学（教育研究院）", professorName: "李老师", shortDescription: "中文简介", overview: "完整中文概览", outcomes: ["中文学习目标"], features: [] },
    };
    fixtureCourse.sections[0].lessons.push({...structuredClone(fixtureCourse.sections[0].lessons[0]),id:'unstarted-fixture',title:'Unstarted fixture lesson',isPublic:false});
    for (const row of [...snapshot.subscriptions, ...snapshot.entitlements].filter(row => row.userId === expired.id)) row.validTo = "2020-01-01T00:00:00Z";
    await writeProductData(snapshot);
    const fixtures = [{ name: "visitor", user: null, included: false }, { name: "course", user: owner, included: true }, { name: "category", user: category, included: true }, { name: "everything", user: everything, included: true }, { name: "trial", user: trial, included: true }, { name: "unrelated", user: unrelated, included: false }, { name: "expired", user: expired, included: false }];
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const creditData = await readProductData();
      const creditCourse = creditData.courses.find((item: { id: string }) => item.id === COURSE_ID);
      creditCourse.professor = locale === "en-GB" ? "Professor Example" : " ";
      creditCourse.teacherName = "Teacher Example";
      // BUG-0477: a translated syllabus need not have a matching teaching edition.
      const teachingLanguage = locale === "en-GB" ? "zh-CN" : "en-GB";
      creditCourse.learningLanguages = [teachingLanguage];
      const titles = { "en-GB": "The public sphere", "zh-CN": "公共领域" };
      const summaries = { "en-GB": "How ideas spread.", "zh-CN": "思想如何传播。" };
      const translated = creditCourse.sections[0].lessons.find((item: { id: string }) => item.id === "unstarted-fixture");
      Object.assign(translated, {
        title: titles[teachingLanguage], titlesByLanguage: titles,
        summary: summaries[teachingLanguage], summariesByLanguage: summaries,
        mediaByLanguage: { [teachingLanguage]: { summary: summaries[teachingLanguage], contents: translated.contents ?? [] } },
      });
      await writeProductData(creditData);
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } }), copy = getMessages(locale).courseDetailDesign;
      await page.route("http://course-card.test/**", async route => {
        const pathname = new URL(route.request().url()).pathname;
        if (pathname.startsWith("/portal/")) return route.fulfill({ body: await readFile(path.join(root, "public", pathname)), contentType: pathname.endsWith(".svg") ? "image/svg+xml" : "image/jpeg" });
        return route.fulfill({ contentType: "text/html", body: "<!doctype html><div id='root'></div>" });
      });
      await page.goto("http://course-card.test");
      await page.addScriptTag({ content: "window.__name = value => value" });
      for (const file of ["app/styles.css", "app/portal-design.css"]) await page.addStyleTag({ content: await readFile(path.join(root, file), "utf8") });
      await page.addStyleTag({ content: css });
      await page.addStyleTag({ content: fontCss });
      for (const fixture of fixtures) {
        context.user = fixture.user;
        const html = renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) }));
        await page.locator("#root").evaluate((element, html) => { element.innerHTML = html; }, html);
        assert.doesNotMatch(await page.locator("section:has([data-course-title])").innerText(), /Taught in |授课语言/);
        const expected = fixtureCourse.detailByLanguage[locale];
        for (const text of [expected.shortDescription, expected.overview, ...expected.outcomes])
          assert.equal(await page.getByText(text, { exact: true }).count(), 1);
        const category = fixtureCourse.category;
        const label = (await store.getPortalContent()).categories.find(item => item.id === category)!.labels[locale];
        assert.equal(await page.locator("[data-course-track]").textContent(), label);
        assert.equal(await page.locator(`nav a[href$="?category=${encodeURIComponent(category)}"]`).textContent(), label);
        assert.equal(await page.locator('[data-preview-available] img[src$="/book.svg"]').count(), 0);
        assert.equal(await page.getByText(/In collaboration with|合作教授/).count(), 0);
        {
          const provides = page.locator("aside section").first().locator("li");
          assert.deepEqual(await provides.allTextContents(), [
            copy.licensedFrom + expected.licensor, copy.professor + expected.professorName, ...expected.features,
          ], "the two localized credits do not replace or reorder any of the six features");
          assert.equal(await provides.first().textContent(), copy.licensedFrom + expected.licensor);
          assert.equal(await provides.first().locator("img").getAttribute("src"), "/portal/course-detail/professor.svg");
          assert.equal(await provides.first().evaluate(el => el.scrollWidth > el.clientWidth), false);
        }
        assert.equal(await page.locator('[data-course-plan-status="included"]').count(), 0, `${locale}/${fixture.name}: included-plan card is hidden`);
        assert.equal(await page.locator('[data-course-plan-status="purchase"]').count(), fixture.included ? 0 : 1);
        assert.equal(await page.locator("[data-course-entitlement-tag]").count(), 0);
        assert.equal(await page.getByText(copy.lastStudied, { exact: true }).count(), 0, `${locale}/${fixture.name}: no Lesson is marked Last viewed before this language's history exists`);
        const syllabus = page.locator('[data-syllabus]');
        const translatedRow = syllabus.locator('[data-lesson-id="unstarted-fixture"]');
        for (const [field, text] of [["h3 span[title]", titles[locale]], ["p[title]", summaries[locale]]] as const) {
          const value = translatedRow.locator(field);
          assert.ok(await value.isVisible(), `${locale}/${fixture.name}: translated lesson metadata is visible`);
          assert.equal(await value.innerText(), text);
          assert.equal(await value.getAttribute("title"), text);
        }
        const entries = syllabus.locator('[data-course-cta-link]');
        const coursePage = await store.getCoursePage(COURSE_ID, fixture.user?.id);
        assert.equal(await entries.count(), fixture.included ? coursePage.syllabus.length : 1, `${locale}/${fixture.name}: each entitled Lesson has its own entry; previews retain one`);
        for (const lesson of coursePage.syllabus) {
          const row = syllabus.locator(`[data-lesson-id="${lesson.lessonId}"]`);
          if (fixture.included) {
            const entry = row.getByRole('link', { name: copy.start, exact: true });
            assert.equal(await entry.count(), 1);
            assert.equal(await entry.getAttribute('href'), `/${locale}/account/learn/${COURSE_ID}?lessonId=${encodeURIComponent(lesson.lessonId)}`);
            assert.equal(await entry.textContent(), await entry.getAttribute("data-course-primary")==="true" ? copy.start : copy.start+" ›");
          } else if (!lesson.openable) assert.equal(await row.getByRole('link').count(), 0);
        }
        if (!fixture.included) {
          assert.equal(await page.getByRole("link", { name: copy.benefits, exact: true }).count(), 1);
          assert.equal(await page.locator('aside > section').count(), 2, 'unpaid learners keep Course provides and the subscription card');
          assert.equal(await entries.first().textContent(), copy.preview, `${locale}/${fixture.name}: Preview has no decorative arrow`);
          await page.setViewportSize({ width: 1440, height: 1000 });
          const unpaidLayout = await page.locator('[data-syllabus]').evaluate(section => {
            const overview = section.parentElement!.querySelector('section')!;
            const row = section.querySelector('article')!;
            return { overviewMinHeight: getComputedStyle(overview).minHeight, rowWidth: row.getBoundingClientRect().width };
          });
          assert.equal(unpaidLayout.overviewMinHeight, '368px', `${locale}/${fixture.name}: unpaid two-column Overview keeps its minimum height`);
          assert.equal(unpaidLayout.rowWidth, 779, `${locale}/${fixture.name}: unpaid two-column Lesson rows keep the 779px measure`);
          continue;
        }
        assert.equal(await page.getByRole("link", { name: copy.benefits, exact: true }).count(), 0);
        assert.equal(await page.locator("aside > section").count(), 1, "paid learners keep Course provides");
        await page.setViewportSize({ width: 1440, height: 1000 });
        assert.equal(await syllabus.locator("article").first().evaluate(el => el.getBoundingClientRect().width), 779);
        assert.ok(await page.locator("aside").evaluate(el => el.getBoundingClientRect().left >= document.querySelector("[data-syllabus]")!.getBoundingClientRect().right));
        for (const width of [1440, 390, 320]) {
          await page.setViewportSize({ width, height: 1000 });
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          if (fixture.name === "category") await checkCoverContrast(page.locator("section:has([data-course-title])"), path.join(output, `white-cover-${locale}-${width}.png`));
          if (fixture.name === "course") await page.screenshot({ path: path.join(output, `${locale}-${width}.png`), fullPage: true });
        }
      }
      // Removing either credit on a new publication must not bring back the
      // old teaching metadata, the other language or an empty label.
      context.user = null;
      const original = creditCourse.detailByLanguage[locale];
      const creditRows = page.locator("aside section").first().locator("li");
      const longName = "A".repeat(150);
      for (const [values, rows] of [
        [{ professorName: "   ", licensor: longName }, [copy.licensedFrom + longName]],
        [{ professorName: " " + longName + " ", licensor: null }, [copy.professor + longName]],
        [{ professorName: null, licensor: null }, []],
      ] as const) {
        creditCourse.detailByLanguage[locale] = { ...original, ...values };
        await writeProductData(creditData);
        const html = renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) }));
        await page.locator("#root").evaluate((element, html) => { element.innerHTML = html; }, html);
        assert.deepEqual(await creditRows.allTextContents(), [...rows, ...original.features]);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      }
      creditCourse.detailByLanguage[locale] = original;
      await writeProductData(creditData);
      context.user = owner;await openLearningPoint(store, owner.id, PRIVATE_LP, `card-resume-${locale}`);
      await page.locator("#root").evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) })));
      assert.equal(await page.locator('[data-course-plan-status]').count(), 0, 'learning history does not restore the hidden card');
      const action = page.locator('[data-syllabus] [data-course-primary="true"]');
      assert.equal(await action.getAttribute("href"), `/${locale}/account/learn/${COURSE_ID}?lessonId=${PRIVATE_LP}`);
      assert.equal(await page.locator('[data-syllabus]').getByRole('link', { name: copy.start, exact: true }).count(), (await store.getCoursePage(COURSE_ID, owner.id)).syllabus.length, 'review progress does not hide earlier Lesson buttons');
      const course = (await store.getProductCourse(COURSE_ID))!;
      const lesson = course.sections.flatMap(section => section.lessons).find(lesson => lesson.id === PRIVATE_LP)!;
      const point = lesson.contents?.find(point => point.active !== false && point.type !== 'video');
      const bookmarks = await store.getLessonBookmarks(owner.id, COURSE_ID);
      const saved = await store.saveLessonBookmark(owner.id, { courseId: COURSE_ID, lessonId: PRIVATE_LP, mode: 'text', contentId: point?.id || null,
        paragraphId: `${point?.id || 'body'}:paragraph:0`, contentVersion: bookmarks.versions[PRIVATE_LP].text, expectedRevision: 0, expectedLessonRevision: 0, clientEventId: `card-bookmark-${locale}` });
      await store.recordStudyEvent({userId:owner.id,courseId:COURSE_ID,lessonId:course.sections[0].lessons[0].id,event:'complete',seconds:0,clientEventId:`first-complete-${locale}`});
      await store.saveLessonBookmark(owner.id,{courseId:COURSE_ID,lessonId:PRIVATE_LP,mode:'text',contentId:point?.id||null,paragraphId:`${point?.id||'body'}:paragraph:0`,contentVersion:bookmarks.versions[PRIVATE_LP].text,expectedRevision:saved.revision,expectedLessonRevision:saved.revision,clientEventId:`last-studied-${locale}`});
      await page.locator('#root').evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) })));
      const bookmark = page.locator(`[data-lesson-bookmark="${PRIVATE_LP}"]`);
      assert.equal(await bookmark.textContent(), getMessages(locale).lessonBookmark.text.replace('{lp}', saved.lpNumber));
      const lessonRow=page.locator(`[data-lesson-id="${PRIVATE_LP}"]`);
      assert.equal(await lessonRow.getByText(copy.lastStudied,{exact:true}).count(),1,"the last viewed row carries its tag");
      assert.equal(await page.locator('[data-syllabus]').getByText(copy.lastStudied,{exact:true}).count(),1,"only the last viewed row carries the tag");
      const continueLink=lessonRow.getByRole('link',{name:copy.continue,exact:true});
      assert.equal(await continueLink.count(),1);
      assert.equal(await continueLink.textContent(),copy.continue);
      assert.equal(await lessonRow.getByRole('link',{name:copy.start,exact:true}).count(),0);
      assert.equal(await continueLink.getAttribute('data-course-primary'),'true');
      assert.equal(await page.locator('[data-course-primary="true"]').count(),1);
      assert.equal(await page.locator('[data-lesson-id="unstarted-fixture"]').getByRole('link',{name:copy.start,exact:true}).getAttribute('data-course-primary'),'false');
      assert.equal(await page.locator(`[data-lesson-id="${course.sections[0].lessons[0].id}"]`).getByRole('link',{name:copy.review,exact:true}).getAttribute('data-course-primary'),'false');
      assert.deepEqual(await continueLink.evaluate(link=>({width:link.getBoundingClientRect().width,height:link.getBoundingClientRect().height})),{width:100,height:40});
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 1000 });
        await bookmark.scrollIntoViewIfNeeded();
        const image = bookmark.locator('img'); await image.evaluate(image => (image as HTMLImageElement).decode());
        assert.deepEqual(await image.evaluate(image => ({ width: image.getBoundingClientRect().width, height: image.getBoundingClientRect().height })), { width: 16, height: 16 });
        assert.equal(await bookmark.evaluate(e => getComputedStyle(e).fontSize), '13px');
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
        await page.screenshot({ path: path.join(output, `${locale}-bookmark-${width}.png`) });
      }
      await store.recordStudyEvent({userId:owner.id,courseId:COURSE_ID,lessonId:PRIVATE_LP,event:'complete',seconds:0,clientEventId:`completed-label-${locale}`});
      await page.locator('#root').evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) })));
      assert.equal(await lessonRow.getByRole('link',{name:copy.continue,exact:true}).count(),0,'completed reentry keeps its existing label');
      const reviewLink=lessonRow.getByRole('link',{name:copy.review,exact:true});
      assert.equal(await reviewLink.count(),1);
      assert.equal(await reviewLink.textContent(),`${copy.review} ›`,"Review renders the decorative arrow");
      assert.equal(await lessonRow.locator('[data-lesson-completed]').textContent(),copy.completed);
      assert.equal(await lessonRow.locator('[data-lesson-bookmark]').count(),0);
      const completedIcon=lessonRow.locator('[data-lesson-completed] img');await completedIcon.evaluate(image=>(image as HTMLImageElement).decode());
      assert.deepEqual(await completedIcon.evaluate(image=>({width:image.getBoundingClientRect().width,height:image.getBoundingClientRect().height})),{width:16,height:16});
      assert.equal(await lessonRow.getByRole('link',{name:copy.review,exact:true}).getAttribute('data-course-primary'),'false');
      const nextStart = page.locator('[data-lesson-id="unstarted-fixture"]').getByRole('link', { name: copy.start, exact: true });
      assert.equal(await nextStart.getAttribute('data-course-primary'), 'true', 'completion promotes the next unfinished Lesson');
      assert.equal(await page.locator('[data-course-primary="true"]').count(), 1);
      assert.equal(await nextStart.evaluate(link => getComputedStyle(link).backgroundColor), 'rgb(29, 107, 255)');
      await page.screenshot({path:path.join(output,`${locale}-completed-review.png`)});

      // Real service completion data with gaps across five Lessons: 1/3/5 complete, 2/4 unstarted.
      const gapData = await readProductData();
      const gapCourse = gapData.courses.find((item: { id: string }) => item.id === COURSE_ID);
      const originalSections = structuredClone(gapCourse.sections);
      const template = gapCourse.sections[0].lessons[0];
      for (const number of [4, 5]) gapCourse.sections[0].lessons.push({ ...structuredClone(template), id: `gap-${number}`, title: `Gap Lesson ${number}`, isPublic: false });
      gapData.studyEvents = gapData.studyEvents.filter((row: { userId: string }) => row.userId !== owner.id);
      gapData.studyRecords = gapData.studyRecords.filter((row: { userId: string }) => row.userId !== owner.id);
      await writeProductData(gapData);
      for (const lessonId of [template.id, 'unstarted-fixture', 'gap-5']) await store.recordStudyEvent({ userId: owner.id, courseId: COURSE_ID, lessonId, event: 'complete', seconds: 0, clientEventId: `gap-complete-${locale}-${lessonId}` });
      await page.locator('#root').evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) })));
      assert.equal(await lessonRow.getByRole('link', { name: copy.start, exact: true }).getAttribute('data-course-primary'), 'true');
      assert.equal(await page.locator('[data-course-primary="true"]').count(), 1);
      assert.equal(await lessonRow.getByRole('link', { name: copy.start, exact: true }).evaluate(link => getComputedStyle(link).backgroundColor), 'rgb(29, 107, 255)');
      assert.equal(await page.locator('[data-syllabus] [data-course-primary="true"]').getAttribute('href'), `/${locale}/account/learn/${COURSE_ID}?lessonId=${PRIVATE_LP}`, 'the main entry follows the blue Lesson button');
      await page.screenshot({ path: path.join(output, `${locale}-gapped-completion.png`), fullPage: true });
      for (const lessonId of [PRIVATE_LP, 'gap-4']) await store.recordStudyEvent({ userId: owner.id, courseId: COURSE_ID, lessonId, event: 'complete', seconds: 0, clientEventId: `gap-all-complete-${locale}-${lessonId}` });
      await page.locator('#root').evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({ params: Promise.resolve({ locale, slug: COURSE_ID }) })));
      assert.equal(await page.locator('[data-course-primary="true"]').count(), 1);
      assert.equal(await page.locator('[data-course-primary="true"]').textContent(),copy.review);
      const finalReview=lessonRow.getByRole('link',{name:copy.review,exact:true});
      assert.equal(await finalReview.count(),1);
      assert.equal(await finalReview.textContent(),await finalReview.getAttribute("data-course-primary")==="true" ? copy.review : copy.review+" ›");
      const restored = await readProductData();
      restored.courses.find((item: { id: string }) => item.id === COURSE_ID).sections = originalSections;
      await writeProductData(restored);
      // Restore the fixture's no-record state for the next locale.
      const data = await readProductData();data.studyEvents = data.studyEvents.filter((row: { userId: string }) => row.userId !== owner.id);data.studyRecords = data.studyRecords.filter((row: { userId: string }) => row.userId !== owner.id);await writeProductData(data);
      const modeling = await store.getProductCourse("modeling-life");assert.ok(modeling);context.user = null;
      await page.route("http://course-card.test/courses/**", async route => route.fulfill({body:await readFile(path.join(root,"public",new URL(route.request().url()).pathname)),contentType:"image/png"}));
      await page.locator("#root").evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({params:Promise.resolve({locale,slug:modeling.id})})));
      await page.getByRole("heading",{name:"Modeling life",exact:true}).waitFor();
      const homeCopy = getMessages(locale).homeDesign;
      const durationLabel = `0${homeCopy.hourShort}51${homeCopy.minuteShort}`;
      assert.equal(await page.locator('[data-preview-available] strong').count(), 0);
      for (const variant of ["catalogue", "home"]) {
        const card = renderToStaticMarkup(createElement(Card, { course: modeling, category: modeling.category || "", locale, variant }));
        await page.evaluate(html => document.body.insertAdjacentHTML("beforeend", `<div id="duration-card">${html}</div>`), card);
        const meta = await page.locator('#duration-card .portal-course-meta, #duration-card .home-course-meta').textContent();
        assert.ok(meta?.replaceAll(" ", "").endsWith(durationLabel), `${locale}/${variant}: ${meta}`);
        assert.equal(await page.locator('#duration-card p[title]').textContent(), modeling.description);
        await page.locator('#duration-card').evaluate(element => element.remove());
      }
      assert.equal(await page.getByText(modeling.description,{exact:true}).count(),1);
      assert.equal(await page.locator('[data-course-title] + p').textContent(), modeling.subtitle);
      for(const outcome of modeling.outcomes!)assert.equal(await page.getByText(outcome,{exact:true}).count(),1);
      const credit = page.locator('li').filter({ hasText: copy.licensedFrom });
      assert.equal(await credit.count(), 0, 'no credit or placeholder for legacy courses');
      assert.equal(await page.getByText(copy.professor, { exact: true }).count(), 0);
      for (const feature of modeling.features!) {
        assert.equal(await page.getByText(feature, { exact: true }).count(), feature === 'AI-guided deep comprehension' ? 0 : 1);
      }
      assert.equal(await page.locator("[data-syllabus] article").count(),2);
      for(const lesson of modeling.sections[0].lessons)assert.equal(await page.getByText(lesson.summary!,{exact:true}).count(),1);
      await page.locator('img[src="/courses/modeling-life/cover.png"]').evaluate(image=>(image as HTMLImageElement).decode());
      for(const width of [1440,390]){
        await page.setViewportSize({width,height:1000});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
        await page.screenshot({path:path.join(output,`modeling-life-${locale}-${width}.png`),fullPage:true});
      }
      // Reading and video progress must fit independently of the description.
      context.user = everything;
      const firstLesson = modeling.sections[0].lessons[0], firstText = firstLesson.contents!.find(content => content.type === 'text')!;
      for (const mode of ["text", "video"] as const) {
        const content = mode === "text" ? firstText : firstLesson.contents!.find(item => item.type === "video")!;
        const modelBookmarks = await store.getLessonBookmarks(everything.id, modeling.id);
        const previousBookmark = modelBookmarks.bookmarks[firstLesson.id]?.[mode];
        await store.saveLessonBookmark(everything.id, { courseId: modeling.id, lessonId: firstLesson.id, mode, contentId: content.id,
          ...(mode === "text" ? { paragraphId: `${content.id}:paragraph:0` } : { positionMs: 60000 }), contentVersion: modelBookmarks.versions[firstLesson.id][mode],
          expectedRevision: previousBookmark?.revision || 0, expectedLessonRevision: Object.values(modelBookmarks.bookmarks[firstLesson.id] || {}).reduce((sum, value) => sum + value.revision, 0), clientEventId: `model-title-${locale}-${mode}` });
        await page.locator('#root').evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({params:Promise.resolve({locale,slug:modeling.id})})));
        const title = page.locator(`[data-lesson-id="${firstLesson.id}"] h3 > span[title]`);
        const modelRow = page.locator(`[data-lesson-id="${firstLesson.id}"]`);
        const description = modelRow.locator('p[title]');
        assert.equal(await title.getAttribute('title'), 'State Spaces, Vector Spaces and Trajectories');
        assert.equal(await description.getAttribute('title'), firstLesson.summary);
        await page.evaluate(() => document.fonts.ready);
        for (const width of [1440, 1366, 1300, 1200, 1199, 1100, 1024, 801, 800, 700, 390, 320]) {
          await page.setViewportSize({width, height:1000});
          const geometry = await title.evaluate(element => ({ height: element.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(element).lineHeight), width: element.clientWidth, fullWidth: element.scrollWidth }));
          assert.ok(geometry.height <= geometry.lineHeight + 1, `${locale}/${width}: Lesson title stays on one line`);
          const layout = await modelRow.evaluate(row => {
            const heading = row.querySelector('h3')!, description = row.querySelector('p[title]')!, info = heading.parentElement!, status = row.querySelector('[data-lesson-bookmark]')!, action = row.querySelector('[data-course-cta-link]')!;
            const rect = (element: Element) => { const box = element.getBoundingClientRect();return { x:box.x, y:box.y, width:box.width, height:box.height }; };
            return { row:rect(row), info:rect(info), heading:rect(heading), description:rect(description), status:rect(status), action:rect(action), descriptionLine:parseFloat(getComputedStyle(description).lineHeight), ellipsis:getComputedStyle(description).textOverflow, statusFits:status.scrollWidth <= status.clientWidth + 1 };
          });
          assert.equal(layout.heading.width, layout.description.width, `${locale}/${width}: title and description share one Info column`);
          assert.ok(layout.info.x + layout.info.width <= layout.row.x + layout.row.width, `${locale}/${width}: Info stays within the Lesson row`);
          assert.equal(layout.heading.x, layout.description.x);
          assert.ok(layout.description.height <= layout.descriptionLine + 1);
          assert.equal(layout.ellipsis, 'ellipsis');
          assert.equal(layout.statusFits, true, `${locale}/${width}: progress text stays inside its column`);
          if (width >= 1200) {
            assert.ok(layout.info.x + layout.info.width + 15 <= layout.status.x, `${locale}/${width}: description and progress do not overlap`);
            assert.ok(layout.status.x + layout.status.width < layout.action.x, `${locale}/${width}: progress and action do not overlap`);
          } else {
            assert.ok(layout.status.y >= layout.info.y + layout.info.height, `${locale}/${width}: progress moves below description`);
            assert.ok(layout.action.y >= layout.info.y + layout.info.height, `${locale}/${width}: action moves below description`);
            assert.ok(layout.status.x + layout.status.width < layout.action.x, `${locale}/${width}: second row separates progress and action`);
          }
          if (width === 1440) {
            assert.equal(layout.row.width, 779, `${locale}/${mode}: two-column Lesson width`);
            assert.equal(layout.row.height, 80);
            assert.equal(layout.action.width, 100);
            assert.equal(layout.description.y - layout.heading.y, 25);
            assert.equal(await title.evaluate(element => getComputedStyle(element).textOverflow), "ellipsis");
            const edges = await page.locator('[data-syllabus]').evaluate(section => {
              const row = section.querySelector('article')!, toggle = section.querySelector('button[aria-expanded]')!;
              const contentRight = section.getBoundingClientRect().right - parseFloat(getComputedStyle(section).paddingRight);
              return { contentRight, rowRight: row.getBoundingClientRect().right, toggleRight: toggle.getBoundingClientRect().right };
            });
            assert.ok(edges.rowRight <= edges.contentRight + 1, `${locale}/${mode}: Lesson rows stay within the curriculum card`);
            assert.ok(Math.abs(edges.toggleRight - edges.contentRight) <= 1, `${locale}/${mode}: the curriculum toggle aligns with the card content edge`);
          }
          if (width === 390) assert.ok(layout.status.height <= 21, `${locale}/${mode}: bookmark status stays on one line at 390px`);
          if (width === 320) assert.ok(geometry.fullWidth > geometry.width, `${locale}: overflowing titles are ellipsised on narrow screens`);
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
          await page.screenshot({path:path.join(output,`modeling-life-title-${locale}-${mode}-${width}.png`),fullPage:true});
          if (width === 1440) await modelRow.screenshot({path:path.join(output,`figma-780-1799-${locale}-${mode}.png`)});
        }
      }
      // Match the reference node's completed/Review row using real service facts.
      const designUser = await verifiedUser(store, `figma-row-${locale}@example.test`);
      await buy(designUser.id, 'everything-pc-6');
      await store.recordStudyEvent({userId:designUser.id,courseId:modeling.id,lessonId:firstLesson.id,event:'complete',seconds:0,clientEventId:`figma-complete-${locale}`});
      const secondLesson = modeling.sections[0].lessons[1], secondText = secondLesson.contents!.find(content => content.type === 'text')!;
      const designBookmarks = await store.getLessonBookmarks(designUser.id, modeling.id);
      await store.saveLessonBookmark(designUser.id,{courseId:modeling.id,lessonId:secondLesson.id,mode:'text',contentId:secondText.id,paragraphId:`${secondText.id}:paragraph:0`,contentVersion:designBookmarks.versions[secondLesson.id].text,expectedRevision:0,expectedLessonRevision:0,clientEventId:`figma-current-${locale}`});
      context.user = designUser;
      await page.setViewportSize({width:1440,height:1000});
      await page.locator('#root').evaluate((element, html) => { element.innerHTML = html; }, renderToStaticMarkup(await render({params:Promise.resolve({locale,slug:modeling.id})})));
      const referenceRow = page.locator(`[data-lesson-id="${firstLesson.id}"]`);
      await referenceRow.locator('img').evaluate(image => (image as HTMLImageElement).decode());
      await page.evaluate(() => document.fonts.ready);
      await referenceRow.screenshot({path:path.join(output,`figma-780-1799-completed-${locale}.png`)});
      await page.close();
    }
  } finally { delete (globalThis as any).courseCardTest;await browser.close();await restore(); }
});
