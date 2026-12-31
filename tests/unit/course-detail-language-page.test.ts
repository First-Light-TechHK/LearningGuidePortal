import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isolate } from "../io/harness";
import { COURSE_ID, PREVIEW_LP, PRIVATE_LP, purchaseCourse, readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";
import type { LessonContent } from "../../contracts/lesson-content";
import type { ProductCourse } from "../../services/productStore";
import { getMessages } from "../../lib/i18n/messages";

const cwd = process.cwd();
let pageModule: Promise<(props: { params: Promise<{ locale: string; slug: string }>; searchParams?: Promise<{ lessonEntry?: string }> }) => Promise<unknown>> | undefined;
let learnModule: Promise<(props: { params: Promise<{ locale: string; courseId: string }>; searchParams: Promise<{ lessonId?: string; viewMode?: string; contentId?: string; resume?: string; modeSwitch?: string; autoplay?: string }> }) => Promise<unknown>> | undefined;
let publicLessonModule: Promise<(props: { params: Promise<{ locale: string; slug: string }>; searchParams: Promise<{ lessonId?: string; viewMode?: string; contentId?: string; resume?: string; modeSwitch?: string; autoplay?: string }> }) => Promise<unknown>> | undefined;

function loadPage() {
  pageModule ??= (async () => {
    const support = await import("../../services/courseDetailSupport");
    (globalThis as typeof globalThis & { courseDetailLanguageSupport?: typeof support }).courseDetailLanguageSupport = support;
    const bundle = await build({
      absWorkingDir: cwd,
      entryPoints: ["app/[locale]/portal/courses/[slug]/(detail)/page.tsx"],
      bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
      external: ["react/jsx-runtime"], loader: { ".css": "empty" },
      plugins: [{ name: "detail-page-dependencies", setup(builder) {
        builder.onResolve({ filter: /^(next\/|@\/services\/|@\/components\/portal\/|@\/repositories\/catalogueRows$)/ }, args =>
          ["@/services/courseCoverSigning", "@/components/portal/LessonAccessProblem"].includes(args.path)
            ? undefined : ({ path: args.path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents:
          args.path.endsWith(".css") ? "export default {}"
          : args.path.endsWith("productStore") ? `
            const store=()=>globalThis.courseDetailLanguagePage.store;
            export const getPortalContent=(...a)=>store().getPortalContent(...a);
            export const getCourseDetailView=(...a)=>store().getCourseDetailView(...a);
          `
          : args.path.endsWith("courseDetailSupport") ? `
            const support=()=>globalThis.courseDetailLanguageSupport;
            export const getCourseDetailLearning=(...a)=>support().getCourseDetailLearning(...a);
            export const getCourseDetailPlan=(...a)=>support().getCourseDetailPlan(...a);
          ` : args.path.endsWith("catalogueRows") ? "export const readCatalogueCategoryLabels=async()=>undefined"
          : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.courseDetailLanguagePage.user}"
          : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(){return ''}"
          : args.path === "next/navigation" ? "export function notFound(){throw new Error('not-found')};export function redirect(url){throw new Error('redirect:'+url)}"
          : args.path.startsWith("next/") ? "export default 'mock-ui'"
          : `export const ${args.path.split("/").pop()}='${args.path.endsWith("CourseLearningModeDialog") ? "mode-dialog" : "mock-ui"}';`
        }));
      } }],
    });
    const output = path.join(cwd, "test-results/course-detail-language/page.cjs");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, bundle.outputFiles[0].text);
    return createRequire(import.meta.url)(output).default;
  })();
  return pageModule;
}

function loadLearnPage() {
  learnModule ??= (async () => {
    const bundle = await build({
      absWorkingDir: cwd,
      entryPoints: ["app/[locale]/account/learn/[courseId]/page.tsx"],
      bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
      external: ["react/jsx-runtime"], loader: { ".css": "empty" },
      plugins: [{ name: "learn-page-dependencies", setup(builder) {
        builder.onResolve({ filter: /^(next\/|@\/services\/|@\/components\/portal\/)/ }, args =>
          ["@/services/courseCoverSigning", "@/services/lessonEntryPolicy", "@/components/portal/LessonAccessProblem"].includes(args.path)
            ? undefined : ({ path: args.path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents:
          args.path.endsWith("productStore") ? "export const readLessonSession=(...a)=>globalThis.courseDetailLanguagePage.store.readLessonSession(...a);export const getPortalContent=(...a)=>globalThis.courseDetailLanguagePage.store.getPortalContent(...a);"
          : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.courseDetailLanguagePage.user}"
          : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(){return ''}"
          : args.path.endsWith("lessonContent") ? "export function sanitiseLessonContents(contents){return contents}"
          : args.path.endsWith("courseMediaSigning") ? "export async function prepareCourseMediaReferences(contents){return {initial:contents,enriched:Promise.resolve(contents)}}; export async function signExplorationMedia(display){return display}"
          : args.path.endsWith("lessonSupplements") ? "export function lessonSupplements(){return {tutorOnline:false,courseware:undefined}}"
          : args.path.endsWith("CourseThumbnail") ? "export function courseImageFor(){return '/fallback.jpg'}"
          : args.path === "next/navigation" ? "export function notFound(){throw new Error('not-found')};export function redirect(url){throw new Error('redirect:'+url)}"
          : args.path === "next/image" ? "export default function Image(){return null}"
          : "export const PreviewLessonView=()=>null;export const PortalHeader=()=>null;export const PortalLanguageLink=()=>null;"
        }));
      } }],
    });
    const output = path.join(cwd, "test-results/course-detail-language/learn-page.cjs");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, bundle.outputFiles[0].text);
    return createRequire(import.meta.url)(output).default;
  })();
  return learnModule;
}

function loadPublicLessonPage() {
  publicLessonModule ??= (async () => {
    const bundle = await build({
      absWorkingDir: cwd,
      entryPoints: ["app/[locale]/portal/courses/[slug]/public-lesson/page.tsx"],
      bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
      external: ["react/jsx-runtime"], loader: { ".css": "empty" },
      plugins: [{ name: "public-lesson-dependencies", setup(builder) {
        builder.onResolve({ filter: /^(next\/|@\/services\/|@\/components\/portal\/)/ }, args =>
          ["@/services/courseCoverSigning", "@/services/lessonEntryPolicy", "@/components/portal/LessonAccessProblem"].includes(args.path)
            ? undefined : ({ path: args.path, namespace: "mock" }));
        builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents:
          args.path.endsWith("productStore") ? "export const readLessonSession=(...a)=>globalThis.courseDetailLanguagePage.store.readLessonSession(...a);export function publicFirstLesson(course){return globalThis.courseDetailLanguagePage.store.publicFirstLesson(course)};export const getPortalContent=(...a)=>globalThis.courseDetailLanguagePage.store.getPortalContent(...a)"
          : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.courseDetailLanguagePage.user}"
          : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(){return ''}"
          : args.path.endsWith("courseMediaSigning") ? "export async function prepareCourseMediaReferences(contents){return {initial:contents,enriched:Promise.resolve(contents)}}; export async function signExplorationMedia(display){return display}"
          : args.path.endsWith("lessonSupplements") ? "export function lessonSupplements(){return {tutorOnline:false,courseware:undefined}}; export function previewRecommendations(){return []}"
          : args.path.endsWith("textLessonPreview") ? "export function buildTextLessonPreview(lesson){return {contents:lesson.contents||[],body:lesson.body||'',textPreview:undefined}}"
          : args.path.endsWith("CourseThumbnail") ? "export function courseImageFor(){return '/fallback.jpg'}"
          : args.path === "next/navigation" ? "export function notFound(){throw new Error('not-found')};export function redirect(url){throw new Error('redirect:'+url)}"
          : args.path === "next/image" ? "export default function Image(){return null}"
          : args.path.includes("PreviewLessonView") ? "export const PreviewLessonView=()=>null;"
          : args.path.includes("PortalHeader") ? "export const PortalHeader=()=>null;"
          : args.path.includes("PortalLanguageLink") ? "export const PortalLanguageLink=()=>null;"
          : "export default ()=>null;"
        }));
      } }],
    });
    const output = path.join(cwd, "test-results/course-detail-language/public-lesson.cjs");
    await mkdir(path.dirname(output), { recursive: true });
    await writeFile(output, bundle.outputFiles[0].text);
    return createRequire(import.meta.url)(output).default;
  })();
  return publicLessonModule;
}

type TreeNode = { type?: unknown; props?: { children?: unknown; [key: string]: unknown } };

function descendants(value: unknown, found: TreeNode[] = []): TreeNode[] {
  if (!value || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (const item of value) descendants(item, found);
    return found;
  }
  const node = value as TreeNode;
  if (node.props || node.type) {
    found.push(node);
    descendants(node.props?.children, found);
  }
  return found;
}

function lessonRow(tree: unknown, lessonId: string) {
  const row = descendants(tree).find(node => node.props?.["data-lesson-id"] === lessonId);
  assert.ok(row, `lesson row ${lessonId} should render`);
  return row;
}

function lessonHref(tree: unknown, lessonId: string) {
  const link = descendants(lessonRow(tree, lessonId)).find(node => typeof node.props?.href === "string");
  assert.ok(link, `lesson row ${lessonId} should render an action link`);
  return link.props!.href as string;
}

function hasChooser(tree: unknown) {
  return descendants(tree).some(node => node.type === "mode-dialog");
}

function rowHasLastViewedTag(tree: unknown, lessonId: string, label: string) {
  return descendants(lessonRow(tree, lessonId)).some(node => node.props?.children === label);
}

const video = (id: string, url: string): LessonContent => ({ id, url, title: id, type: "video", mode: "lecture", nodes: [] });
const text = (id: string, html: string): LessonContent => ({ id, title: id, type: "text", mode: "lecture", html, nodes: [] });

async function makePartiallyTranslatedCourse() {
  const data = await readProductData();
  const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
  course.defaultContentLanguage = "en-GB";
  const [first, second] = course.sections[0].lessons;
  first.body = ""; first.contents = [];
  first.mediaByLanguage = { "en-GB": { contents: [video("l1-en-video", "/l1-en.mp4"), text("l1-en-text", "<p>One</p>")], durationSeconds: 8 } };
  second.body = ""; second.contents = [];
  second.mediaByLanguage = {
    "en-GB": { contents: [video("l2-en-video", "/l2-en.mp4"), text("l2-en-text", "<p>Two</p>")], durationSeconds: 8 },
    "zh-CN": { contents: [video("l2-zh-video", "/l2-zh.mp4"), text("l2-zh-text", "<p>二</p>")], durationSeconds: 8 },
  };
  await writeProductData(data);
}

async function makeEmptyVariantPartiallyTranslatedCourse() {
  const data = await readProductData();
  const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
  course.defaultContentLanguage = "en-GB";
  const [first, second] = course.sections[0].lessons;
  first.body = ""; first.contents = [];
  first.mediaByLanguage = {
    "en-GB": { contents: [video("l1-en-video", "/l1-en.mp4"), text("l1-en-text", "<p>One</p>")], durationSeconds: 8 },
    // Real Admin projections include an empty variant for each requested language.
    "zh-CN": { contents: [], durationSeconds: 0 },
  };
  second.body = ""; second.contents = [];
  second.mediaByLanguage = {
    "en-GB": { contents: [video("l2-en-video", "/l2-en.mp4"), text("l2-en-text", "<p>Two</p>")], durationSeconds: 8 },
    "zh-CN": { contents: [video("l2-zh-video", "/l2-zh.mp4")], durationSeconds: 8 },
  };
  await writeProductData(data);
  return { first, second };
}

test("course detail resolves a legacy mode preference on the requested site language instead of looping through entry", async () => {
  const renderPage = await loadPage();
  const { restore } = await isolate("course-detail-language-legacy-");
  try {
    const store = await import("../../services/productStore");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "detail-language-legacy@example.test");
    await purchaseCourse(store, user.id);
    await makePartiallyTranslatedCourse();
    const data = await readProductData();
    data.users.find((item: { id: string }) => item.id === user.id).courseLearningModePreferences = { [COURSE_ID]: { entitled: "video" } };
    await writeProductData(data);
    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;

    const zhDetail = await renderPage({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({}) });
    assert.equal(lessonHref(zhDetail, PRIVATE_LP), `/zh-CN/portal/courses/${COURSE_ID}?lessonEntry=${encodeURIComponent(PRIVATE_LP)}`,
      "a legacy default-language preference does not suppress the Chinese mode chooser");
    assert.equal(hasChooser(zhDetail), false, "opening details alone still does not prompt");
    const zhEntry = await renderPage({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({ lessonEntry: PRIVATE_LP }) });
    assert.equal(hasChooser(zhEntry), true, "lesson entry asks for a Chinese mode instead of redirecting into a loop");

    const enDetail = await renderPage({ params: Promise.resolve({ locale: "en-GB", slug: COURSE_ID }), searchParams: Promise.resolve({}) });
    assert.equal(lessonHref(enDetail, PRIVATE_LP), `/en-GB/account/learn/${COURSE_ID}?lessonId=${encodeURIComponent(PRIVATE_LP)}`,
      "the default-language site still honours the legacy preference");
  } finally { await restore(); }
});

test("course detail honours a non-default-language preference saved for the entry Lesson", async () => {
  const renderPage = await loadPage();
  const { restore } = await isolate("course-detail-language-preference-");
  try {
    const store = await import("../../services/productStore");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "detail-language-preference@example.test");
    await purchaseCourse(store, user.id);
    await makePartiallyTranslatedCourse();
    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;
    await store.saveCourseLearningMode(user.id, COURSE_ID, "text", PRIVATE_LP, "entitled", "entry", "zh-CN");

    const zhDetail = await renderPage({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({}) });
    assert.equal(lessonHref(zhDetail, PRIVATE_LP), `/zh-CN/account/learn/${COURSE_ID}?lessonId=${encodeURIComponent(PRIVATE_LP)}`,
      "a Chinese preference saved for the translated Lesson is found on the detail page");
    await assert.rejects(() => renderPage({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({ lessonEntry: PRIVATE_LP }) }),
      { message: `redirect:/zh-CN/account/learn/${COURSE_ID}?lessonId=${encodeURIComponent(PRIVATE_LP)}` },
      "entering the translated Lesson goes straight to learning without reopening the dialog");
    const zhFirstEntry = await renderPage({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({ lessonEntry: PREVIEW_LP }) });
    assert.equal(hasChooser(zhFirstEntry), true, "the untranslated first Lesson still follows its English track and asks for a mode");
  } finally { await restore(); }
});

test("course detail marks the last-viewed Lesson even when another Lesson is recommended", async () => {
  const renderPage = await loadPage();
  const { restore } = await isolate("course-detail-last-viewed-");
  try {
    const store = await import("../../services/productStore");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "detail-last-viewed@example.test");
    await purchaseCourse(store, user.id);
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "complete", seconds: 0, clientEventId: "detail-last-viewed-complete" });
    const page = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(page.lastViewedLessonId, PREVIEW_LP);
    assert.equal(page.recommendedLessonId, PRIVATE_LP);
    assert.equal(page.actionLessonId, PRIVATE_LP);
    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;

    const detail = await renderPage({ params: Promise.resolve({ locale: "en-GB", slug: COURSE_ID }), searchParams: Promise.resolve({}) });
    const label = getMessages("en-GB").courseDetailDesign.lastStudied;
    assert.equal(rowHasLastViewedTag(detail, PREVIEW_LP, label), true, "the completed last-viewed Lesson keeps the Last viewed marker");
    assert.equal(rowHasLastViewedTag(detail, PRIVATE_LP, label), false, "the recommended next Lesson is not marked as last viewed");
  } finally { await restore(); }
});

test("course detail marks Last viewed only in the current language track", async () => {
  const renderPage = await loadPage();
  const { restore } = await isolate("course-detail-last-viewed-language-");
  try {
    const store = await import("../../services/productStore");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "detail-last-viewed-language@example.test");
    await purchaseCourse(store, user.id);
    await makePartiallyTranslatedCourse();
    await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId: PRIVATE_LP, learningMode: "video", contentId: "l2-en-video", event: "open", seconds: 0, clientEventId: "detail-last-viewed-en-open" });

    const enPage = await store.getCoursePage(COURSE_ID, user.id, "en-GB");
    assert.equal(enPage.lastViewedLessonId, PRIVATE_LP);
    assert.equal(enPage.recommendedLessonId, PRIVATE_LP);
    const zhPage = await store.getCoursePage(COURSE_ID, user.id, "zh-CN");
    assert.equal(zhPage.lastViewedLessonId, null, "an English-track view does not mark the Chinese track");
    assert.equal(zhPage.recommendedLessonId, PREVIEW_LP, "the Chinese track recommends its first unfinished Lesson");

    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;
    const label = getMessages("en-GB").courseDetailDesign.lastStudied;
    const enDetail = await renderPage({ params: Promise.resolve({ locale: "en-GB", slug: COURSE_ID }), searchParams: Promise.resolve({}) });
    assert.equal(rowHasLastViewedTag(enDetail, PRIVATE_LP, label), true);
    assert.equal(rowHasLastViewedTag(enDetail, PREVIEW_LP, label), false);
    const zhDetail = await renderPage({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({}) });
    const zhLabel = getMessages("zh-CN").courseDetailDesign.lastStudied;
    assert.equal(rowHasLastViewedTag(zhDetail, PRIVATE_LP, label), false, "English Last viewed label is not shown on the Chinese page");
    assert.equal(rowHasLastViewedTag(zhDetail, PRIVATE_LP, zhLabel), false);
    assert.equal(rowHasLastViewedTag(zhDetail, PREVIEW_LP, zhLabel), false);
  } finally {
    await restore();
  }
});

test("detail and learning routes use the entry Lesson's effective language and open the mode chooser instead of redirect looping", async () => {
  const renderDetail = await loadPage();
  const renderLearn = await loadLearnPage();
  const { restore } = await isolate("course-detail-empty-variant-");
  try {
    const store = await import("../../services/productStore");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "detail-empty-variant@example.test");
    await purchaseCourse(store, user.id);
    const { first, second } = await makeEmptyVariantPartiallyTranslatedCourse();
    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;

    await assert.rejects(
      () => renderLearn({ params: Promise.resolve({ locale: "zh-CN", courseId: COURSE_ID }), searchParams: Promise.resolve({ lessonId: first.id }) }),
      { message: `redirect:/zh-CN/portal/courses/${COURSE_ID}?lessonEntry=${encodeURIComponent(first.id)}` },
      "the learning route asks for a mode in the untranslated Lesson's English effective track",
    );
    const entry = await renderDetail({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({ lessonEntry: first.id }) });
    assert.equal(hasChooser(entry), true, "the detail route shows the chooser instead of redirecting back to learning");

    const { previewLessonOutline } = await import("../../lib/previewLessonPresentation");
    const outline = previewLessonOutline((await store.getProductCourse(COURSE_ID))!, "zh-CN", true);
    assert.deepEqual(outline.find(item => item.id === first.id)?.modes, ["video", "text"], "an untranslated Lesson uses its effective English modes in the sidebar");
    assert.deepEqual(outline.find(item => item.id === second.id)?.modes, ["video", "text"], "a missing text mode falls back to the default English text alongside translated Chinese video");
    const session = await store.readLessonSession(COURSE_ID, user.id, "zh-CN", first.id);
    assert.ok(session.status === "available");
    assert.equal(session.mode, null, "entering the untranslated Lesson has no preselected mode");
  } finally { await restore(); }
});

test("routes without a Lesson parameter take mode entry from the first Lesson's effective language", async () => {
  const renderLearn = await loadLearnPage();
  const renderPublic = await loadPublicLessonPage();
  const { restore } = await isolate("entry-lesson-effective-language-");
  try {
    const store = await import("../../services/productStore");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "entry-lesson-language@example.test");
    await purchaseCourse(store, user.id);
    const { first, second } = await makeEmptyVariantPartiallyTranslatedCourse();
    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;

    await store.saveCourseLearningMode(user.id, COURSE_ID, "video", second.id, "entitled", "entry", "zh-CN");
    const courseTrack = await store.readLessonSession(COURSE_ID, user.id, "zh-CN");
    assert.ok(courseTrack.status === "available");
    assert.equal(courseTrack.preferredMode, "video", "the course-wide Chinese track knows the saved Video preference");

    await assert.rejects(
      () => renderLearn({ params: Promise.resolve({ locale: "zh-CN", courseId: COURSE_ID }), searchParams: Promise.resolve({}) }),
      { message: `redirect:/zh-CN/portal/courses/${COURSE_ID}?lessonEntry=${encodeURIComponent(first.id)}` },
      "the no-Lesson learning URL asks for a mode on the first Lesson's English effective track",
    );
    await assert.rejects(
      () => renderPublic({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({}) }),
      { message: `redirect:/zh-CN/portal/courses/${COURSE_ID}?lessonEntry=${encodeURIComponent(first.id)}` },
      "the entitled no-Lesson public-lesson URL uses the same first-Lesson entry",
    );
    await assert.rejects(
      () => renderPublic({ params: Promise.resolve({ locale: "zh-CN", slug: COURSE_ID }), searchParams: Promise.resolve({ lessonId: first.id }) }),
      { message: `redirect:/zh-CN/portal/courses/${COURSE_ID}?lessonEntry=${encodeURIComponent(first.id)}` },
      "the explicit first-Lesson public-lesson URL agrees with the default entry",
    );

    const translated = await renderLearn({ params: Promise.resolve({ locale: "zh-CN", courseId: COURSE_ID }), searchParams: Promise.resolve({ lessonId: second.id }) });
    const preview = descendants(translated).find(node => node.props?.learningLanguage !== undefined);
    assert.equal(preview?.props?.learningLanguage, "zh-CN", "the translated Lesson keeps its Chinese effective language");
    assert.equal(preview?.props?.preferredMode, "video", "the translated Lesson enters with the saved Chinese Video preference");
  } finally { await restore(); }
});

test("My Learning and course detail share the legacy current-Lesson fallback for Last viewed and recommendation", async () => {
  const renderPage = await loadPage();
  const { restore } = await isolate("course-detail-legacy-last-viewed-");
  try {
    const store = await import("../../services/productStore");
    const { getOverviewDisplay } = await import("../../services/overviewDisplay");
    (globalThis as unknown as { courseDetailLanguagePage: unknown }).courseDetailLanguagePage = { store, user: null };
    const user = await verifiedUser(store, "detail-legacy-last-viewed@example.test");
    await purchaseCourse(store, user.id);
    const data = await readProductData();
    const course: ProductCourse = data.courses.find((item: ProductCourse) => item.id === COURSE_ID);
    course.defaultContentLanguage = "en-GB";
    const [first, second] = course.sections[0].lessons;
    first.body = "First body"; first.contents = []; first.mediaByLanguage = undefined;
    second.body = "Second body"; second.contents = []; second.mediaByLanguage = undefined;
    await writeProductData(data);
    const legacy = await readProductData();
    legacy.studyRecords.push({
      id: "legacy-last-viewed-record", userId: user.id, courseId: COURSE_ID, accessContext: "entitled",
      startedAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
      currentLessonId: second.id,
      knowledgePositions: { text: { lessonId: second.id, contentId: null } },
      totalSeconds: 0, progress: 0, completedAt: null,
      lessonBookmarksByLanguage: {
        "en-GB": {
          [second.id]: {
            text: {
              mode: "text", contentId: null, paragraphId: "body:paragraph:0", language: "en-GB",
              contentVersion: "stale-after-republication", revision: 1, updatedAt: "2026-01-01T00:00:00.000Z",
              clientEventId: "legacy-stale-bookmark",
            },
          },
        },
      },
    });
    await writeProductData(legacy);
    (globalThis as unknown as { courseDetailLanguagePage: { user: unknown } }).courseDetailLanguagePage.user = user;
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const page = await store.getCoursePage(COURSE_ID, user.id, locale);
      assert.equal(page.lastViewedLessonId, second.id, `${locale}: detail uses the visible legacy current Lesson`);
      assert.equal(page.recommendedLessonId, second.id, `${locale}: detail recommends the legacy current Lesson`);
      const card = (await getOverviewDisplay(user.id, user.nickname, locale)).courses.find(item => item.courseId === COURSE_ID);
      assert.ok(card, `${locale}: My Learning renders the card`);
      assert.equal(card.lessonId, page.recommendedLessonId, `${locale}: My Learning and detail recommend the same Lesson`);
      assert.equal(card.href, `/${locale}/account/learn/${COURSE_ID}?lessonId=${encodeURIComponent(second.id)}`);
      assert.equal(card.bookmark, null, `${locale}: the outdated checkpoint is not advertised`);
      const detail = await renderPage({ params: Promise.resolve({ locale, slug: COURSE_ID }), searchParams: Promise.resolve({}) });
      const label = getMessages(locale).courseDetailDesign.lastStudied;
      assert.equal(rowHasLastViewedTag(detail, second.id, label), true, `${locale}: detail marks the same Lesson as Last viewed`);
      assert.equal(rowHasLastViewedTag(detail, first.id, label), false);
      const primaryAction = descendants(lessonRow(detail, second.id)).find(node => node.props?.actionLessonId !== undefined);
      assert.equal(primaryAction?.props?.primaryLessonId, second.id, `${locale}: the legacy current Lesson is the solid primary entry`);
      assert.equal(primaryAction?.props?.href, `/${locale}/account/learn/${COURSE_ID}?lessonId=${encodeURIComponent(second.id)}`, `${locale}: detail primary entry matches My Learning Continue`);
      assert.equal(descendants(detail).some(node => node.props?.["data-lesson-bookmark"] === second.id), false, `${locale}: the stale checkpoint is not rendered`);
    }
  } finally { await restore(); }
});
