import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import path from "node:path";
import { selectDiscoveryBanner } from "../../lib/discoveryBanner";
import { getMessages } from "../../lib/i18n/messages";
import type { AdminDiscoveryBanner } from "../../services/adminCatalogue";

const localized = {
  "en-GB": { headline: "EN headline", subheading: "EN subheading", buttonLabel: "EN button" },
  "zh-CN": { headline: "中文标题", subheading: "中文副标题", buttonLabel: "中文按钮" },
};

test("selectDiscoveryBanner matches Admin mirrors by adminCourseId and selects the current locale", () => {
  const courses = [
    { id: "local-quintus", slug: "quintus-horatius-flaccus", title: "Legacy" },
    { id: "admin-banner-uuid", slug: "local-decoy", title: "Local decoy" },
    { id: "mirror-course", slug: "mirror", title: "Mirror", adminCourseId: "admin-banner-uuid", origin: "admin" as const },
    { id: "other-mirror", slug: "other", title: "Other", adminCourseId: "admin-other", origin: "admin" as const },
  ];
  const config: AdminDiscoveryBanner = { published: true, banner: { courseId: "admin-banner-uuid", localized } };

  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", config), {
    kind: "admin",
    banner: {
      course: courses[2],
      headline: "EN headline",
      subheading: "EN subheading",
      buttonLabel: "EN button",
    },
  });
  assert.deepEqual(selectDiscoveryBanner(courses, "zh-CN", config), {
    kind: "admin",
    banner: {
      course: courses[2],
      headline: "中文标题",
      subheading: "中文副标题",
      buttonLabel: "中文按钮",
    },
  });
});

test("selectDiscoveryBanner hides unpublished, null, missing-course and missing-copy banners", () => {
  const courses = [
    { id: "local-quintus", slug: "quintus-horatius-flaccus", title: "Legacy" },
    { id: "admin-banner-uuid", slug: "local-decoy", title: "Local decoy" },
    { id: "mirror-course", slug: "mirror", title: "Mirror", adminCourseId: "admin-banner-uuid", origin: "admin" as const },
  ];
  const banner = { courseId: "admin-banner-uuid", localized };
  const hidden = { kind: "admin", banner: null } as const;

  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", { published: false, banner }), hidden);
  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", { published: true, banner: null }), hidden);
  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", undefined), hidden);
  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", { published: true, banner: { ...banner, courseId: "missing" } }), hidden);
  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", { published: true, banner: { ...banner, courseId: "local-quintus" } }), hidden,
    "a local course id must not satisfy an Admin course UUID");

  const missingLocale = { published: true, banner: { courseId: "admin-banner-uuid", localized: { "en-GB": localized["en-GB"] } } } as unknown as AdminDiscoveryBanner;
  assert.deepEqual(selectDiscoveryBanner(courses, "zh-CN", missingLocale), hidden);
  const en = selectDiscoveryBanner(courses, "en-GB", missingLocale);
  assert.equal(en.kind === "admin" ? en.banner?.headline : undefined, "EN headline");

  const emptyCopy = { published: true, banner: { courseId: "admin-banner-uuid", localized: { ...localized, "zh-CN": { ...localized["zh-CN"], headline: " " } } } };
  assert.deepEqual(selectDiscoveryBanner(courses, "zh-CN", emptyCopy), hidden);
  const nonStringCopy = { published: true, banner: { courseId: "admin-banner-uuid", localized: { ...localized, "en-GB": { ...localized["en-GB"], subheading: 9 } } } } as unknown as AdminDiscoveryBanner;
  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", nonStringCopy), hidden);
  const missingCourseId = { published: true, banner: { localized } } as unknown as AdminDiscoveryBanner;
  assert.deepEqual(selectDiscoveryBanner(courses, "en-GB", missingCourseId), hidden);
});

type PageCourse = {
  id: string;
  slug: string;
  title: string;
  adminCourseId?: string;
  origin?: "admin";
  category: string;
  cover?: string;
  thumbnailPath?: string | null;
  sections: unknown[];
};

const pageBannerLocalized = {
  "en-GB": { headline: "Admin banner EN", subheading: "Admin subheading EN", buttonLabel: "Admin CTA EN" },
  "zh-CN": { headline: "Admin 中文标题", subheading: "Admin 中文副标题", buttonLabel: "Admin 中文按钮" },
};
const validDiscovery: AdminDiscoveryBanner = {
  published: true,
  banner: { courseId: "admin-banner-uuid", localized: pageBannerLocalized },
};

const pageCourses: PageCourse[] = [
  { id: "local-quintus", slug: "quintus-horatius-flaccus", title: "Legacy featured", category: "European Humanities", cover: "legacy-cover", thumbnailPath: "legacy-thumb", sections: [] },
  { id: "admin-banner-uuid", slug: "local-decoy", title: "Local decoy", category: "Science", cover: "decoy-cover", sections: [] },
  { id: "mirror-banner", slug: "banner-course", title: "Banner course", adminCourseId: "admin-banner-uuid", origin: "admin", category: "Science", cover: "banner-cover", sections: [] },
  { id: "local-other", slug: "local-other", title: "Local other", category: "European Humanities", cover: "", sections: [] },
];

type DiscoveryFixture = {
  adminEnabled: boolean;
  courses: PageCourse[];
  discovery: AdminDiscoveryBanner | "error";
  calls: number;
  user: { id: string; nickname?: string; avatarPath?: string | null } | null;
  entitled: boolean;
  entitlementCalls: Array<[string, string]>;
  categories: Array<{ id: string; labels: { "en-GB": string; "zh-CN": string } }>;
};

type LoadedPage = (props: {
  params: Promise<{ locale: string }>;
  searchParams: Promise<{ category?: string | string[] }>;
}) => Promise<ReactElement>;

function makeFixture(overrides: Partial<DiscoveryFixture> = {}): DiscoveryFixture {
  return {
    adminEnabled: true,
    courses: pageCourses,
    discovery: validDiscovery,
    calls: 0,
    user: null,
    entitled: false,
    entitlementCalls: [],
    categories: [{ id: "Science", labels: { "en-GB": "Science", "zh-CN": "科学" } }],
    ...overrides,
  };
}

function setFixture(fixture: DiscoveryFixture) {
  (globalThis as typeof globalThis & { portalDiscoveryFixture?: DiscoveryFixture }).portalDiscoveryFixture = fixture;
}

async function renderCourses(page: LoadedPage, state: DiscoveryFixture, options: { locale?: "en-GB" | "zh-CN"; category?: string | string[] } = {}) {
  setFixture(state);
  const html = renderToStaticMarkup(await page({
    params: Promise.resolve({ locale: options.locale ?? "en-GB" }),
    searchParams: Promise.resolve({ category: options.category }),
  }));
  const cardIds = [...html.matchAll(/<article class="portal-course-card" data-course-id="([^"]+)"/g)].map(match => match[1]);
  return { html, cardIds };
}

function hero(html: string) {
  const section = html.match(/<section class="courses-design-hero">([\s\S]*?)<\/section>/);
  assert.ok(section, "expected a courses-design-hero section");
  const content = section[1]!;
  const button = content.match(/<a[^>]*class="portal-button"[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
  assert.ok(button, "expected the hero CTA link");
  return {
    title: content.match(/<h1>([^<]*)<\/h1>/)?.[1],
    description: content.match(/<p>([^<]*)<\/p>/)?.[1],
    href: button[1]!,
    buttonLabel: button[2]!,
  };
}

test("catalogue page renders Admin Discovery Banner and preserves category links", async t => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await mkdir(path.join(projectRoot, "test-results"), { recursive: true });
  const directory = await mkdtemp(path.join(projectRoot, "test-results", "portal-discovery-banner-"));
  const bundle = await build({
    entryPoints: [path.join(projectRoot, "app/[locale]/portal/courses/page.tsx")],
    bundle: true,
    write: false,
    outfile: path.join(directory, "page.cjs"),
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime", "/portal/*"],
    loader: { ".css": "local-css" },
    tsconfig: path.join(projectRoot, "tsconfig.json"),
    plugins: [{ name: "discovery-page-fixtures", setup(b) {
      b.onResolve({ filter: /^(next\/(?:link|image)|@\/services\/(?:productStore|productAuth|adminCatalogue|courseCoverSigning)$|@\/repositories\/catalogueRows$|@\/lib\/catalogueCategories$|@\/components\/portal\/(?:PortalFooter|PortalHeader|StreamedContent|CatalogueCourseCard)$)/ }, args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => {
        const contents = args.path === "next/link"
          ? "import React from 'react';export default function Link({prefetch,...props}){return React.createElement('a',props)}"
          : args.path === "next/image"
            ? "import React from 'react';export default function Image({unoptimized,...props}){return React.createElement('img',props)}"
            : args.path.endsWith("productStore")
              ? `export async function listPublishedCourses(){return globalThis.portalDiscoveryFixture.courses} export async function getPortalContent(){return {categories:globalThis.portalDiscoveryFixture.categories}} export async function checkEntitlement(userId,courseId){const state=globalThis.portalDiscoveryFixture;state.entitlementCalls.push([userId,courseId]);return {allowed:Boolean(state.entitled)}}`
              : args.path.endsWith("productAuth")
                ? "export const currentProductUser=async()=>globalThis.portalDiscoveryFixture.user"
                : args.path.endsWith("adminCatalogue")
                  ? `export const adminCatalogueEnabled=()=>globalThis.portalDiscoveryFixture.adminEnabled;export async function getDiscoveryBanner(){const state=globalThis.portalDiscoveryFixture;state.calls++;if(state.discovery==='error')throw Object.assign(new Error('Admin discovery unavailable'),{kind:'http',status:404});return state.discovery}export async function getPopularCourseIds(){return {published:false,courseIds:[]}}`
                  : args.path.endsWith("courseCoverSigning")
                    ? "export async function signCourseCover(src){return src?'signed:'+src:src}"
                    : args.path.endsWith("catalogueRows")
                      ? "export const readCatalogueCategoryLabels=async()=>undefined"
                    : args.path.endsWith("catalogueCategories")
                      ? "export function catalogueCategories(categories){return categories}"
                      : args.path.endsWith("CatalogueCourseCard")
                        ? "import React from 'react';export function CatalogueCourseCard({course,category,locale}){return React.createElement('article',{className:'portal-course-card','data-course-id':course.id,'data-category':category,'data-cover':course.cover,'data-thumbnail':String(course.thumbnailPath)},React.createElement('a',{href:'/'+locale+'/portal/courses/'+course.id},course.title))}"
                        : args.path.endsWith("StreamedContent")
                          ? "import React from 'react';export const StreamedContent=({children})=>React.createElement(React.Fragment,null,children)"
                          : "export const PortalFooter=()=>null, PortalHeader=()=>null;";
        return { contents };
      });
    } }],
  });
  const compiled = bundle.outputFiles.find(file => file.path.endsWith(".cjs"));
  assert.ok(compiled);
  const filename = path.join(directory, "page.cjs");
  await writeFile(filename, compiled.text);
  const page = createRequire(import.meta.url)(filename).default as LoadedPage;
  try {
    const visitorState = makeFixture();
    const visitor = await renderCourses(page, visitorState, { locale: "en-GB" });
    const visitorHero = hero(visitor.html);
    assert.equal(visitorHero.title, "Admin banner EN");
    assert.equal(visitorHero.description, "Admin subheading EN");
    assert.equal(visitorHero.buttonLabel, "Admin CTA EN");
    assert.equal(visitorHero.href, "/en-GB/portal/courses/mirror-banner/public-lesson");
    assert.equal(visitorState.calls, 1);
    assert.equal(visitorState.entitlementCalls.length, 0, "a visitor does not need an entitlement lookup");
    assert.equal(visitor.html.includes("Courses that everyone is interested in."), false);
    assert.equal(visitor.html.includes("Trending this month"), false);
    assert.deepEqual(visitor.cardIds, pageCourses.map(course => course.id), "course cards still render in catalogue order");
    assert.match(visitor.html, /data-course-id="mirror-banner" data-category="Science" data-cover="signed:banner-cover" data-thumbnail="null"/);
    assert.match(visitor.html, /href="\/en-GB\/portal\/courses\?category=All"/);
    assert.match(visitor.html, /href="\/en-GB\/portal\/courses\?category=Science"/);

    const zhState = makeFixture();
    const zh = await renderCourses(page, zhState, { locale: "zh-CN" });
    const zhHero = hero(zh.html);
    assert.equal(zhHero.title, "Admin 中文标题");
    assert.equal(zhHero.description, "Admin 中文副标题");
    assert.equal(zhHero.buttonLabel, "Admin 中文按钮");
    assert.equal(zhHero.href, "/zh-CN/portal/courses/mirror-banner/public-lesson");
    assert.equal(zhState.calls, 1);

    const enrolledState = makeFixture({ user: { id: "user-1", nickname: "Learner" }, entitled: true });
    const enrolled = await renderCourses(page, enrolledState, { locale: "en-GB" });
    const enrolledHero = hero(enrolled.html);
    assert.equal(enrolledHero.href, "/en-GB/account/learn/mirror-banner");
    assert.equal(enrolledHero.buttonLabel, "Admin CTA EN");
    assert.deepEqual(enrolledState.entitlementCalls, [["user-1", "mirror-banner"]], "entitlement is checked against the Portal mirror id");

    const hiddenCases: Array<[string, AdminDiscoveryBanner | "error"]> = [
      ["banner null", { published: true, banner: null }],
      ["never published", { published: false, banner: null }],
      ["unknown course", { published: true, banner: { courseId: "missing-admin-uuid", localized: pageBannerLocalized } }],
      ["projection failure", "error"],
    ];
    for (const [name, discovery] of hiddenCases) {
      const state = makeFixture({ discovery });
      const rendered = await renderCourses(page, state, { locale: "en-GB" });
      assert.equal(rendered.html.includes("courses-design-hero"), false, `${name} hides the hero`);
      assert.equal(rendered.html.includes("Courses that everyone is interested in."), false, `${name} never falls back to legacy copy`);
      assert.equal(rendered.html.includes("Trending this month"), false, `${name} never falls back to the legacy course`);
      assert.equal(state.calls, 1, `${name} reads the Admin projection once`);
      assert.deepEqual(rendered.cardIds, pageCourses.map(course => course.id), `${name} keeps the course list working`);
    }

    const filteredState = makeFixture({ discovery: { published: true, banner: null } });
    const filtered = await renderCourses(page, filteredState, { locale: "en-GB", category: "Science" });
    assert.equal(filtered.html.includes("courses-design-hero"), false);
    assert.deepEqual(filtered.cardIds, ["admin-banner-uuid", "mirror-banner"], "category filtering still applies");

    const scienceIds = ["admin-banner-uuid", "mirror-banner"];
    const checks = [
      { locale: "en-GB", query: "science", ids: scienceIds, selected: "Science" },
      { locale: "zh-CN", query: [" SCIENCE ", "All"], ids: scienceIds, selected: "科学" },
      { locale: "en-GB", query: ["All", "Science"], ids: pageCourses.map(course => course.id), selected: getMessages("en-GB").portal.allCategories },
      { locale: "zh-CN", query: " ", ids: pageCourses.map(course => course.id), selected: getMessages("zh-CN").portal.allCategories },
      { locale: "en-GB", query: "unknown-category", ids: [], selected: undefined },
    ] as const;
    for (const { locale, query, ids, selected } of checks) {
      await t.test("category URL value " + JSON.stringify(query), async () => {
        const category = typeof query === "string" ? query : [...query];
        const result = await renderCourses(page, makeFixture(), { locale, category });
        assert.deepEqual(result.cardIds, ids);
        const selectedLinks = [...result.html.matchAll(/<a[^>]*aria-current="page"[^>]*>([^<]+)<\/a>/g)];
        assert.deepEqual(selectedLinks.map(link => link[1]), selected === undefined ? [] : [selected]);
      });
    }

    const storeVisitorState = makeFixture({ adminEnabled: false, discovery: validDiscovery });
    const storeVisitor = await renderCourses(page, storeVisitorState, { locale: "en-GB" });
    const enCopy = getMessages("en-GB").portal;
    const storeHero = hero(storeVisitor.html);
    assert.equal(storeVisitorState.calls, 0, "store mode never calls the Admin endpoint");
    assert.equal(storeHero.title, enCopy.coursesHeroTitle);
    assert.equal(storeHero.description, enCopy.coursesHeroDescription);
    assert.equal(storeHero.buttonLabel, enCopy.startPreview);
    assert.equal(storeHero.href, "/en-GB/portal/courses/local-quintus/public-lesson");
    assert.equal(storeVisitor.html.includes("Admin banner EN"), false);
    assert.deepEqual(storeVisitor.cardIds, pageCourses.map(course => course.id));

    const storeEnrolledState = makeFixture({ adminEnabled: false, discovery: validDiscovery, user: { id: "user-1" }, entitled: true });
    const storeEnrolled = await renderCourses(page, storeEnrolledState, { locale: "zh-CN" });
    const zhCopy = getMessages("zh-CN").portal;
    const storeEnrolledHero = hero(storeEnrolled.html);
    assert.equal(storeEnrolledState.calls, 0, "store mode ignores Admin even for entitled learners");
    assert.equal(storeEnrolledHero.title, zhCopy.coursesHeroTitle);
    assert.equal(storeEnrolledHero.description, zhCopy.coursesHeroDescription);
    assert.equal(storeEnrolledHero.buttonLabel, zhCopy.featuredLearningCta);
    assert.equal(storeEnrolledHero.href, "/zh-CN/account/learn/local-quintus");
    assert.deepEqual(storeEnrolledState.entitlementCalls, [["user-1", "local-quintus"]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
    delete (globalThis as typeof globalThis & { portalDiscoveryFixture?: DiscoveryFixture }).portalDiscoveryFixture;
  }
});
