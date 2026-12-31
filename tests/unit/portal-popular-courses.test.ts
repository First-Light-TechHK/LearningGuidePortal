import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import path from "node:path";
import { fallbackPopularCourses, homePopularCourses, selectPopularCourses } from "../../lib/popularCourses";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";
import { isolate } from "../io/harness";

type Candidate = { id: string; adminCourseId?: string };

function ids(courses: Candidate[]) {
  return courses.map(course => course.id);
}

test("selectPopularCourses follows Admin order by adminCourseId and ignores unknown ids", () => {
  const courses: Candidate[] = [
    { id: "oldest" },
    { id: "mirror-b", adminCourseId: "B" },
    { id: "local-new" },
    { id: "mirror-a", adminCourseId: "A" },
    { id: "mirror-c", adminCourseId: "C" },
    { id: "mirror-d", adminCourseId: "D" },
    { id: "mirror-e", adminCourseId: "E" },
    { id: "mirror-f", adminCourseId: "F" },
  ];
  const fallback = fallbackPopularCourses(courses);
  assert.deepEqual(ids(fallback), ["mirror-f", "mirror-e", "mirror-d", "mirror-c", "mirror-a", "local-new"]);

  assert.deepEqual(ids(selectPopularCourses(courses, { published: true, courseIds: ["C", "unknown", "A", "B"] })), ["mirror-c", "mirror-a", "mirror-b"]);
  assert.deepEqual(ids(selectPopularCourses(courses, { published: true, courseIds: ["B", "B", "A"] })), ["mirror-b", "mirror-a"]);
  assert.deepEqual(ids(selectPopularCourses(courses, { published: true, courseIds: ["B", "A", "C", "D", "E", "F", "B"] })),
    ["mirror-b", "mirror-a", "mirror-c", "mirror-d", "mirror-e", "mirror-f"], "at most six configured courses are shown");

  assert.deepEqual(ids(selectPopularCourses(courses, { published: false, courseIds: ["C"] })), ids(fallback), "unpublished configuration falls back");
  assert.deepEqual(ids(selectPopularCourses(courses, { published: true, courseIds: ["missing"] })), ids(fallback), "no known id falls back");
  assert.deepEqual(ids(selectPopularCourses(courses, { published: true, courseIds: [] })), ids(fallback), "empty configuration falls back");
  assert.deepEqual(ids(selectPopularCourses([], { published: true, courseIds: ["A"] })), []);
});

type PageCourse = {
  id: string;
  slug: string;
  title: string;
  adminCourseId?: string;
  origin?: "admin";
  category: string;
  sections: unknown[];
};

type PopularFixture = {
  adminEnabled: boolean;
  courses: PageCourse[];
  popular: { published: boolean; courseIds: string[] } | "error";
  calls: number;
};

const pageCourses: PageCourse[] = [
  { id: "local-old", slug: "local-old", title: "Old local", category: "European Humanities", sections: [] },
  { id: "mirror-b-key", slug: "beta", title: "Beta", adminCourseId: "admin-b", origin: "admin", category: "Science", sections: [] },
  { id: "local-new", slug: "local-new", title: "New local", category: "European Humanities", sections: [] },
  { id: "mirror-a-key", slug: "alpha", title: "Alpha", adminCourseId: "admin-a", origin: "admin", category: "Science", sections: [] },
];
const legacyOrder = ["mirror-a-key", "local-new", "mirror-b-key", "local-old"];

type LoadedPage = (props: { params: Promise<{ locale: string }> }) => Promise<ReactElement>;

async function renderHome(page: LoadedPage, fixture: PopularFixture) {
  (globalThis as typeof globalThis & { portalPopularFixture?: PopularFixture }).portalPopularFixture = fixture;
  const html = renderToStaticMarkup(await page({ params: Promise.resolve({ locale: "en-GB" }) }));
  const ids = [...html.matchAll(/<article class="home-course-card" data-course-id="([^"]+)"/g)].map(match => match[1]);
  return { html, ids };
}

test("home page renders Popular Courses from Admin's published order and falls back otherwise", async () => {
  await mkdir(path.join(process.cwd(), "test-results"), { recursive: true });
  const directory = await mkdtemp(path.join(process.cwd(), "test-results", "portal-popular-courses-"));
  const bundle = await build({
    entryPoints: ["app/[locale]/portal/page.tsx"], bundle: true, write: false,
    outfile: path.join(directory, "page.cjs"), platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react/jsx-runtime", "/portal/*"], loader: { ".css": "local-css" },
    plugins: [{ name: "popular-page-fixtures", setup(b) {
      b.onResolve({ filter: /^(next\/|@\/services\/(productStore|productAuth|adminCatalogue|persistence\/s3)$|@\/components\/portal\/(PortalFooter|PortalHeader|BannerCarousel|BannerSlides)$)/ }, args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => {
        const contents = args.path.endsWith("productStore") ? "export async function listPublishedCourses(){return globalThis.portalPopularFixture.courses} export async function getPortalContent(){return {categories:[],banners:{'en-GB':[],'zh-CN':[]}}}"
          : args.path.endsWith("productAuth") ? "export const currentProductUser=async()=>null"
          : args.path.endsWith("adminCatalogue") ? "export const adminCatalogueEnabled=()=>globalThis.portalPopularFixture.adminEnabled; export async function getPopularCourseIds(){const state=globalThis.portalPopularFixture;state.calls++;if(state.popular==='error')throw Object.assign(new Error('Admin popular unavailable'),{kind:'http',status:404});return state.popular} export async function getHomeBanners(){return {published:false,slides:null}}"
          : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(src){return src}"
          : args.path === "next/image" ? "import React from 'react';export default function Image({unoptimized,...props}){return React.createElement('img',props)}"
          : args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...props}){return React.createElement('a',props)}"
          : "export const PortalFooter=()=>null, PortalHeader=()=>null, BannerCarousel=()=>null, BannerSlides=()=>null;";
        return { contents };
      });
    } }],
  });
  const compiled = bundle.outputFiles.find(file => file.path.endsWith(".cjs"))!;
  const filename = path.join(directory, "page.cjs");
  await writeFile(filename, compiled.text);
  const page = createRequire(import.meta.url)(filename).default as LoadedPage;
  const fixture = (overrides: Partial<PopularFixture>): PopularFixture => ({
    adminEnabled: true, courses: pageCourses, popular: { published: false, courseIds: [] }, calls: 0, ...overrides,
  });
  try {
    const configured = fixture({ popular: { published: true, courseIds: ["admin-b", "admin-a"] } });
    assert.deepEqual((await renderHome(page, configured)).ids, ["mirror-b-key", "mirror-a-key"],
      "published configuration selects courses by adminCourseId in Admin order");
    assert.equal(configured.calls, 1);
    await renderHome(page, configured);
    assert.equal(configured.calls, 2, "each home render reads the current operational selection");

    const unknown = fixture({ popular: { published: true, courseIds: ["missing", "admin-a", "admin-b"] } });
    assert.deepEqual((await renderHome(page, unknown)).ids, ["mirror-a-key", "mirror-b-key"],
      "unknown ids are ignored and known ids keep their Admin order");

    const noMatch = fixture({ popular: { published: true, courseIds: ["missing"] } });
    assert.deepEqual((await renderHome(page, noMatch)).ids, legacyOrder, "an entirely unmatched configuration falls back");

    const unpublished = fixture({ popular: { published: false, courseIds: ["admin-b"] } });
    assert.deepEqual((await renderHome(page, unpublished)).ids, legacyOrder, "an unpublished configuration falls back");

    const unavailable = fixture({ popular: "error" });
    const failed = await renderHome(page, unavailable);
    assert.deepEqual(failed.ids, legacyOrder, "an unavailable endpoint falls back without breaking the page");
    assert.match(failed.html, /Popular courses|热门课程/);

    const storeMode = fixture({ adminEnabled: false, popular: { published: true, courseIds: ["admin-b", "admin-a"] } });
    assert.deepEqual((await renderHome(page, storeMode)).ids, legacyOrder, "store mode ignores the Admin operational endpoint");
    assert.equal(storeMode.calls, 0, "store mode never calls the Admin operational endpoint");

    const localOnly = fixture({
      courses: pageCourses.filter(course => !course.adminCourseId),
      popular: { published: true, courseIds: ["admin-b"] },
    });
    assert.deepEqual((await renderHome(page, localOnly)).ids, ["local-new", "local-old"], "local store courses keep the fallback");
    assert.equal(localOnly.calls, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
    delete (globalThis as typeof globalThis & { portalPopularFixture?: PopularFixture }).portalPopularFixture;
  }
});

test("homePopularCourses applies Admin order against the mirrored store and keeps store mode local", async () => {
  const { restore } = await isolate("lg-popular-courses-");
  const originalFetch = globalThis.fetch;
  try {
    Object.assign(process.env, {
      PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://admin.sandbox.test",
      ADMIN_PORTAL_API_TOKEN: "service-token", ADMIN_PORTAL_CACHE_TTL_SECONDS: "0",
    });
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    const rows = [
      { id: "admin-b", slug: "beta", title: "Beta", category: "Science" },
      { id: "admin-a", slug: "alpha", title: "Alpha", category: "Science" },
    ];
    let popular = { published: true, courses: [{ id: "admin-b" }, { id: "admin-a" }] };
    let calls = 0;
    globalThis.fetch = (async input => {
      const url = String(input);
      if (url.includes("/api/portal/v1/courses?limit=")) {
        return Response.json({ success: true, data: { courses: rows, completeness: "complete", unavailableIds: [], nextAfterId: null } });
      }
      if (url.endsWith("/api/portal/v1/popular-courses")) {
        calls++;
        return Response.json({ success: true, data: popular });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const store = await import("../../services/productStore");
    const mirrored = await store.listPublishedCourses();
    assert.deepEqual((await homePopularCourses(mirrored)).map(course => course.adminCourseId), ["admin-b", "admin-a"]);
    assert.equal(calls, 1);

    popular = { published: false, courses: [] };
    assert.deepEqual((await homePopularCourses(mirrored)).map(course => course.id), fallbackPopularCourses(mirrored).map(course => course.id));
    assert.equal(calls, 2);

    process.env.PORTAL_COURSE_SOURCE = "store";
    const local = await store.listPublishedCourses();
    assert.deepEqual((await homePopularCourses(local)).map(course => course.id), fallbackPopularCourses(local).map(course => course.id));
    assert.equal(calls, 2, "store mode never calls the Admin operational endpoint");
  } finally {
    globalThis.fetch = originalFetch;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  }
});
