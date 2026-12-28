import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { build } from "esbuild";
import { Client } from "pg";
import type { OverviewDisplay } from "@/contracts/overview-display";
import { defaultPortalContent } from "@/lib/portalContent";
import { resetAdminCatalogueForTests } from "@/services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "@/services/adminCourseMirror";
import { getOverviewDisplay } from "@/services/overviewDisplay";
import { ensureSchema, getPool } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import * as store from "@/services/productStore";
import { callRoute, clearCookies, installNextHeadersMock, SESSION_COOKIE, setCookie } from "../harness";

test("My Learning preserves multi-course cards and bounds normal overview reads", async t => {
  const original = { ...process.env };
  const liveFetch = globalThis.fetch;
  const url = process.env.DATABASE_URL;
  assert.ok(url);
  const schema = "overview_" + randomUUID().replaceAll("-", "");
  const control = new Client({ connectionString: url });
  await control.connect();
  await control.query("CREATE SCHEMA " + schema);
  await control.query("SET search_path=" + schema);
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres",
    PORTAL_COURSE_SOURCE: "store", DATA_S3_BUCKET: "fixture-only" });
  t.after(async () => {
    globalThis.fetch = liveFetch;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    clearCookies();
    await getPool().end();
    await control.query("DROP SCHEMA " + schema + " CASCADE");
    await control.end();
    process.env = original;
  });
  installNextHeadersMock();
  await ensureSchema();
  const at = "2025-01-01T00:00:00.000Z";
  const user = await store.registerUser({ email: "reader@example.test", password: "fixture-pass-83", nickname: "Reader" });
  await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
  setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
  const { GET } = await import("@/app/api/my-learning/overview/route");
  const changedCategories = structuredClone(defaultPortalContent.categories);
  changedCategories[0].labels["zh-CN"] = "合成类别";
  const local = ["local-a", "local-b"];
  const lessonId = "same-lesson";
  await store.editProductData(data => {
    const course = defaultData().courses[0];
    data.courses = local.map(id => ({
      ...course, id, slug: id, categoryId: changedCategories[0].id, category: changedCategories[0].labels["en-GB"] as typeof course.category,
      sections: [{ id: "section", title: "Section", lessons: [{
        id: lessonId, title: "Lesson", durationMinutes: 1, isPublic: false, body: "First paragraph.\n\nSecond paragraph.",
      }] }],
    }));
    data.portalContent = { ...defaultPortalContent, categories: changedCategories };
    for (const courseId of local) {
      data.entitlements.push({ id: "grant-" + courseId, userId: user.id, courseId, scope: "course", scopeId: courseId,
        state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z" });
      data.studyRecords.push({ id: "study-" + courseId, userId: user.id, courseId, accessContext: "entitled",
        startedAt: at, updatedAt: at, currentLessonId: lessonId, totalSeconds: 0, progress: 0, completedAt: null });
    }
  });
  async function save(courseId: string, event: string, expectedRevision: number, offset: number) {
    const { versions } = await store.getLessonBookmarks(user.id, courseId);
    return store.saveLessonBookmark(user.id, { courseId, lessonId, mode: "text", contentId: null,
      paragraphId: "body:paragraph:0", textOffset: offset, contentVersion: versions[lessonId].text,
      expectedRevision, expectedLessonRevision: expectedRevision, clientEventId: event });
  }
  await save(local[0], "a-first", 0, 3);
  await save(local[1], "b-first", 0, 7);
  // Distinguish the compatibility document from the authoritative ORM override.
  await control.query(`UPDATE app_files SET content=jsonb_set(content::jsonb,
    '{portalContent,categories,0,labels,zh-CN}', '"仅旧快照"'::jsonb)::text
    WHERE path='learning_guide/product.json'`);

  // Run the Next SSR page function with the presentation boundary isolated.
  // Auth uses a real fixture session. The loader and its PostgreSQL queries are live.
  const { currentProductUser } = await import("@/services/productAuth");
  const bridge = { getOverviewDisplay, currentProductUser };
  const globals = globalThis as typeof globalThis & { overviewFixture?: typeof bridge };
  globals.overviewFixture = bridge;
  t.after(() => { delete globals.overviewFixture; });
  const compiled = await build({ entryPoints: ["app/[locale]/account/my-learning/(overview)/page.tsx"],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react/jsx-runtime"],
    plugins: [{ name: "overview-route-boundary", setup(b) {
      b.onResolve({ filter: /next\/navigation|services\/(productAuth|overviewDisplay)$|components\/portal\/(OverviewDesign|OverviewModeSync|AccountNav|PortalFooter|PortalHeader)$|overview-design\.module\.css$/ },
        args => ({ path: args.path, namespace: "fixture" }));
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: args.path === "next/navigation"
        ? "export function redirect(path) { throw new Error(path); }"
        : args.path.endsWith("productAuth") ? "export const currentProductUser = globalThis.overviewFixture.currentProductUser;"
        : args.path.endsWith("overviewDisplay") ? "export const getOverviewDisplay = globalThis.overviewFixture.getOverviewDisplay;"
        : args.path.endsWith(".css") ? "export default { page: 'page' };"
        : "export const OverviewDesign=()=>null,OverviewModeSync=()=>null,AccountNav=()=>null,PortalFooter=()=>null,PortalHeader=()=>null;" }));
    } }],
  });
  type Page = (args: { params: Promise<{ locale: string }> }) => Promise<{ props: { children: Array<{ props: { data: OverviewDisplay } }> } }>;
  const page = { exports: {} as { default: Page } };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(createRequire(import.meta.url), page, page.exports);
  const renderCards = async () => (await page.exports.default({ params: Promise.resolve({ locale: "zh-CN" }) })).props.children[2].props.data;
  const api = async () => {
    const response = await callRoute(GET, new Request("https://portal.invalid/api/my-learning/overview?locale=zh-CN"));
    assert.equal(response.status, 200);
    return (await response.json()).overview.courses as Array<{courseId: string; bookmarkRevision: number}>;
  };
  // Observe direct snapshot clients as well as reads issued by the pool.
  const execute = Client.prototype.query;
  const statements: string[] = [];
  Object.assign(Client.prototype, { query(...args: unknown[]) {
    // pg accepts both plain SQL and a query config for prepared statements.
    const query = args[0];
    if (typeof query === "string") statements.push(query);
    else if (query && typeof query === "object" && "text" in query && typeof query.text === "string") {
      statements.push(query.text);
    }
    return Reflect.apply(execute, this, args);
  } });
  t.after(() => { Client.prototype.query = execute; });
  const aggregates = () => statements.filter(sql => /SELECT table_name, id, payload(?:, study_position)? FROM orm_rows/.test(sql)).length;
  const learning = () => statements.filter(sql => /learner AS MATERIALIZED/.test(sql)).length;
  const metrics = (scope: string) => ({ scope, aggregateReads: aggregates(), learnerViews: learning() });
  const baseline = process.env.OVERVIEW_BASELINE === "1";

  const cards = await renderCards();
  const ssrReads = metrics("local SSR including session lookup");
  statements.length = 0;
  assert.deepEqual(await getOverviewDisplay(user.id, user.nickname, "zh-CN"), cards);
  const localReads = metrics("local card assembly");
  console.log(JSON.stringify(ssrReads));
  console.log(JSON.stringify(localReads));
  assert.deepEqual(cards.courses.map(c => c.courseId).sort(), local);
  assert.ok(cards.courses.every(c => c.category === "合成类别" && c.action === "resume"));
  assert.deepEqual((await api()).map(c => [c.courseId, c.bookmarkRevision]).sort(), local.map(id => [id, 1]));
  const originalSession = await store.readLessonSession(local[0], user.id, "en-GB", lessonId);
  assert.equal(originalSession.status === "available" && originalSession.bookmarkSnapshot?.bookmarks[lessonId].text?.textOffset, 3);
  await save(local[0], "a-resume", 1, 12);
  const resumed = await renderCards();
  assert.deepEqual(resumed.syncCourses?.map(c => [c.courseId, c.bookmarkRevision]).sort(), [[local[0], 2], [local[1], 1]]);
  assert.deepEqual((await api()).map(c => [c.courseId, c.bookmarkRevision]).sort(), [[local[0], 2], [local[1], 1]]);
  const reread = await store.readLessonSession(local[0], user.id, "en-GB", lessonId);
  assert.equal(reread.status === "available" && reread.bookmarkSnapshot?.bookmarks[lessonId].text?.textOffset, 12);

  Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://overview.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600" });
  let missingDetail = true;
  const summaries = ["admin-a", "admin-b", "untouched"].map(slug => ({ slug, id: "uuid-" + slug, category: "Science",
    title: slug, publishedVersionId: "v1-" + slug, lessonCount: 1 }));
  const detailCalls: string[] = [];
  globalThis.fetch = async input => {
    const target = new URL(String(input));
    assert.equal(target.hostname, "overview.invalid");
    if (target.pathname.endsWith("/courses")) return Response.json({ success: true, data: summaries });
    const row = summaries.find(summary => target.pathname.endsWith("/" + summary.id));
    assert.ok(row);
    detailCalls.push(row.slug);
    if (missingDetail && row.slug === "admin-b") return new Response(null, { status: 503 });
    return Response.json({ success: true, data: { ...row, sections: [{ id: "section", lessons: [
      { id: lessonId, title: "Admin lesson", contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] },
    ] }] } });
  };
  await store.listPublishedCourses();
  await store.editProductData(data => {
    for (const slug of ["admin-a", "admin-b"]) {
      const course = data.courses.find(row => row.slug === slug)!;
      data.entitlements.push({ id: "grant-" + slug, userId: user.id, courseId: course.id, scope: "course", scopeId: course.id,
        state: "active", validTo: "2099-01-01T00:00:00Z", source: "purchase" });
      data.studyRecords.push({ id: "study-" + slug, userId: user.id, courseId: course.id, accessContext: "entitled",
        startedAt: at, updatedAt: at, currentLessonId: lessonId, totalSeconds: 0, progress: 0, completedAt: null });
    }
  });
  const renderAdmin = () => getOverviewDisplay(user.id, "Reader", "en-GB");
  const find = (view: OverviewDisplay, id: string) => view.courses.find(card => card.courseId === id);
  const cold = await renderAdmin();
  assert.equal(find(cold, "admin-a")?.action, "start");
  assert.deepEqual([find(cold, "admin-b")?.lessonCount, find(cold, "admin-b")?.action], [1, "detail"]);
  assert.deepEqual(detailCalls.splice(0).sort(), ["admin-a", "admin-b"]);
  missingDetail = false;
  const recovered = await renderAdmin();
  assert.equal(find(recovered, "admin-b")?.action, "start");
  assert.deepEqual(detailCalls.splice(0), ["admin-b"]);
  statements.length = 0;
  const warm = await renderAdmin();
  const warmReads = metrics("Admin warm assembly");
  console.log(JSON.stringify(warmReads));
  assert.deepEqual(warm, recovered);
  assert.deepEqual(detailCalls, []);
  if (baseline) {
    assert.equal(localReads.aggregateReads, 1);
    assert.equal(ssrReads.aggregateReads, 2);
    assert.equal(warmReads.learnerViews, 2);
  } else {
    assert.equal(localReads.aggregateReads, 0);
    assert.equal(ssrReads.aggregateReads, 1);
    assert.equal(localReads.learnerViews, 1);
    assert.equal(warmReads.learnerViews, 1);
  }
});
