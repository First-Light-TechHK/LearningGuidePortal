import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import type { Socket } from "node:net";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Client } from "pg";
import { renderToStaticMarkup } from "react-dom/server";
import { GET as getCatalogue } from "@/app/api/portal/courses/route";
import { editProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import { adminCatalogueEnabled } from "@/services/adminCatalogue";
import * as store from "@/services/productStore";

async function loadPage() {
  const buildResult = await build({
    entryPoints: ["app/[locale]/portal/courses/page.tsx"],
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react", "react/jsx-runtime"], loader: { ".css": "empty" },
    plugins: [{ name: "catalogue-request-boundaries", setup(loader) {
      loader.onResolve({ filter: /^(next\/link|@\/services\/(productStore|productAuth|adminCatalogue|courseCoverSigning)|@\/repositories\/catalogueRows|@\/components\/portal\/(PortalHeader|PortalFooter|CourseThumbnail|StreamedContent))$/ },
        args => ({ path: args.path, namespace: "fixture" }));
      loader.onLoad({ filter: /.*/, namespace: "fixture" }, args => {
        const state = "globalThis.cataloguePageFixture";
        const contents = args.path === "next/link"
          ? "import React from 'react'; export default ({prefetch,...props})=>React.createElement('a',props)"
          : args.path.endsWith("productStore") ? `
            export const listPublishedCourses=(...args)=>${state}.list(...args);
            export const getPortalContent=()=>${state}.portal();
            export const checkEntitlement=(...args)=>${state}.store.checkEntitlement(...args);
          ` : args.path.endsWith("catalogueRows")
            ? `export const readCatalogueCategoryLabels=()=>${state}.labels();`
            : args.path.endsWith("adminCatalogue")
              ? `export const adminCatalogueEnabled=()=>${state}.admin(); export const getDiscoveryBanner=async()=>null;`
              : args.path.endsWith("productAuth") ? "export async function currentProductUser(){return null}"
                : args.path.endsWith("courseCoverSigning") ? "export const signCourseCover=async src=>src"
                  : args.path.endsWith("StreamedContent") ? "export const StreamedContent=({children})=>children"
                    : `export const ${args.path.split("/").pop()}=()=>null;`;
        return { contents };
      });
    } }],
  });
  const output = path.join(process.cwd(), "test-results");
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(path.join(output, "catalogue-page-"));
  const modulePath = path.join(directory, "page.cjs");
  await writeFile(modulePath, buildResult.outputFiles[0].text);
  return createRequire(import.meta.url)(modulePath).default;
}

const cardIds = (html: string) => [...html.matchAll(/class="portal-course-link" href="[^"]+\/courses\/([^"]+)"/g)].map(match => match[1]);
const storeOrder = ["zebra", "angle", "map", "astronomy", "history", "geology", "painting", "physics",
  "senses", "chemistry", "dance", "poetry", "rocks", "motion", "insects", "math"];
const science = ["angle", "astronomy", "geology", "physics", "chemistry", "rocks", "motion", "insects", "math"];

test("public catalogue SSR preserves visible cards, order and bilingual filters without the base snapshot", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const env = { ...process.env };
  const originalFetch = globalThis.fetch;
  const schema = "catalogue_page_" + randomUUID().replaceAll("-", "");
  const observer = new Client({ connectionString: url, ssl: postgresSsl(url) });
  await observer.connect();
  await observer.query("CREATE SCHEMA " + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1100");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    DATA_S3_BUCKET: "unused-local", PORTAL_COURSE_SOURCE: "store", PAYMENT_MODE: "mock" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0);
  connections.subscribe(track);
  const fixtureGlobal = globalThis as typeof globalThis & { cataloguePageFixture?: unknown };
  let fallbacks = 0;
  try {
    await ensureSchema();
    const seed = defaultData();
    const source = seed.courses[0];
    assert.ok(source);
    const sections = [{ ...source.sections[0], lessons: source.sections[0].lessons.slice(0, 2).map((lesson, i) => ({
      ...lesson, durationMinutes: 7, videoDurationSeconds: [35, 24][i],
    })) }];
    const poison = "PRIVATE-LONG-BODY ".repeat(16_000);
    await editProductData(data => {
      data.courses = [...storeOrder, "withdrawn", "admin-only"].map(id => ({
        ...source, id, slug: id, category: science.includes(id) ? "Science" : "European Humanities",
        status: id === "withdrawn" ? "archived" : "published",
        origin: id === "admin-only" ? "admin" : undefined, adminCourseId: id === "admin-only" ? "mirror-id" : undefined,
        title: id === "angle" ? "Angles" : id, titlesByLanguage: id === "angle" ? { "zh-CN": "角度" } : undefined,
        description: "Catalogue description", defaultContentLanguage: "en-GB",
        detailByLanguage: { "en-GB": { shortDescription: "English short copy", overview: poison }, "zh-CN": { shortDescription: id === "angle" ? "" : "中文摘要", overview: poison } },
        sections, archivedSections: sections, authorIds: ["private-author"],
      }));
      data.portalContent = { ...seed.portalContent!, categories: [
        { id: "Science", labels: { "en-GB": "Natural Sciences", "zh-CN": "自然科学" } },
        { id: "European Humanities", labels: { "en-GB": "Humanities", "zh-CN": "人文学科" } },
        { id: "Chinese Humanities", labels: { "en-GB": "Chinese Humanities", "zh-CN": "中国人文" } },
      ] };
    });
    const page = await loadPage();
    fixtureGlobal.cataloguePageFixture = {
      store, admin: adminCatalogueEnabled, list: store.listPublishedCourses,
      labels: async () => (await import("@/repositories/catalogueRows")).readCatalogueCategoryLabels(),
      portal: async () => { fallbacks++; return store.getPortalContent(); },
    };
    const render = async (locale: string, searchParams: Record<string, string | string[]> = {}) => renderToStaticMarkup(await page({
      params: Promise.resolve({ locale }), searchParams: Promise.resolve(searchParams),
    }));
    const rowVersions = async () => (await observer.query(
      "SELECT table_name,id,xmin::text FROM " + schema + ".orm_rows WHERE table_name IN ('courses','doc:portalContent') ORDER BY table_name,id"
    )).rows;
    const versions = await rowVersions();
    const before = received();
    await observer.query("BEGIN");
    try {
      await observer.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
      const all = await render("en-GB");
      const bytes = received() - before;
      t.diagnostic("Ordinary catalogue SSR read " + bytes + " bytes from PostgreSQL");
      assert.ok(bytes < 64_000, "ordinary SSR must not read full-course copy");
      assert.deepEqual(cardIds(all), storeOrder);
      assert.match(all, /Natural Sciences/);
      assert.match(all, /English short copy/);
      assert.doesNotMatch(all, /PRIVATE-LONG-BODY|private-author|withdrawn|admin-only/);
      const requested = await render("zh-CN", { category: [" sCIEnCE ", "European Humanities"] });
      assert.deepEqual(cardIds(requested), science);
      assert.match(requested, /自然科学/);
      assert.match(requested, /角度/);
      assert.match(requested, /href="\/zh-CN\/portal\/courses\?category=All"/);
      const empty = await render("zh-CN", { category: "NoSuchCategory" });
      assert.deepEqual(cardIds(empty), []);
      assert.match(empty, /class="portal-empty"/);
      assert.deepEqual(cardIds(await render("zh-CN", { category: "All" })), storeOrder);
      assert.equal(fallbacks, 0);
      // The legacy route has no search or pagination contract. Verify it does
      // not silently drop visible courses when sent these extra parameters.
      assert.deepEqual(cardIds(await render("en-GB", { q: "no matches", page: "2" })), storeOrder);
      assert.deepEqual((await store.listPreviewCourseRecommendations({ id: "angle", category: "Science" })).map(course => course.id),
        ["astronomy", "geology"]);
      const capture = process.env.M07_CAPTURE;
      if (capture) {
        await writeFile(path.join(capture, "en-all.html"), all);
        await writeFile(path.join(capture, "en-science.html"), await render("en-GB", { category: "Science" }));
        await writeFile(path.join(capture, "en-empty.html"), await render("en-GB", { category: "Chinese Humanities" }));
        await writeFile(path.join(capture, "zh-science.html"), requested);
      }
      const response = await getCatalogue();
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.deepEqual(data.courses.map((course: { id: string }) => course.id), storeOrder);
      assert.equal(data.courses[1].title, "Angles");
      assert.deepEqual(await rowVersions(), versions);
    } finally {
      await observer.query("ROLLBACK");
    }
    // A portal document that cannot be uniquely certified keeps the legacy read.
    await observer.query("INSERT INTO " + schema + ".orm_rows(table_name,id,payload) SELECT table_name,'shadow',payload FROM " + schema + ".orm_rows WHERE table_name='doc:portalContent'");
    assert.match(await render("en-GB", { category: "Science" }), /Natural Sciences/);
    assert.equal(fallbacks, 1);
    await observer.query("DELETE FROM " + schema + ".orm_rows WHERE table_name='doc:portalContent' AND id='shadow'");

    await t.test("Admin catalogue includes current publications and never exposes a shadowed Store copy", async () => {
      const upstream = "mirror-map";
      let state: "ONLINE" | "HIDDEN" | "WITHDRAWN" = "ONLINE";
      let listRequests = 0;
      Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
        ADMIN_PORTAL_BASE_URL: "https://m07-admin.invalid", ADMIN_PORTAL_API_TOKEN: "fixture" });
      globalThis.fetch = async input => {
        const request = new URL(String(input));
        assert.equal(request.origin, "https://m07-admin.invalid");
        assert.equal(request.pathname, "/api/portal/v1/courses", "the catalogue must not read a syllabus");
        listRequests++;
        const course = { id: upstream, slug: "map", title: "Admin map",
          titlesByLanguage: { "zh-CN": "新版地图" }, liveStatus: state, publishedVersionId: "v2",
          category: "Science", lessonCount: 2 };
        return Response.json({ success: true, data: { courses: state === "WITHDRAWN" ? [] : [course],
          unavailableIds: [], completeness: "complete", nextAfterId: null } });
      };
      const published = await render("zh-CN", { category: "Science" });
      const visibleRow = (await observer.query<{ id: string; hidden: boolean; status: string }>(
        "SELECT id,(payload->>'adminHidden')::boolean AS hidden,payload->>'status' AS status FROM " + schema +
        ".orm_rows WHERE table_name='courses' AND payload->>'adminCourseId'=$1", [upstream])).rows[0];
      assert.ok(visibleRow);
      assert.notEqual(visibleRow.id, "map");
      assert.equal(visibleRow.status, "published");
      assert.deepEqual(cardIds(published).filter(id => !science.includes(id)), [visibleRow.id]);
      assert.match(published, /新版地图/);
      assert.equal(listRequests, 1, "SSR verifies the catalogue once without requesting a syllabus");
      state = "HIDDEN";
      const hidden = await render("en-GB");
      assert.deepEqual(cardIds(hidden), storeOrder.filter(id => id !== "map"));
      state = "WITHDRAWN";
      assert.deepEqual(cardIds(await render("en-GB")), storeOrder.filter(id => id !== "map"));
      const retired = (await observer.query(
        "SELECT payload->>'status' AS status FROM " + schema + ".orm_rows WHERE table_name='courses' AND id=$1",
        [visibleRow.id])).rows[0];
      assert.equal(retired.status, "archived");
      assert.equal(listRequests, 3);
      for (const visibility of ["WITHDRAWN", "HIDDEN"] as const) {
        state = visibility;
        const groups = await store.listStudyGroupCourses();
        assert.deepEqual(groups.map(course => course.id), storeOrder.filter(id => id !== "map"));
      }
    });

    await t.test("group labels preserve catalogue order without fetching artwork or long copy", async () => {
      process.env.PORTAL_COURSE_SOURCE = "store";
      await editProductData(data => {
        const course = data.courses.find(row => row.id === "angle")!;
        course.description = poison;
        course.shortDescription = "Picker copy";
        course.detailByLanguage = { "zh-CN": { shortDescription: "角度简介", overview: poison } };
        data.entitlements.push({ id: "angle-grant", userId: "member", courseId: course.id,
          scope: "course", scopeId: course.id, source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z" });
      });
      await observer.query("BEGIN");
      try {
        await observer.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const start = received();
        const groups = await store.listStudyGroupCourses();
        const bytes = received() - start;
        t.diagnostic("Group labels read " + bytes + " bytes from PostgreSQL");
        assert.ok(bytes > 0 && bytes < 64_000, "group labels must not transfer the long description");
        assert.deepEqual(groups.map(course => course.id), storeOrder);
        const angle = { id: "angle", title: "Angles", slug: "angle" };
        assert.deepEqual(groups[1], { ...angle, titlesByLanguage: { "zh-CN": "角度" } });
        assert.deepEqual(await store.listStudyGroupCourses("member", "zh-CN"), [{ ...angle, title: "角度", shortDescription: "角度简介" }]);
        assert.deepEqual(await store.listStudyGroupCourses("member"), [{ ...angle, shortDescription: "Picker copy" }]);
        assert.deepEqual(await store.listStudyGroupCourses("other"), []);
      } finally {
        await observer.query("ROLLBACK");
      }
    });
  } finally {
    globalThis.fetch = originalFetch;
    connections.unsubscribe(track);
    delete fixtureGlobal.cataloguePageFixture;
    await getPool().end();
    await observer.query("DROP SCHEMA " + schema + " CASCADE");
    await observer.end();
    process.env = env;
  }
});
