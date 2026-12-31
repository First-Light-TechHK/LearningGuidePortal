import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { Client } from "pg";
import { readCatalogueCategoryLabels } from "@/repositories/catalogueRows";
import { readIndexedCourseView } from "@/repositories/courseLearnerRows";
import { getCourseDetailLearning, getCourseDetailPlan } from "@/services/courseDetailSupport";
import { defaultPortalContent } from "@/lib/portalContent";
import { editProductData } from "@/repositories/productRepository";
import { resetAdminCatalogueForTests } from "@/services/adminCatalogue";
import { resetAdminCourseMirrorForTests, syncCatalogueIfStale } from "@/services/adminCourseMirror";
import { ensureSchema, getPool, postgresSsl } from "@/services/persistence/db";
import { defaultData } from "@/services/productDefaults";
import * as store from "@/services/productStore";
import { clearCookies, installNextHeadersMock, SESSION_COOKIE, setCookie } from "../harness";

type Element = { type: unknown; props: Record<string, unknown> };
function nodes(input: unknown): Element[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!input || typeof input !== "object" || !("props" in input)) return [];
  const element = input as Element;
  return [element, ...nodes(element.props.children)];
}

async function loadPage() {
  const bundle = await build({
    entryPoints: [process.env.M08_BEFORE_PAGE || "app/[locale]/portal/courses/[slug]/(detail)/page.tsx"],
    bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic",
    external: ["react/jsx-runtime"], loader: { ".css": "empty" },
    plugins: [{ name: "framework-boundaries", setup(loader) {
      loader.onResolve({ filter: /^(next\/|@\/services\/|@\/components\/portal\/|@\/repositories\/catalogueRows$)/ },
        args => ({ path: args.path, namespace: "fixture" }));
      loader.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents:
        args.path.endsWith(".css") ? "export default {}"
        : args.path.endsWith("productStore") ? `
          const service = () => globalThis.detailSsrFixture;
          export const getCoursePage = (...args) => service().page(...args);
          export const getProductCourse = (...args) => service().course(...args);
          export const getCourseDetailView = (...args) => service().view(...args);
          export const getPortalContent = () => service().portal();
          export const isHiddenAdminCourse = (...args) => service().store.isHiddenAdminCourse(...args);
          export const getCourseLearningMode = (...args) => service().store.getCourseLearningMode(...args);
          export const getLessonBookmarks = (...args) => service().store.getLessonBookmarks(...args);
          export const listPlans = (...args) => service().store.listPlans(...args);
        ` : args.path.endsWith("catalogueRows")
          ? "export const readCatalogueCategoryLabels=()=>globalThis.detailSsrFixture.labels()"
        : args.path.endsWith("courseDetailSupport") ? `
          export const getCourseDetailLearning=(...args)=>globalThis.detailSsrFixture.learning(...args);
          export const getCourseDetailPlan=(...args)=>globalThis.detailSsrFixture.plan(...args);
        ` : args.path.endsWith("productAuth") ? "export const currentProductUser=()=>globalThis.detailSsrFixture.currentUser()"
        : args.path.endsWith("courseCoverSigning") ? "export const signCourseCover=async src=>src"
        : args.path === "next/navigation" ? "export function notFound(){throw Error('not-found')} export function redirect(url){throw Error('redirect:'+url)}"
        : args.path.startsWith("next/") ? "export default 'test-element'"
        : args.path.endsWith("LessonAccessProblem") ? "export const lessonAccessProblem=error=>error;export const LessonAccessProblem='access-problem'"
        : args.path.endsWith("adminCourseMirror") ? "export const courseNoticeTarget=()=>undefined"
        : `export const ${args.path.split("/").pop()}='${args.path.split("/").pop()}';` }));
    } }],
  });
  const output = path.join(process.cwd(), "test-results");
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(path.join(output, "detail-ssr-"));
  const file = path.join(directory, "page.cjs");
  await writeFile(file, bundle.outputFiles[0].text);
  return createRequire(import.meta.url)(file).default;
}

test("actual detail SSR and client read agree on canonical courses and publication", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const env = { ...process.env };
  const savedFetch = globalThis.fetch;
  const schema = "detail_ssr_" + randomUUID().replaceAll("-", "");
  const observer = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await observer.connect();
  await observer.query(`CREATE SCHEMA ${schema}`);
  const scoped = new URL(db);
  scoped.searchParams.set("options", `-c search_path=${schema} -c lock_timeout=2000`);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local",
    PAYMENT_MODE: "demo", PORTAL_COURSE_SOURCE: "store", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
    ADMIN_PORTAL_BASE_URL: "https://detail-fixture.invalid", ADMIN_PORTAL_API_TOKEN: "fixture" });
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0);
  connections.subscribe(track);
  const fixtureGlobal = globalThis as typeof globalThis & { detailSsrFixture?: unknown };
  try {
    await ensureSchema();
    installNextHeadersMock();
    clearCookies();
    const { currentProductUser } = await import("@/services/productAuth");
    const api = await import("@/app/api/portal/courses/[slug]/route");
    const past = "2020-01-01T00:00:00Z", future = "2099-01-01T00:00:00Z";
    const local = defaultData().courses[0];
    local.slug = "store-alias";
    local.category = "Science";
    local.titlesByLanguage = { "zh-CN": "本地课程" };
    const privateRow = local.sections[0].lessons[1];
    privateRow.body = "";
    privateRow.contents = [{ id: "fixture-text", type: "text", mode: "lecture", title: "Private reading", html: "<p>Read this</p>", nodes: [] }];
    privateRow.isPublic = false;
    const privateLesson = privateRow.id;
    const selectedPlan = { id: "fixture-science-plan", courseId: "*", name: "Science six months", termMonths: 6,
      device: "pc", amountMinor: 4321, currency: "usd", scope: "category", scopeId: "Science", category: "Science" } as const;
    const grant = { id: "access", userId: "reader", courseId: local.id, source: "purchase", state: "active", validTo: future } as const;
    await editProductData(data => {
      data.courses = [local, { ...local, id: "unrelated", slug: "unrelated", description: "unrelated lesson material ".repeat(16000) }];
      for (const id of ["reader", "other"]) data.users.push({ id, nickname: id, role: "student", status: "active", locale: "en-GB",
        email: `${id}@fixture.invalid`, passwordHash: null, emailVerifiedAt: past, createdAt: past });
      data.entitlements.push(grant);
      data.plans.unshift(selectedPlan);
      data.plans.push({ ...selectedPlan, id: "unrelated-plan", scopeId: "European Humanities", category: "European Humanities",
        name: "unrelated price ".repeat(32000) });
      data.portalContent = { ...defaultPortalContent, categories: [
        { id: "Science", labels: { "en-GB": "Natural sciences", "zh-CN": "自然科学" } },
      ] };
    });
    const reader = (await store.createSession("reader")).token;
    const other = (await store.createSession("other")).token;
    const versions = async () => (await observer.query(`SELECT path AS key, xmin::text FROM ${schema}.app_files UNION ALL
      SELECT table_name || ':' || id, xmin::text FROM ${schema}.orm_rows ORDER BY 1`)).rows;
    let contentReads = 0, planReads = 0, learningReads = 0;
    let afterPageRead: (() => Promise<void>) | undefined;
    let pageRead: Promise<void> | undefined;
    let modelReads = 0, copyReads = 0;
    fixtureGlobal.detailSsrFixture = {
      store, currentUser: currentProductUser, labels: readCatalogueCategoryLabels,
      plan: (category: string) => { planReads++; return getCourseDetailPlan(category); },
      learning: (...args: Parameters<typeof getCourseDetailLearning>) => {
        learningReads++;
        return getCourseDetailLearning(...args);
      },
      page: (...args: Parameters<typeof store.getCoursePage>) => {
        modelReads++;
        const reading = store.getCoursePage(...args);
        pageRead = reading.then(() => afterPageRead?.());
        return reading;
      },
      course: async (slug: string) => { copyReads++; await pageRead; return store.getProductCourse(slug); },
      view: async (...args: Parameters<typeof store.getCourseDetailView>) => {
        modelReads++;
        const view = await store.getCourseDetailView(...args);
        await afterPageRead?.();
        return view;
      },
      portal: () => { contentReads++; return store.getPortalContent(); },
    };
    const page = await loadPage();
    const ssr = async (slug: string, locale = "en-GB", lessonEntry?: string) =>
      nodes(await page({ params: Promise.resolve({ slug, locale }), searchParams: Promise.resolve({ lessonEntry }) }));
    const read = async (slug: string, locale: string = "en-GB") => {
      const response = await api.GET(new Request(`https://portal.invalid/api/portal/courses/${slug}?locale=${locale}`),
        { params: Promise.resolve({ slug }) });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("vary"), "Cookie");
      return (await response.json()).page as Awaited<ReturnType<typeof store.getCoursePage>>;
    };
    const lesson = (tree: Element[], id: string) => tree.find(node => node.props["data-lesson-id"] === id)?.props["data-lesson-access"];
    const snapshot = (tree: Element[]) => tree.find(node => node.type === "CourseDetailSync")?.props.snapshot;

    if (process.env.M08_BEFORE_PAGE) {
      await observer.query("BEGIN");
      try {
        await observer.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        await ssr(local.slug, "zh-CN");
      } finally { await observer.query("ROLLBACK"); }
      return;
    }

    await t.test("signed-in and anonymous detail use only conditional aids while the snapshot is locked", async t => {
      const version = (await store.getLessonBookmarks("reader", local.id)).versions[privateLesson]?.text;
      assert.ok(version);
      await store.saveLessonBookmark("reader", { courseId: local.id, lessonId: privateLesson, mode: "text",
        contentId: "fixture-text", paragraphId: "fixture-text:paragraph:0", contentVersion: version,
        expectedRevision: 0, expectedLessonRevision: 0, clientEventId: "fixture-bookmark-course-detail" });
      const allPlans = await store.listPlans();
      assert.equal(allPlans.find(item => item.id === selectedPlan.id)?.amountMinor, 4321);
      assert.equal((await getCourseDetailPlan("Science"))?.id, selectedPlan.id);
      assert.equal((await getCourseDetailPlan("Chinese Humanities"))?.category, "Chinese Humanities");

      const startVersions = await versions();
      await observer.query("BEGIN");
      try {
        await observer.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        const start = received();
        const visitor = await ssr(local.slug, "zh-CN");
        assert.ok(visitor.some(node => node.props.children === "自然科学"));
        assert.ok(visitor.some(node => node.props.href === "/zh-CN/subscription?courseId=" + local.id + "&planId=" + selectedPlan.id));
        assert.ok(visitor.some(node => node.type === "strong" && Array.isArray(node.props.children) && node.props.children[0] === "US$43.21"));
        assert.equal(planReads, 1);
        assert.equal(learningReads, 0);
        assert.equal(contentReads, 0);
        const visitorBytes = received() - start;
        t.diagnostic("Visitor detail received " + visitorBytes + " database bytes");
        assert.ok(visitorBytes < 150_000, "an unrelated half-megabyte plan must not cross the database wire");
        const publicLesson = visitor.find(node => node.props["data-lesson-access"] === "previewable")?.props["data-lesson-id"];
        assert.equal(typeof publicLesson, "string");
        await assert.rejects(() => ssr(local.slug, "zh-CN", String(publicLesson)), /redirect:\/zh-CN\/portal\/sign-in/);
        assert.equal(planReads, 1, "redirect reads neither price nor learning aids");
        assert.equal(learningReads, 0);

        setCookie(SESSION_COOKIE, reader);
        const learnerStart = received();
        const enrolled = await ssr(local.id, "en-GB");
        assert.equal(lesson(enrolled, privateLesson), "entitled");
        assert.ok(enrolled.some(node => node.props["data-lesson-bookmark"] === privateLesson));
        assert.equal(planReads, 1, "an entitled user has no subscription card");
        assert.equal(learningReads, 1);
        const learnerBytes = received() - learnerStart;
        t.diagnostic("Entitled detail received " + learnerBytes + " database bytes");
        assert.ok(learnerBytes < 150_000);
        const view = await readIndexedCourseView("reader", local.id);
        assert.ok(view);
        assert.deepEqual(view.plans, []);
        assert.deepEqual(view.orders, []);

        setCookie(SESSION_COOKIE, other);
        const unentitled = await ssr(local.id, "en-GB");
        assert.equal(lesson(unentitled, privateLesson), "locked");
        assert.ok(!unentitled.some(node => node.props["data-lesson-bookmark"] === privateLesson));
        assert.equal(planReads, 2);
        clearCookies();
        assert.equal(contentReads, 0);
        assert.deepEqual(await versions(), startVersions);
      } finally { await observer.query("ROLLBACK"); }

      // A legacy plans document is authoritative wherever coverage is unproven.
      await observer.query(`INSERT INTO ${schema}.orm_rows(table_name,id,payload) VALUES ('doc:plans','plans',$1)`,
        [JSON.stringify([{ ...selectedPlan, id: "legacy-science", amountMinor: 5800 }])]);
      assert.equal((await getCourseDetailPlan("Science"))?.id, "legacy-science");
      await observer.query(`DELETE FROM ${schema}.orm_rows WHERE table_name='doc:plans' AND id='plans'`);
    });


    await t.test("Store direct alias, signed-in return and revoked grant use the same route locale", async () => {
      const before = await versions();
      assert.ok((await ssr(local.slug, "zh-CN")).some(node => node.props["data-course-title"] === "本地课程"));
      setCookie(SESSION_COOKIE, reader);
      const tree = await ssr(local.id, "zh-CN");
      assert.equal(lesson(tree, privateLesson), "entitled");
      assert.equal((await read(local.slug, "zh-CN")).cta, "continue_learning");
      setCookie(SESSION_COOKIE, other);
      assert.equal(lesson(await ssr(local.slug), privateLesson), "locked");
      assert.deepEqual(await versions(), before);
      await editProductData(data => { data.entitlements.find(row => row.id === grant.id)!.state = "revoked"; });
      setCookie(SESSION_COOKIE, reader);
      assert.equal((await read(local.slug)).syllabus.find(row => row.lessonId === privateLesson)?.access, "locked");
      assert.equal(lesson(await ssr(local.slug), privateLesson), "locked");
      await observer.query("BEGIN");
      try {
        await observer.query(`LOCK TABLE ${schema}.app_files IN ACCESS EXCLUSIVE MODE`);
        assert.equal((await read(local.slug, "zh-CN")).syllabus.find(row => row.lessonId === privateLesson)?.access, "locked");
      } finally {
        await observer.query("ROLLBACK");
      }
      clearCookies();
    });

    await t.test("one Admin edition owns both rendered copy and refresh marker during a publication", async () => {
      process.env.PORTAL_COURSE_SOURCE = "admin";
      let revision = 1, status = "ONLINE", details = 0;
      globalThis.fetch = async input => {
        const url = new URL(String(input));
        assert.equal(url.origin, "https://detail-fixture.invalid");
        const summary = { id: "remote", slug: "admin-alias", title: "Title " + revision, category: "Science",
          liveStatus: status, publishedVersionId: "v" + revision, lessonCount: 1 };
        if (url.pathname.endsWith("/courses")) {
          return Response.json({ success: true, data: { courses: [summary], unavailableIds: [], completeness: "complete", nextAfterId: null } });
        }
        assert.equal(url.pathname, "/api/portal/v1/courses/remote");
        details++;
        return Response.json({ success: true, data: { ...summary, shortDescription: "Summary " + revision,
          sections: [{ id: "section", title: "Syllabus", lessons: [{ id: "lesson-" + revision, title: "Lesson " + revision,
            isPublic: true, durationSeconds: 60, summary: "Lesson copy " + revision,
            contents: [{ id: "point", mode: "lecture", type: "text", html: "<p>Point</p>", nodes: [] }],
          }] }],
        } });
      };
      const first = await ssr("admin-alias");
      assert.equal(lesson(first, "lesson-1"), "previewable");
      assert.equal(details, 1);
      const persisted = await versions();
      assert.equal(lesson(await ssr("admin-alias"), "lesson-1"), "previewable");
      assert.equal(details, 1, "warm detail uses the stored current edition");
      assert.deepEqual(await versions(), persisted);
      const startingModelReads = modelReads, startingCopyReads = copyReads;
      afterPageRead = async () => { revision = 2; assert.equal(await syncCatalogueIfStale(true), true); };
      const during = await ssr("admin-alias");
      afterPageRead = undefined;
      assert.equal(lesson(during, "lesson-1"), "previewable");
      const refreshed = await read("admin-alias");
      assert.equal(refreshed.publishedVersionId, "v2");
      assert.equal(refreshed.syllabus[0].lessonId, "lesson-2");
      assert.equal((snapshot(during) as { publishedVersionId: string }).publishedVersionId, "v1",
        "refresh marker belongs to the rendered syllabus, even when the next API read already sees v2");
      assert.ok(during.some(node => node.props.children === "Lesson copy 1"));
      assert.ok(!during.some(node => node.props.children === "Lesson copy 2"));
      assert.equal(modelReads - startingModelReads, 1);
      assert.equal(copyReads - startingCopyReads, 0);
      assert.equal(lesson(await ssr("admin-alias"), "lesson-2"), "previewable");
      assert.equal(details, 2);
      const canonical = await store.getProductCourse("admin-alias");
      assert.ok(canonical);
      await editProductData(data => { data.entitlements.push({ ...grant, id: "remote-access", courseId: canonical.id }); });
      setCookie(SESSION_COOKIE, reader);
      assert.equal((await read("admin-alias")).cta, "continue_learning");
      assert.equal(lesson(await ssr("admin-alias"), "lesson-2"), "entitled");
      afterPageRead = async () => {
        revision = 3;
        assert.equal(await syncCatalogueIfStale(true), true);
      };
      const changedMidRender = await ssr("admin-alias");
      afterPageRead = undefined;
      assert.equal((snapshot(changedMidRender) as { publishedVersionId: string }).publishedVersionId, "v2");
      assert.equal(lesson(changedMidRender, "lesson-2"), "entitled");
      assert.equal(lesson(changedMidRender, "lesson-3"), undefined);
      assert.ok(!changedMidRender.some(node => node.props["data-lesson-bookmark"]));

      afterPageRead = async () => {
        await editProductData(data => { data.entitlements.find(row => row.id === "remote-access")!.state = "revoked"; });
      };
      const deniedMidRender = await ssr("admin-alias");
      afterPageRead = undefined;
      assert.equal((deniedMidRender.find(node => node.type === "access-problem")?.props.error as { status?: number })?.status, 403);
      assert.equal(lesson(deniedMidRender, "lesson-3"), undefined);
      assert.equal((await read("admin-alias")).syllabus[0].access, "previewable");
      assert.equal(lesson(await ssr("admin-alias"), "lesson-3"), "previewable");
      clearCookies();
      status = "HIDDEN";
      assert.equal(await syncCatalogueIfStale(true), true);
      const before = contentReads;
      await assert.rejects(ssr("admin-alias"), /not-found/);
      assert.equal(contentReads, before, "missing detail does not read the presentation content");
    });
  } finally {
    connections.unsubscribe(track);
    delete fixtureGlobal.detailSsrFixture;
    globalThis.fetch = savedFetch;
    clearCookies();
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await getPool().end();
    await observer.query(`DROP SCHEMA ${schema} CASCADE`);
    await observer.end();
    process.env = env;
  }
});
