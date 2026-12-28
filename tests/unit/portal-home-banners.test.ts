import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import type { ReactElement } from "react";
import { renderToReadableStream } from "react-dom/server";
import path from "node:path";
import { selectHomeBanners } from "../../lib/homeBanners";
import { getMessages } from "../../lib/i18n/messages";
import { defaultBanners } from "../../lib/portalContent";
import type { AdminHomeBanners } from "../../services/adminCatalogue";

const localized = {
  "en-GB": [
    { title: "EN title 1", text: "EN text 1", cta: "EN CTA 1", href: "/en-GB/portal/courses" },
    { title: "EN title 2", text: "EN text 2", cta: "EN CTA 2", href: "https://example.test/guide" },
    { title: "EN title 3", text: "EN text 3", cta: "EN CTA 3", href: "/en-GB/portal/study-groups" },
  ],
  "zh-CN": [
    { title: "中文标题 1", text: "中文正文 1", cta: "中文按钮 1", href: "/zh-CN/portal/courses" },
    { title: "中文标题 2", text: "中文正文 2", cta: "中文按钮 2", href: "https://example.test/zh" },
    { title: "中文标题 3", text: "中文正文 3", cta: "中文按钮 3", href: "/zh-CN/portal/study-groups" },
  ],
};

const validBanners: AdminHomeBanners = { published: true, slides: localized };

test("selectHomeBanners maps three slides to Banner objects with fixed images and the selected locale", () => {
  assert.deepEqual(selectHomeBanners(validBanners, "en-GB", true), [
    { image: "/portal/banner1.png", eyebrow: "", title: "EN title 1", text: "EN text 1", cta: "EN CTA 1", href: "/en-GB/portal/courses" },
    { image: "/portal/banner2.png", eyebrow: "", title: "EN title 2", text: "EN text 2", cta: "EN CTA 2", href: "https://example.test/guide" },
    { image: "/portal/banner3.png", eyebrow: "", title: "EN title 3", text: "EN text 3", cta: "EN CTA 3", href: "/en-GB/portal/study-groups" },
  ]);
  assert.deepEqual(selectHomeBanners(validBanners, "zh-CN", true), [
    { image: "/portal/banner1.png", eyebrow: "", title: "中文标题 1", text: "中文正文 1", cta: "中文按钮 1", href: "/zh-CN/portal/courses" },
    { image: "/portal/banner2.png", eyebrow: "", title: "中文标题 2", text: "中文正文 2", cta: "中文按钮 2", href: "https://example.test/zh" },
    { image: "/portal/banner3.png", eyebrow: "", title: "中文标题 3", text: "中文正文 3", cta: "中文按钮 3", href: "/zh-CN/portal/study-groups" },
  ]);
});

test("selectHomeBanners hides store mode, unpublished, null and malformed configurations", () => {
  assert.equal(selectHomeBanners(validBanners, "en-GB", false), null, "store mode never uses Admin banners");
  assert.equal(selectHomeBanners({ published: false, slides: localized }, "en-GB", true), null);
  assert.equal(selectHomeBanners({ published: true, slides: null }, "en-GB", true), null);
  assert.equal(selectHomeBanners(undefined, "en-GB", true), null);
  assert.equal(selectHomeBanners(null, "en-GB", true), null);

  const shortEn = { published: true, slides: { ...localized, "en-GB": localized["en-GB"].slice(0, 2) } } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(shortEn, "en-GB", true), null);
  const missingZh = { published: true, slides: { "en-GB": localized["en-GB"] } } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(missingZh, "zh-CN", true), null);
  const emptyTitle = {
    published: true,
    slides: { ...localized, "en-GB": [{ ...localized["en-GB"][0], title: "  " }, ...localized["en-GB"].slice(1)] },
  } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(emptyTitle, "en-GB", true), null);
  const badHref = {
    published: true,
    slides: { ...localized, "zh-CN": [{ ...localized["zh-CN"][0], href: "javascript:alert(1)" }, ...localized["zh-CN"].slice(1)] },
  } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(badHref, "zh-CN", true), null);
  const nonObjectSlides = { published: true, slides: [] } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(nonObjectSlides, "en-GB", true), null);
  const stringPublished = { published: "true", slides: localized } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(stringPublished, "en-GB", true), null);
  const nonStringField = {
    published: true,
    slides: { ...localized, "en-GB": [{ ...localized["en-GB"][0], cta: 9 }, ...localized["en-GB"].slice(1)] },
  } as unknown as AdminHomeBanners;
  assert.equal(selectHomeBanners(nonStringField, "en-GB", true), null);
});

type PageCourse = {
  id: string;
  slug: string;
  title: string;
  category: string;
  cover?: string;
  thumbnailPath?: string | null;
  sections: unknown[];
};

const pageCourses: PageCourse[] = [
  { id: "course-one", slug: "one", title: "Course one", category: "European Humanities", cover: "cover-one", thumbnailPath: null, sections: [] },
  { id: "course-two", slug: "two", title: "Course two", category: "Science", cover: "cover-two", thumbnailPath: null, sections: [] },
];

type HomeBannerFixture = {
  adminEnabled: boolean;
  courses: PageCourse[];
  homeBanners: AdminHomeBanners | "http-error" | "network-error";
  homeBannerCalls: number;
  contentReads: number;
  pathname: string;
  user: { id: string; nickname: string; avatarPath: string } | null;
  banners: typeof defaultBanners;
  categories: Array<{ id: string; labels: { "en-GB": string; "zh-CN": string } }>;
};

function makeFixture(overrides: Partial<HomeBannerFixture> = {}): HomeBannerFixture {
  return {
    adminEnabled: true,
    courses: pageCourses,
    homeBanners: validBanners,
    homeBannerCalls: 0,
    contentReads: 0,
    pathname: "/en-GB/portal",
    user: null,
    banners: defaultBanners,
    categories: [
      { id: "European Humanities", labels: { "en-GB": "European Humanities", "zh-CN": "欧洲人文" } },
      { id: "Science", labels: { "en-GB": "Science", "zh-CN": "科学" } },
    ],
    ...overrides,
  };
}

type LoadedPage = (props: { params: Promise<{ locale: string }> }) => Promise<ReactElement>;

async function renderHome(page: LoadedPage, state: HomeBannerFixture, locale: "en-GB" | "zh-CN" = "en-GB") {
  (globalThis as typeof globalThis & { portalHomeBannerFixture?: HomeBannerFixture }).portalHomeBannerFixture = state;
  state.pathname = `/${locale}/portal`;
  const stream = await renderToReadableStream(await page({ params: Promise.resolve({ locale }) }));
  await stream.allReady;
  const html = await new Response(stream).text();
  const cardIds = [...html.matchAll(/<article class="home-course-card" data-course-id="([^"]+)"/g)].map(match => match[1]);
  return { html, cardIds };
}

function bannerFacts(html: string) {
  const section = html.match(/<section class="portal-banner"[\s\S]*?<\/section>/);
  assert.ok(section, "expected a portal-banner section");
  const content = section[0];
  const link = content.match(/<a[^>]*class="portal-button"[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/);
  const dots = content.match(/<div class="portal-banner-dots"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? "";
  const image = content.match(/background-image:url\(([^)]+)\)/)?.[1];
  return {
    content,
    image,
    title: content.match(/<h1>([^<]*)<\/h1>/)?.[1],
    text: content.match(/<p>([^<]*)<\/p>/)?.[1],
    href: link?.[1],
    cta: link?.[2],
    dotCount: [...dots.matchAll(/<button /g)].length,
  };
}

test("home page renders published Admin Homepage Banners and hides them without local fallback", async () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  await mkdir(path.join(projectRoot, "test-results"), { recursive: true });
  const directory = await mkdtemp(path.join(projectRoot, "test-results", "portal-home-banners-"));
  const bundle = await build({
    entryPoints: [path.join(projectRoot, "app/[locale]/portal/page.tsx")],
    bundle: true,
    write: false,
    outfile: path.join(directory, "page.cjs"),
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    external: ["react", "react/jsx-runtime", "/portal/*"],
    loader: { ".css": "local-css" },
    tsconfig: path.join(projectRoot, "tsconfig.json"),
    plugins: [{ name: "home-banner-page-fixtures", setup(b) {
      b.onResolve({ filter: /^(next\/(?:link|image|navigation)|@\/services\/(?:productStore|productAuth|adminCatalogue|courseCoverSigning)$|@\/components\/portal\/(?:AccountMenu|NotificationBell|CatalogueCourseCard)$)/ }, args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => {
        const contents = args.path === "next/link"
          ? "import React from 'react';export default function Link({prefetch,...props}){return React.createElement('a',props)}"
          : args.path === "next/image"
            ? "import React from 'react';export default function Image({unoptimized,...props}){return React.createElement('img',props)}"
            : args.path === "next/navigation"
              ? "export const usePathname=()=>globalThis.portalHomeBannerFixture.pathname, useSearchParams=()=>new URLSearchParams('from=featured&category=Science'), useRouter=()=>({})"
            : args.path.endsWith("productStore")
              ? "export async function listPublishedCourses(){return globalThis.portalHomeBannerFixture.courses} export async function getPortalContent(){const state=globalThis.portalHomeBannerFixture;state.contentReads++;return {categories:state.categories,banners:state.banners}}"
              : args.path.endsWith("productAuth")
                ? "export const currentProductUser=async()=>globalThis.portalHomeBannerFixture.user"
                : args.path.endsWith("adminCatalogue")
                  ? `export const adminCatalogueEnabled=()=>globalThis.portalHomeBannerFixture.adminEnabled;export async function getHomeBanners(){const state=globalThis.portalHomeBannerFixture;state.homeBannerCalls++;if(state.homeBanners==='http-error')throw Object.assign(new Error('Admin home banners unavailable'),{name:'AdminCatalogueError',kind:'http',status:404});if(state.homeBanners==='network-error')throw Object.assign(new Error('Admin home banners unreachable'),{name:'AdminCatalogueError',kind:'network'});return state.homeBanners}export async function getPopularCourseIds(){return {published:false,courseIds:[]}}export async function getDiscoveryBanner(){return {published:false,banner:null}}`
                  : args.path.endsWith("courseCoverSigning")
                    ? "export async function signCourseCover(src){return src?'signed:'+src:src}"
                    : args.path.endsWith("AccountMenu")
                      ? "import React from 'react';export function AccountMenu({displayName,avatarUrl}){return React.createElement('span',{'data-avatar-url':avatarUrl},displayName)}"
                      : args.path.endsWith("CatalogueCourseCard")
                        ? "import React from 'react';export function CatalogueCourseCard({course,locale}){return React.createElement('article',{className:'home-course-card','data-course-id':course.id},React.createElement('a',{href:'/'+locale+'/portal/courses/'+course.id},course.title))}"
                        : "export const NotificationBell=()=>null;";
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
    const enState = makeFixture();
    const en = await renderHome(page, enState, "en-GB");
    const enBanner = bannerFacts(en.html);
    assert.equal(enBanner.title, "EN title 1");
    assert.equal(enBanner.text, "EN text 1");
    assert.equal(enBanner.cta, "EN CTA 1");
    assert.equal(enBanner.href, "/en-GB/portal/courses");
    assert.equal(enBanner.image, "/portal/banner1.png");
    assert.equal(enBanner.dotCount, 3);
    assert.equal(enBanner.content.includes("portal-eyebrow"), false, "Admin banners have no eyebrow");
    assert.equal(enState.homeBannerCalls, 1);
    assert.equal(enState.contentReads, 1);
    assert.match(en.html, /portal-header--visitor/);
    assert.match(en.html, /href="\/zh-CN\/portal\?from=featured&amp;category=Science"/);
    assert.equal(en.html.includes(getMessages("en-GB").homeDesign.heroTitle), false, "Admin mode never falls back to local default banners");
    assert.deepEqual(en.cardIds, ["course-two", "course-one"], "course blocks still render");
    assert.match(en.html, /id="why-us"/);
    assert.match(en.html, /href="\/en-GB\/portal\/courses"/);

    const zhState = makeFixture({ user: { id: "fixture-reader", nickname: "Fixture learner", avatarPath: "local/avatar.png" } });
    const zh = await renderHome(page, zhState, "zh-CN");
    const zhBanner = bannerFacts(zh.html);
    assert.equal(zhBanner.title, "中文标题 1");
    assert.equal(zhBanner.text, "中文正文 1");
    assert.equal(zhBanner.cta, "中文按钮 1");
    assert.equal(zhBanner.href, "/zh-CN/portal/courses");
    assert.equal(zhBanner.image, "/portal/banner1.png");
    assert.equal(zhBanner.dotCount, 3);
    assert.equal(zhState.homeBannerCalls, 1);
    assert.equal(zhState.contentReads, 1);
    assert.match(zh.html, /portal-header--signed-in/);
    const version = createHash("sha256").update(JSON.stringify(["fixture-reader", "local/avatar.png"])).digest("hex");
    assert.ok(zh.html.includes('data-avatar-url="/api/my-learning/avatar?v=' + version + '">Fixture learner'));
    assert.match(zh.html, /href="\/en-GB\/portal\?from=featured&amp;category=Science"/);
    assert.equal(zh.html.includes(getMessages("zh-CN").homeDesign.heroTitle), false);
    assert.deepEqual(zh.cardIds, ["course-two", "course-one"]);

    const hiddenCases: Array<[string, HomeBannerFixture["homeBanners"]]> = [
      ["never published", { published: false, slides: null }],
      ["slides null", { published: true, slides: null }],
      ["404 projection error", "http-error"],
      ["network projection error", "network-error"],
      ["malformed slides", { published: true, slides: { ...localized, "en-GB": localized["en-GB"].slice(0, 2) } } as unknown as AdminHomeBanners],
    ];
    for (const [name, homeBanners] of hiddenCases) {
      const state = makeFixture({ homeBanners });
      const rendered = await renderHome(page, state, "en-GB");
      assert.equal(rendered.html.includes("portal-banner"), false, `${name} renders no carousel`);
      assert.equal(rendered.html.includes(getMessages("en-GB").homeDesign.heroTitle), false, `${name} never shows local default banner copy`);
      assert.equal(state.homeBannerCalls, 1, `${name} reads the Admin projection once`);
      assert.deepEqual(rendered.cardIds, ["course-two", "course-one"], `${name} keeps the course blocks working`);
      assert.match(rendered.html, /id="why-us"/);
    }

    const storeState = makeFixture({ adminEnabled: false });
    const store = await renderHome(page, storeState, "en-GB");
    assert.equal(storeState.homeBannerCalls, 0, "store mode never calls the Admin home-banners endpoint");
    assert.equal(bannerFacts(store.html).title, defaultBanners["en-GB"][0].title);
    assert.equal(bannerFacts(store.html).href, "/en-GB/portal/courses");
    assert.equal(storeState.contentReads, 1, "store carousel and category labels share one content read");
    assert.deepEqual(store.cardIds, ["course-two", "course-one"]);

    const storeErrorState = makeFixture({ adminEnabled: false, homeBanners: "http-error" });
    const storeError = await renderHome(page, storeErrorState, "zh-CN");
    assert.equal(storeErrorState.homeBannerCalls, 0, "store mode ignores Admin even when the endpoint would fail");
    assert.equal(bannerFacts(storeError.html).title, defaultBanners["zh-CN"][0].title);
    assert.equal(bannerFacts(storeError.html).href, "/zh-CN/portal/courses");
    assert.equal(storeErrorState.contentReads, 1);
    assert.deepEqual(storeError.cardIds, ["course-two", "course-one"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
    delete (globalThis as typeof globalThis & { portalHomeBannerFixture?: HomeBannerFixture }).portalHomeBannerFixture;
  }
});
