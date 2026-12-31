import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { renderToStaticMarkup } from "react-dom/server";
import { mkdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

test("catalogue and home keep other cards when a display cover cannot be signed", async () => {
  const state = {
    failCatalogue: false,
    courses: [
      { id: "old", slug: "old", title: "Old", category: "European Humanities", cover: "https://example.test/private-old", thumbnailPath: "https://example.test/private-old-thumb", sections: [] },
      { id: "new", slug: "new", title: "New", category: "Science", cover: "new-cover", thumbnailPath: "new-thumb", sections: [] },
      { id: "thumb", slug: "thumb", title: "Thumbnail", category: "Science", cover: "", thumbnailPath: "new-thumb", sections: [] },
      { id: "empty", slug: "history-empty", title: "Empty", category: "Science", cover: "", thumbnailPath: null, sections: [] },
    ],
  };
  const bundle = await build({
    entryPoints: ["app/[locale]/portal/page.tsx", "app/[locale]/portal/courses/page.tsx"],
    outdir: "cover-pages", bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react/jsx-runtime", "/portal/*"], loader: { ".css": "local-css" },
    plugins: [{ name: "page-fixtures", setup(b) {
      b.onResolve({ filter: /^(next\/|@\/services\/(productStore|productAuth|adminCatalogue|persistence\/s3)$|@\/repositories\/catalogueRows$|@\/components\/portal\/(PortalFooter|PortalHeader|BannerCarousel|BannerSlides|StreamedContent)$)/ }, args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents:
        args.path.endsWith("productStore") ? "export async function listPublishedCourses(){if(globalThis.coverPageFixture.failCatalogue)throw new Error('catalogue failed');return globalThis.coverPageFixture.courses} export async function getPortalContent(){return {categories:[],banners:{'en-GB':[],'zh-CN':[]}}} export async function checkEntitlement(){return {allowed:false}}"
        : args.path.endsWith("catalogueRows") ? "export const readCatalogueCategoryLabels=async()=>undefined"
        : args.path.endsWith("productAuth") ? "export const currentProductUser=async()=>null"
        : args.path.endsWith("adminCatalogue") ? "export const adminCatalogueEnabled=()=>false;export const getPopularCourseIds=async()=>({published:false,courseIds:[]});export const getDiscoveryBanner=async()=>({published:false,banner:null});export const getHomeBanners=async()=>({published:false,slides:null})"
        : args.path.endsWith("/s3") ? "export async function signCourseMediaUrl(src){if(src.startsWith('https://example.test/private-old'))throw new Error('sign failed');return src==='new-cover'?'/signed-new.jpg':src==='new-thumb'?'/signed-thumb.jpg':src}"
        : args.path.endsWith("StreamedContent") ? "export const StreamedContent=({children})=>children"
        : args.path === "next/link" ? "import React from 'react';export default function Link({prefetch,...props}){return React.createElement('a',props)}"
        : args.path === "next/image" ? "import React from 'react';export default function Image({unoptimized,...props}){return React.createElement('img',props)}"
        : "export const PortalFooter=()=>null, PortalHeader=()=>null, BannerCarousel=()=>null, BannerSlides=()=>null;"
      }));
    } }],
  });
  const output = path.join(process.cwd(), "test-results");
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(path.join(output, "course-cover-pages-"));
  (globalThis as unknown as { coverPageFixture: typeof state }).coverPageFixture = state;
  try {
    for (const [index, file] of bundle.outputFiles.entries()) {
      if (!file.path.endsWith(".js")) continue;
      const filename = path.join(directory, index + ".cjs");
      await writeFile(filename, file.text);
      const render = createRequire(import.meta.url)(filename).default;
      for (const locale of ["en-GB", "zh-CN"]) {
        const props = { params: Promise.resolve({ locale }), searchParams: Promise.resolve({}) };
        const html = renderToStaticMarkup(await render(props));
        const cards = [...html.matchAll(/<article class="(?:home-course-card|portal-course-card)"[\s\S]*?<\/article>/g)].map(match => match[0]);
        assert.equal(cards.length, 4);
        const ids = cards.map(card => card.match(/href="[^"]*\/courses\/([^"]+)"/)?.[1]);
        assert.deepEqual(ids, path.basename(path.dirname(file.path)) === "courses" ? ["old", "new", "thumb", "empty"] : ["empty", "thumb", "new", "old"]);
        const image = (id: string) => cards[ids.indexOf(id)].match(/<img[^>]* src="([^"]+)"/)?.[1];
        assert.equal(image("old"), "/portal/course-study.jpg");
        assert.equal(image("new"), "/signed-new.jpg");
        assert.equal(image("thumb"), "/signed-thumb.jpg");
        assert.equal(image("empty"), "/portal/course-book.jpg");
        assert.doesNotMatch(html, /private-old/);
      }
      state.failCatalogue = true;
      await assert.rejects(() => render({ params: Promise.resolve({ locale: "en-GB" }), searchParams: Promise.resolve({}) }), /catalogue failed/);
      state.failCatalogue = false;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
    delete (globalThis as unknown as { coverPageFixture?: unknown }).coverPageFixture;
  }
});
