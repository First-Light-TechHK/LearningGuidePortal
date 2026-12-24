import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { defaultPortalContent } from "../../lib/portalContent";

test("public Lesson server props exclude hidden text and media before signing, and only live access receives the complete Lesson", async () => {
  const course = { id: "course", slug: "course", title: "Course", category: "Science", status: "published", sections: [{ lessons: [{ id: "public", title: "Lesson", body: "LEGACY-SECRET", isPublic: true, durationMinutes: 2, contents: [1, 2, 3].map(index => ({ id: `text-${index}`, title: `Point ${index}`, type: "text", mode: "lecture", html: `<p>POINT-${index}-SECRET</p>`, nodes: index === 3 ? [{ id: "hidden-exhibit", title: "Hidden", type: "image", url: "https://media.test/hidden-image.jpg", triggerTime: 0 }] : [] })) }, { id: "private", title: "Private", isPublic: false, body: "PRIVATE-SECRET", contents: [] }] }] };
  const state = { user: { id: "user", nickname: "Learner" } as unknown, allowed: false, course: course as unknown, signed: [] as unknown[], preferredMode: null as string | null, recommendationRequests: [] as unknown[], pending: null as Promise<void> | null, badCover: false, coursewareRequests: [] as string[][], lessonArgs: null as unknown[] | null, portal: { categories: defaultPortalContent.categories } };
  (globalThis as unknown as { textPreviewRoute: unknown }).textPreviewRoute = state;
  const bundle = await build({ entryPoints: ["app/[locale]/portal/courses/[slug]/public-lesson/page.tsx"], bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", external: ["react/jsx-runtime"], plugins: [{ name: "route-dependencies", setup(b) {
    b.onResolve({ filter: /next\/navigation|services\/(productStore|productAuth|courseMediaSigning|courseware|persistence\/s3)$|components\/portal\/(PreviewLessonView|PortalLanguageLink|CourseThumbnail)$/ }, args => ({ path: args.path, namespace: "mock" }));
    b.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents:
      args.path === "next/navigation" ? "export function redirect(url){throw new Error('redirect:'+url)};export function notFound(){throw new Error('not-found')}"
      : args.path.endsWith("productStore") ? "export async function getPortalContent(){return globalThis.textPreviewRoute.portal};export async function readLessonSession(...args){const state=globalThis.textPreviewRoute;state.lessonArgs=args;return {status:'available',course:state.course,entitled:state.allowed,bookmarkSnapshot:state.allowed?{bookmarks:{},versions:{}}:undefined,mode:'text',preferredMode:state.preferredMode,completion:{completedLessonIds:[],completedContentIds:[]}}};export function publicFirstLesson(course){return course.sections[0].lessons[0]};export async function listPreviewCourseRecommendations(course){globalThis.textPreviewRoute.recommendationRequests.push(course);await globalThis.textPreviewRoute.pending;return [{id:'same',title:'Same category',cover:'/same.jpg'},{id:'other',title:'Other category'}]}"
      : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.textPreviewRoute.user}"
      : args.path.endsWith("courseMediaSigning") ? "export async function signExplorationMedia(display){return display} export async function prepareCourseMediaReferences(value){globalThis.textPreviewRoute.signed.push(value);return {initial:value,enriched:Promise.resolve(value)}}"
      : args.path.endsWith("courseware") ? "export async function publishedCourseware(course,lesson){globalThis.textPreviewRoute.coursewareRequests.push([course,lesson]);return []}"
      : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(url){if(globalThis.textPreviewRoute.badCover && url==='/same.jpg')throw new Error('signing failed');return url}"
      : args.path.endsWith("CourseThumbnail") ? "export function courseImageFor(){return '/fallback.jpg'}"
      : "export const PreviewLessonView=()=>null;export const PortalLanguageLink=()=>null;" }));
  } }] });
  await mkdir("test-results/text-preview", { recursive: true });
  const filename = path.resolve("test-results/text-preview/route.cjs"); await writeFile(filename, bundle.outputFiles[0].text);
  const route = createRequire(import.meta.url)(filename).default;
  const invoke = (locale = "en-GB", lessonId = "public", contentId?: string) => route({ params: Promise.resolve({ locale, slug: "course" }), searchParams: Promise.resolve({ lessonId, viewMode: "text", contentId }) });
  for (const locale of ["en-GB", "zh-CN"]) {
    const coursewareRequestCount = state.coursewareRequests.length;
    let release!: () => void;
    state.pending = new Promise<void>(resolve => { release = resolve; });
    const rendering = invoke(locale);
    const result = await Promise.race([rendering, new Promise<null>(resolve => setImmediate(() => resolve(null)))]);
    release();
    state.pending = null;
    assert.ok(result, "the preview lesson must render before recommendations resolve");
    assert.deepEqual(state.lessonArgs,["course","user",locale,"public"],"the public route resolves the requested Lesson's entry mode");
    const props = result.props.children.props;
    assert.equal(props.learningHeader, false, "visitor preview keeps the compact ReadingNavigation instead of the immersive header");
    assert.deepEqual(await props.mediaContents, props.lesson.contents);
    assert.equal(props.entitled, false); assert.equal(props.textPreview.rule, "first-point"); assert.equal(props.nextHref, null);
    assert.equal(props.category, "Science", "the category link keeps the catalogue id");
    assert.equal(props.categoryLabel, locale === "zh-CN" ? "科学" : "Science", "the visitor breadcrumb displays the localized category label");
    assert.equal(state.recommendationRequests.at(-1), course);
    assert.deepEqual(await props.trialGate.recommendations, [
      { title: "Same category", href: `/${locale}/portal/courses/same`, image: "/same.jpg" },
      { title: "Other category", href: `/${locale}/portal/courses/other`, image: "/fallback.jpg" }
    ]);
    assert.doesNotMatch(JSON.stringify(props), /POINT-[23]-SECRET|LEGACY-SECRET|hidden-image/);
    assert.ok(!JSON.stringify(state.signed).includes("hidden-image"), "locked media must be removed before issuing signatures");
    const positioned = (await invoke(locale, "public", "text-2")).props.children.props;
    assert.equal(positioned.initialContentId, "text-2", "the preview route retains the server-selected mode position");
    assert.doesNotMatch(JSON.stringify(positioned.lesson), /POINT-[23]-SECRET/);
    assert.equal(state.coursewareRequests.length, coursewareRequestCount);
    state.preferredMode = "video";
    const explicitVideo = (await route({ params: Promise.resolve({ locale, slug: "course" }), searchParams: Promise.resolve({ lessonId: "public", viewMode: "video", autoplay: "1" }) }));
    assert.equal(explicitVideo.props.children.props.autoPlayVideo, true, "an explicit Video entry may autoplay");
    const resumedVideo = (await route({ params: Promise.resolve({ locale, slug: "course" }), searchParams: Promise.resolve({ lessonId: "public", viewMode: "video", autoplay: "1", resume: "1" }) }));
    assert.equal(resumedVideo.props.children.props.autoPlayVideo, false, "a visitor language switch resumes without autoplaying again");
    state.preferredMode = null;
    state.allowed = true;
    state.preferredMode = "video";
    const requestCount = state.recommendationRequests.length;
    const entitledResult = await invoke(locale);
    const entitled = entitledResult.props.children.props;
    assert.equal(entitled.learningHeader, true, "entitled public-lesson renders the immersive LearningHeader");
    assert.equal(entitled.category, "Science");
    assert.equal(entitled.categoryLabel, locale === "zh-CN" ? "科学" : "Science", "the entitled breadcrumb displays the localized category label");
    assert.equal(entitled.textPreview, undefined); assert.equal(entitled.trialGate, undefined); assert.match(JSON.stringify(entitled.lesson), /POINT-3-SECRET/);
    assert.equal(state.recommendationRequests.length, requestCount);
    assert.deepEqual(state.coursewareRequests.slice(coursewareRequestCount), [["course", "public"]]);
    assert.equal(entitled.preferredMode, "text");
    assert.equal(entitled.preferredCourseMode, "video", "the authorised public route preserves the preference through a text-only Lesson");
    assert.equal(entitled.nextHref, `/${locale}/account/learn/course?lessonId=private`);
    state.allowed = false; state.signed = []; state.preferredMode = null;
  }
  state.course = { ...course, category: "Society", origin: "admin" };
  const adminSociety = (await invoke("zh-CN")).props.children.props;
  assert.equal(adminSociety.category, "Society");
  assert.equal(adminSociety.categoryLabel, "社会", "admin Society courses use the catalogue fallback label");
  state.course = { ...course, category: undefined };
  const uncategorised = (await invoke("zh-CN")).props.children.props;
  assert.equal(uncategorised.category, "European Humanities", "a missing category falls back like the course detail page");
  assert.equal(uncategorised.categoryLabel, "欧洲人文");
  state.course = course;
  state.badCover = true;
  const covers = await (await invoke()).props.children.props.trialGate.recommendations;
  assert.equal(covers[0].image, null);
  assert.equal(covers[1].image, "/fallback.jpg");
  const unavailable = Promise.withResolvers<void>();
  state.pending = unavailable.promise;
  const failed = (await invoke()).props.children.props.trialGate;
  unavailable.reject(new Error("catalogue unavailable"));
  assert.equal(await failed.recommendations, null);
  const stalled = Promise.withResolvers<void>();
  state.pending = stalled.promise;
  const slow = (await invoke()).props.children.props.trialGate;
  const keepAlive = setTimeout(() => stalled.resolve(), 6000);
  try {
    assert.equal(await slow.recommendations, null, "deadlines must close the pending stream");
  } finally {
    clearTimeout(keepAlive);
    stalled.resolve();
  }
  state.user = null; await assert.rejects(invoke(), /redirect:.*sign-in/);
  state.user = { id: "user" }; await assert.rejects(invoke("en-GB", "private"), /not-found/);
  state.course = { ...course, status: "draft" }; await assert.rejects(invoke(), /not-found/);
  delete (globalThis as unknown as { textPreviewRoute?: unknown }).textPreviewRoute;
});
