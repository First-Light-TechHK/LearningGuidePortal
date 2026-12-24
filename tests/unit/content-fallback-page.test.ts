import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { defaultPortalContent } from "../../lib/portalContent";

const cwd = process.cwd();

type PageState = {
  session: Record<string, unknown>;
  user: unknown;
  publicLesson: (course: { sections: Array<{ lessons: unknown[] }> }) => unknown;
};
type PreviewTree = {
  type?: unknown;
  props?: {
    lesson?: { title?: string; contents?: Array<{ id: string }> };
    description?: string;
    learningLanguage?: string;
    locale?: string;
    outline?: Array<{ title?: string }>;
    [key: string]: unknown;
  };
  children?: unknown;
};

function createLoader(entryPoint: string, outputName: string) {
  let loaded: Promise<PageState extends never ? never : unknown> | undefined;
  return () => {
    loaded ??= (async () => {
      const bundle = await build({
        absWorkingDir: cwd,
        entryPoints: [entryPoint],
        bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
        external: ["react/jsx-runtime"], loader: { ".css": "empty" },
        plugins: [{ name: "content-fallback-page-dependencies", setup(builder) {
          const mocked = new Set([
            "next/navigation", "next/image",
            "@/services/productStore", "@/services/productAuth", "@/services/courseCoverSigning",
            "@/services/lessonContent", "@/services/courseMediaSigning", "@/services/lessonSupplements",
            "@/services/textLessonPreview",
            "@/components/portal/CourseThumbnail", "@/components/portal/PreviewLessonView",
            "@/components/portal/PortalHeader", "@/components/portal/LessonAccessProblem",
          ]);
          builder.onResolve({ filter: /^(next\/|@\/)/ }, args =>
            mocked.has(args.path) ? { path: args.path, namespace: "mock" } : undefined);
          builder.onLoad({ filter: /.*/, namespace: "mock" }, args => ({ contents:
            args.path.endsWith("/productStore") ? `
              export const readLessonSession=(...a)=>globalThis.contentFallbackPage.readLessonSession(...a);
              export function publicFirstLesson(course){return globalThis.contentFallbackPage.publicLesson(course)}
              export function getPortalContent(){return globalThis.contentFallbackPage.portal}
            `
            : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return globalThis.contentFallbackPage.user}"
            : args.path.endsWith("courseCoverSigning") ? "export async function signCourseCover(){return '/cover.jpg'}"
            : args.path.endsWith("lessonContent") ? "export function sanitiseLessonContents(contents){return contents}"
            : args.path.endsWith("courseMediaSigning") ? "export async function prepareCourseMediaReferences(contents){return {initial:contents,enriched:Promise.resolve(contents)}}; export async function signExplorationMedia(display){return display}"
            : args.path.endsWith("lessonSupplements") ? "export function lessonSupplements(){return {tutorOnline:false,courseware:undefined}}; export function previewRecommendations(){return []}"
            : args.path.endsWith("textLessonPreview") ? "export function buildTextLessonPreview(lesson){return {contents:lesson.contents||[],body:lesson.body||'',textPreview:undefined}}"
            : args.path.endsWith("CourseThumbnail") ? "export function courseImageFor(){return '/fallback.jpg'}"
            : args.path.includes("PreviewLessonView") ? "export const PreviewLessonView='preview-lesson-view';"
            : args.path.includes("PortalHeader") ? "export const PortalHeader='portal-header';"
            : args.path.includes("LessonAccessProblem") ? "export const LessonAccessProblem='lesson-access-problem';"
            : args.path === "next/navigation" ? "export function notFound(){throw new Error('not-found')};export function redirect(url){throw new Error('redirect:'+url)};export function usePathname(){return '/'};export function useSearchParams(){return new URLSearchParams()}"
            : "export default ()=>null;"
          }));
        } }],
      });
      const output = path.join(cwd, "test-results/content-fallback-page", outputName);
      await mkdir(path.dirname(output), { recursive: true });
      await writeFile(output, bundle.outputFiles[0].text);
      return createRequire(import.meta.url)(output).default;
    })();
    return loaded;
  };
}

const loadLearnPage = createLoader("app/[locale]/account/learn/[courseId]/page.tsx", "learn.cjs");
const loadPublicLessonPage = createLoader("app/[locale]/portal/courses/[slug]/public-lesson/page.tsx", "public-lesson.cjs");

function descendants(value: unknown, found: PreviewTree[] = []): PreviewTree[] {
  if (!value || typeof value !== "object") return found;
  if (Array.isArray(value)) {
    for (const item of value) descendants(item, found);
    return found;
  }
  const node = value as PreviewTree;
  if (node.type) {
    found.push(node);
    descendants(node.children, found);
    const childProps = node.props?.children;
    if (childProps !== undefined && childProps !== node.children) descendants(childProps, found);
  }
  return found;
}

function previewProps(tree: unknown) {
  const node = descendants(tree).find(item => item.type === "preview-lesson-view");
  assert.ok(node?.props, "PreviewLessonView should receive the localized lesson props");
  return node.props;
}

function fixture() {
  const video = { id: "en-video", type: "video", mode: "lecture", title: "English video", url: "/en.mp4", nodes: [] };
  const text = { id: "en-text", type: "text", mode: "lecture", title: "English text", html: "<p>English point</p>", nodes: [] };
  const lesson = {
    id: "lesson-1",
    title: "English lesson",
    titlesByLanguage: { "en-GB": "English lesson", "zh-CN": "中文标题" },
    summary: "English summary",
    body: "", durationMinutes: 1, isPublic: true,
    contents: [],
    mediaByLanguage: {
      "en-GB": { summary: "English summary", durationSeconds: 60, contents: [video, text] },
      "zh-CN": { summary: "中文简介", durationSeconds: null, contents: [] },
    },
  };
  const course = {
    id: "course-1", slug: "course-1", title: "Course",
    titlesByLanguage: { "en-GB": "Course", "zh-CN": "课程" },
    defaultContentLanguage: "en-GB", learningLanguages: ["en-GB", "zh-CN"],
    category: "Science", status: "published", cover: "/cover.jpg", thumbnailPath: null,
    sections: [{ id: "all", title: "Lessons", lessons: [lesson] }],
    origin: "admin", adminCourseId: "admin-course-1", adminPublishedVersionId: "v1",
    adminDetailSyncedAt: new Date().toISOString(),
  };
  const session = {
    status: "available", course, entitled: true, bookmarkSnapshot: undefined,
    mode: "video", preferredMode: null, completion: { completedLessonIds: [], completedContentIds: [] },
  };
  return { course, lesson, session };
}

test("learn and public-lesson pages localize lesson metadata to the site locale while keeping the effective English contents", async () => {
  const renderLearn = await loadLearnPage() as (props: unknown) => Promise<unknown>;
  const renderPublic = await loadPublicLessonPage() as (props: unknown) => Promise<unknown>;
  const { course, lesson, session } = fixture();
  const state: PageState & { readLessonSession: (...args: unknown[]) => unknown; portal: unknown } = {
    session,
    user: { id: "user-1", nickname: "Learner" },
    publicLesson: () => lesson,
    readLessonSession: () => session,
    portal: { categories: defaultPortalContent.categories },
  };
  (globalThis as unknown as { contentFallbackPage: unknown }).contentFallbackPage = state;
  try {
    const learn = previewProps(await renderLearn({
      params: Promise.resolve({ locale: "zh-CN", courseId: course.id }),
      searchParams: Promise.resolve({ lessonId: lesson.id }),
    }));
    const publicLesson = previewProps(await renderPublic({
      params: Promise.resolve({ locale: "zh-CN", slug: course.id }),
      searchParams: Promise.resolve({}),
    }));
    for (const [name, props] of [["learn", learn], ["public-lesson", publicLesson]] as const) {
      assert.equal(props.locale, "zh-CN", `${name} UI stays in the site locale`);
      assert.equal(props.learningLanguage, "en-GB", `${name} uses the effective English learning language`);
      assert.equal(props.lesson?.title, "中文标题", `${name} heading uses the translated title`);
      assert.equal(props.description, "中文简介", `${name} description uses the translated summary`);
      assert.equal(props.outline?.[0]?.title, "中文标题", `${name} outline uses the translated title`);
      assert.equal(props.category, "Science", `${name} category link keeps the catalogue id`);
      assert.equal(props.categoryLabel, "科学", `${name} breadcrumb uses the localized category label`);
      assert.deepEqual(props.lesson?.contents?.map(item => item.id), ["en-video", "en-text"], `${name} keeps the English fallback contents`);
    }
  } finally {
    delete (globalThis as unknown as { contentFallbackPage?: unknown }).contentFallbackPage;
  }
});
