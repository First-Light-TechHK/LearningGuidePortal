import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build, stop } from "esbuild";
import { createRequire } from "node:module";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getMessages } from "../../lib/i18n/messages";
import type { OverviewDisplay } from "../../contracts/overview-display";
import type { ProductCourse, ProductLesson } from "../../services/productStore";
import { readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";

const root = process.cwd();
const originalCwd = process.cwd();
const originalStorageBackend = process.env.STORAGE_BACKEND;
const originalEnvironment = { ...process.env };
let isolatedCwd: string;
let store: typeof import("../../services/productStore");
let getOverviewDisplay: typeof import("../../services/overviewDisplay").getOverviewDisplay;

before(async () => {
  isolatedCwd = await mkdtemp(path.join(tmpdir(), "lg-my-learning-states-"));
  process.chdir(isolatedCwd);
  Object.assign(process.env, { STORAGE_BACKEND: "local", APP_ENV: "DEV", PAYMENT_MODE: "demo" });
  store = await import("../../services/productStore");
  ({ getOverviewDisplay } = await import("../../services/overviewDisplay"));
});

after(async () => {
  stop();
  process.chdir(originalCwd);
  process.env = originalEnvironment;
  if (originalStorageBackend === undefined) delete process.env.STORAGE_BACKEND;
  else process.env.STORAGE_BACKEND = originalStorageBackend;
  if (isolatedCwd && path.dirname(isolatedCwd) === tmpdir()) {
    await rm(isolatedCwd, { recursive: true, force: true });
  }
});

const textPoint = (id: string, html: string) => ({ id, title: id, type: "text" as const, mode: "lecture" as const, html, nodes: [] });

async function createBilingualCourse(id: string, secondBilingual = false) {
  const data = await readProductData();
  const template = data.courses.find((item: ProductCourse) => item.id === "epicureanism");
  const course: ProductCourse = {
    ...structuredClone(template),
    id, slug: id, title: "Bilingual course", status: "published", defaultContentLanguage: "en-GB",
  };
  const makeLesson = (number: 1 | 2, bilingual: boolean): ProductLesson => ({
    id: `${id}-lesson-${number}`,
    title: number === 1 ? "First English" : "Second English",
    titlesByLanguage: {
      "en-GB": number === 1 ? "First English" : "Second English",
      "zh-CN": number === 1 ? "第一课中文" : "第二课中文",
    },
    isPublic: number === 1,
    durationMinutes: 8,
    body: "",
    contents: [],
    mediaByLanguage: {
      "en-GB": { contents: [textPoint(`${id}-l${number}-en`, `<p>English ${number}</p>`)], durationSeconds: 8 },
      ...(bilingual ? { "zh-CN": { contents: [textPoint(`${id}-l${number}-zh`, `<p>中文 ${number}</p>`)], durationSeconds: 8 } } : {}),
    },
  });
  course.sections = [{ id: `${id}-section`, title: "Section", lessons: [makeLesson(1, true), makeLesson(2, secondBilingual)] }];
  data.courses.push(course);
  await writeProductData(data);
  return course;
}

async function buyEverything(userId: string) {
  const { quote } = await store.createQuote(userId, "everything-pc-6");
  await store.completeDemoCheckout(userId, quote.id);
}

async function checkpoint(userId: string, courseId: string, lessonId: string, contentId: string, language?: "en-GB" | "zh-CN", clientEventId = `${courseId}-${lessonId}-${language || "default"}`) {
  const snapshot = await store.getLessonBookmarks(userId, courseId, language);
  const current = snapshot.bookmarks[lessonId]?.text;
  return store.saveLessonBookmark(userId, {
    courseId, lessonId, mode: "text", contentId, language,
    contentVersion: snapshot.versions[lessonId].text,
    expectedRevision: current?.revision || 0,
    expectedLessonRevision: Object.values(snapshot.bookmarks[lessonId] || {}).reduce((sum, item) => sum + item.revision, 0),
    paragraphId: `${contentId}:paragraph:0`, clientEventId,
  });
}

function cardFor(display: OverviewDisplay, courseId: string) {
  return display.courses.find(card => card.courseId === courseId);
}

test("My Learning Continue learning opens the recommended Lesson and Review course opens Course detail", async () => {
  const user = await verifiedUser(store, "states-continue@example.test");
  await buyEverything(user.id);
  const course = await createBilingualCourse("states-continue");

  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: course.sections[0].lessons[0].id, learningMode: "text", contentId: "states-continue-l1-en", event: "open", seconds: 0, clientEventId: "states-open-l1" });
  let card = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.ok(card);
  assert.equal(card.action, "start");
  assert.equal(card.learningState, "not_started");
  assert.equal(card.lessonId, course.sections[0].lessons[0].id);
  assert.equal(card.currentLesson, 1);
  assert.equal(card.lessonTitle, "First English");
  assert.equal(card.bookmark, null, "a Lesson without a checkpoint shows Not started");
  assert.equal(card.href, `/en-GB/account/learn/${course.id}?lessonId=${encodeURIComponent(course.sections[0].lessons[0].id)}`);

  await checkpoint(user.id, course.id, course.sections[0].lessons[0].id, "states-continue-l1-en");
  card = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.equal(card?.action, "resume");
  assert.equal(card?.bookmark?.mode, "text");
  assert.equal(card?.bookmark?.lpNumber, "1.1");
  assert.equal(card?.href, `/en-GB/account/learn/${course.id}?lessonId=${encodeURIComponent(course.sections[0].lessons[0].id)}`);

  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: course.sections[0].lessons[0].id, learningMode: "text", contentId: "states-continue-l1-en", event: "complete", seconds: 0, clientEventId: "states-complete-l1" });
  card = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.equal(card?.action, "resume");
  assert.equal(card?.learningState, "in_progress");
  assert.equal(card?.lessonId, course.sections[0].lessons[1].id, "a completed last-viewed Lesson recommends the next unfinished one");
  assert.equal(card?.currentLesson, 2);
  assert.equal(card?.lessonTitle, "Second English");
  assert.equal(card?.bookmark, null, "the next Lesson has no checkpoint yet and shows Not started");
  assert.equal(card?.href, `/en-GB/account/learn/${course.id}?lessonId=${encodeURIComponent(course.sections[0].lessons[1].id)}`);

  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: course.sections[0].lessons[1].id, learningMode: "text", contentId: "states-continue-l2-en", event: "complete", seconds: 0, clientEventId: "states-complete-l2" });
  card = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.equal(card?.action, "review");
  assert.equal(card?.learningState, "completed");
  assert.equal(card?.lessonId, null);
  assert.equal(card?.currentLesson, null);
  assert.equal(card?.lessonTitle, null);
  assert.equal(card?.bookmark, null);
  assert.equal(card?.href, `/en-GB/portal/courses/${course.id}`, "Review course opens Course detail");
});

test("an expired started course stays visible as expired and directs to View plans", async () => {
  const user = await verifiedUser(store, "states-expired@example.test");
  await buyEverything(user.id);
  const course = await createBilingualCourse("states-expired");
  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: course.sections[0].lessons[0].id, learningMode: "text", contentId: "states-expired-l1-en", event: "open", seconds: 0, clientEventId: "states-expired-open" });
  await checkpoint(user.id, course.id, course.sections[0].lessons[0].id, "states-expired-l1-en", "en-GB", "states-expired-checkpoint");
  const data = await readProductData();
  for (const row of [...data.subscriptions, ...data.entitlements].filter((item: { userId: string }) => item.userId === user.id)) row.validTo = "2020-01-01T00:00:00Z";
  await writeProductData(data);

  for (const locale of ["en-GB", "zh-CN"] as const) {
    const card = cardFor(await getOverviewDisplay(user.id, user.nickname, locale), course.id);
    assert.ok(card, `${locale}: expired started course remains on My Learning`);
    assert.equal(card.expired, true);
    assert.equal(card.action, "plans");
    assert.equal(card.href, `/${locale}/subscription?courseId=${encodeURIComponent(course.id)}`);
    assert.equal(card.lessonId, null, "an expired card carries no Continue target");
    assert.equal(card.bookmark, null);
    assert.equal(card.learningState !== "completed", true);
  }
});

test("exhausting a preview is not shown as an expired plan", async () => {
  const user = await verifiedUser(store, "states-preview-limit@example.test");
  await buyEverything(user.id);
  const course = await createBilingualCourse("states-preview-limit");
  const preview = course.sections[0].lessons[0];
  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: preview.id, learningMode: "text", contentId: "states-preview-limit-l1-en", event: "open", seconds: 0, clientEventId: "states-preview-open" });
  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: preview.id, learningMode: "text", contentId: "states-preview-limit-l1-en", event: "complete", seconds: 0, clientEventId: "states-preview-complete" });
  const data = await readProductData();
  data.subscriptions = data.subscriptions.filter((row: { userId: string }) => row.userId !== user.id);
  data.entitlements = data.entitlements.filter((row: { userId: string }) => row.userId !== user.id);
  await writeProductData(data);

  const card = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.ok(card);
  assert.equal(card.action, "plans", "a finished preview still directs to plans");
  assert.equal(card.expired, undefined, "no ended plan means no expired hint");
  assert.equal(card.href, `/en-GB/subscription?courseId=${encodeURIComponent(course.id)}`);
});

test("switching site language shows that language track without merging the other language's progress", async () => {
  const user = await verifiedUser(store, "states-language@example.test");
  await buyEverything(user.id);
  const course = await createBilingualCourse("states-language", true);
  const first = course.sections[0].lessons[0];
  const second = course.sections[0].lessons[1];

  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: first.id, learningMode: "text", contentId: "states-language-l1-en", event: "open", seconds: 0, clientEventId: "states-lang-en-open" });
  await checkpoint(user.id, course.id, first.id, "states-language-l1-en", "en-GB", "states-lang-en-checkpoint");

  let zh = cardFor(await getOverviewDisplay(user.id, user.nickname, "zh-CN"), course.id);
  assert.ok(zh);
  assert.equal(zh.learningState, "not_started", "English progress is not merged into the Chinese track");
  assert.equal(zh.action, "start");
  assert.equal(zh.lessonId, first.id);
  assert.equal(zh.currentLesson, 1);
  assert.equal(zh.lessonTitle, "第一课中文");
  assert.equal(zh.bookmark, null, "the Chinese card starts at Lesson 1 Not started");
  assert.equal(zh.href, `/zh-CN/account/learn/${course.id}?lessonId=${encodeURIComponent(first.id)}`);

  const en = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.equal(en?.bookmark?.mode, "text", "the English checkpoint is retained after reading the Chinese track");
  assert.equal(en?.lessonId, first.id);

  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: first.id, learningMode: "text", contentId: "states-language-l1-en", event: "complete", seconds: 0, clientEventId: "states-lang-en-complete-1" });
  let enAfter = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.equal(enAfter?.lessonId, second.id, "the English track advances to Lesson 2");
  assert.equal(enAfter?.lessonTitle, "Second English");

  await store.recordStudyEvent({ userId: user.id, courseId: course.id, lessonId: second.id, learningMode: "text", contentId: "states-language-l2-en", event: "complete", seconds: 0, clientEventId: "states-lang-en-complete-2" });
  enAfter = cardFor(await getOverviewDisplay(user.id, user.nickname, "en-GB"), course.id);
  assert.equal(enAfter?.action, "review");
  zh = cardFor(await getOverviewDisplay(user.id, user.nickname, "zh-CN"), course.id);
  assert.equal(zh?.learningState === "completed", false, "English completions do not complete the Chinese track");
  assert.equal(zh?.action !== "review", true);
  assert.equal(zh?.lessonId, first.id, "the Chinese track still recommends the unfinished first Lesson");
  assert.equal(zh?.bookmark, null);
});

async function loadRouteComponent(entry: string, name: string) {
  const directory = path.join(root, "test-results/my-learning-states");
  await mkdir(directory, { recursive: true });
  const output = path.join(directory, `${name}.cjs`);
  const bundle = await build({
    absWorkingDir: root,
    entryPoints: [entry],
    bundle: true, write: false, outfile: output, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react/jsx-runtime"],
    loader: { ".css": "local-css" },
    plugins: [{ name: "route-navigation", setup(builder) {
      builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next/navigation", namespace: "nav" }));
      builder.onLoad({ filter: /.*/, namespace: "nav" }, () => ({ contents: "export function useParams(){return {locale: globalThis.__myLearningStateLocale}};" }));
    } }],
  });
  await writeFile(output, bundle.outputFiles.find(file => file.path.endsWith(".cjs"))!.text);
  return createRequire(import.meta.url)(output).default as ComponentType<Record<string, unknown>>;
}

test("loading boundaries wrap only their own route page and stay below auth guards", () => {
  assert.equal(existsSync(path.join(root, "app/[locale]/portal/courses/[slug]/loading.tsx")), false,
    "public-lesson and understanding must remain outside the course detail loading boundary");
  assert.equal(existsSync(path.join(root, "app/[locale]/portal/courses/[slug]/(detail)/loading.tsx")), true);
  assert.equal(existsSync(path.join(root, "app/[locale]/account/my-learning/(overview)/layout.tsx")), true,
    "the My Learning sign-in guard must run above its loading boundary");
});

test("My Learning loading and error routes keep the shell busy or alert without falling back to the empty state", async () => {
  const Loading = await loadRouteComponent("app/[locale]/account/my-learning/(overview)/loading.tsx", "my-learning-loading");
  const ErrorRoute = await loadRouteComponent("app/[locale]/account/my-learning/(overview)/error.tsx", "my-learning-error");
  const CourseLoading = await loadRouteComponent("app/[locale]/portal/courses/[slug]/(detail)/loading.tsx", "course-detail-loading");
  for (const locale of ["en-GB", "zh-CN"] as const) {
    (globalThis as unknown as { __myLearningStateLocale: string }).__myLearningStateLocale = locale;
    const copy = getMessages(locale);
    const loadingHtml = renderToStaticMarkup(createElement(Loading));
    assert.match(loadingHtml, /aria-busy="true"/);
    assert.match(loadingHtml, /data-my-learning-loading/);
    assert.ok(loadingHtml.includes(copy.overviewV1.loading), `${locale}: loading copy is localized`);
    assert.ok(!loadingHtml.includes(copy.overviewV1.empty.title), `${locale}: loading never renders the empty state`);
    assert.ok(!loadingHtml.includes(copy.overviewV1.empty.description));

    const errorHtml = renderToStaticMarkup(createElement(ErrorRoute, { error: new Error("store unavailable"), reset: () => undefined }));
    assert.match(errorHtml, /role="alert"/);
    assert.ok(errorHtml.includes(copy.overviewDesign.progressUnavailable), `${locale}: the load error is announced`);
    assert.match(errorHtml, /<button[^>]*type="button"[^>]*>/);
    assert.ok(errorHtml.includes(copy.overviewV1.retry), `${locale}: retry action is localized`);
    assert.ok(!errorHtml.includes(copy.overviewV1.empty.title), `${locale}: an error must not downgrade to the empty state`);
    assert.ok(!errorHtml.includes(copy.overviewV1.empty.description));
    assert.ok(!errorHtml.includes(copy.overviewV1.empty.action));

    const courseLoadingHtml = renderToStaticMarkup(createElement(CourseLoading));
    assert.match(courseLoadingHtml, /aria-busy="true"/);
    assert.match(courseLoadingHtml, /data-course-loading/);
    assert.ok(courseLoadingHtml.includes(copy.overviewV1.loading), `${locale}: course loading copy is localized`);
    assert.ok(!courseLoadingHtml.includes(copy.courseDetailDesign.curriculum), `${locale}: the course skeleton does not leak loaded content`);
    if (locale === "zh-CN") assert.ok(!loadingHtml.includes("Loading"), "Chinese loading state has no English residue");
  }
});
