import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import type { Socket } from "node:net";
import test from "node:test";
import { Client } from "pg";
import { GET as getCatalogue } from "@/app/api/portal/courses/route";
import { totalCourseMinutes } from "@/lib/courseDuration";
import { localizedCourseCopy, localizedCourseTitle } from "@/lib/courseTitles";
import { readCatalogueCardRows, readCatalogueRows } from "@/repositories/catalogueRows";
import { defaultData } from "@/services/productDefaults";
import { editProductData, readProductData } from "@/repositories/productRepository";
import { ensureSchema, getPool, postgresSsl, query } from "@/services/persistence/db";
import { listPublishedCourses, listStudyGroupCourses } from "@/services/productStore";
import { syncCatalogueIfStale, refreshCourseIfStale, courseNoticeTarget } from "@/services/adminCourseMirror";

test("Admin catalogue changes and public readers use course rows even when the base file is locked", async t => {
  const fetchBefore = globalThis.fetch;
  const sockets = new Set<Socket>();
  const connections = channel("net.client.socket");
  const track = (event: unknown) => sockets.add((event as { socket: Socket }).socket);
  const received = () => [...sockets].reduce((sum, socket) => sum + socket.bytesRead, 0);
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const original = { ...process.env };
  const schema = "catalogue_" + randomUUID().replaceAll("-", "");
  const admin = new Client({ connectionString: db, ssl: postgresSsl(db) });
  await admin.connect();
  await admin.query("CREATE SCHEMA " + schema);
  const scoped = new URL(db);
  scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=900");
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "unused-local",
    STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "admin",
    ADMIN_PORTAL_BASE_URL: "https://projection.invalid", ADMIN_PORTAL_API_TOKEN: "fixture", PAYMENT_MODE: "mock" });
  connections.subscribe(track);
  try {
    await ensureSchema();
    const item = { id: "upstream-a", slug: "fixture-a", title: "Course A", category: "Science",
      publishedVersionId: "v1", lessonCount: 1 };
    let online = true;
    const detail = { ...item, sections: [{ id: "section", lessons: [
      { id: "lesson", title: "Chapter", isPublic: true, durationSeconds: 120,
        contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] }
    ] }] };
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      assert.equal(url.hostname, "projection.invalid");
      return Response.json({ success: true, data: url.pathname.endsWith("/courses")
        ? { courses: online ? [item] : [], unavailableIds: [], completeness: "complete", nextAfterId: null }
        : detail });
    };
    await editProductData(data => {
      data.entitlements.push({ id: "orphan", userId: "reader", courseId: item.slug, scope: "course",
        scopeId: item.slug, source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z" });
    });
    await admin.query("BEGIN");
    try {
      await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
      assert.equal(await syncCatalogueIfStale(), true);
      const [card] = (await listPublishedCourses("card")).filter(row => row.slug === item.slug);
      assert.ok(card);
      assert.notEqual(card.id, item.slug, "new course must never claim orphaned grants");
      assert.equal((await listStudyGroupCourses()).find(row => row.slug === item.slug)?.id, card.id);
      assert.equal((await listStudyGroupCourses("reader")).some(row => row.id === card.id), false);
      const view = await readCatalogueRows(true, "reader");
      assert.equal(view?.entitlements.find(grant => grant.id === "orphan")?.scopeId, item.slug);
      assert.equal(await courseNoticeTarget(item.id), card.id);
      assert.equal(await refreshCourseIfStale(card.id, true), true);
      const published = (await listPublishedCourses()).find(row => row.id === card.id);
      assert.equal(published?.sections.length, 1);
      online = false;
      assert.equal(await syncCatalogueIfStale(), true);
      assert.equal(await courseNoticeTarget(item.id), null);
      assert.equal((await listPublishedCourses()).some(row => row.id === card.id), false);
    } finally {
      await admin.query("ROLLBACK");
    }
    const changed = await readProductData();
    assert.ok(changed.adminCatalogueSnapshot?.revision);
    assert.equal(changed.courses.find(row => row.adminCourseId === item.id)?.status, "archived");
    await editProductData(() => undefined);
    assert.deepEqual((await readProductData()).adminCatalogueSnapshot, changed.adminCatalogueSnapshot);

    online = true;
    const checkUnrelated = async () => {
      assert.equal(await syncCatalogueIfStale(true), true);
      const card = (await listPublishedCourses("card")).find(c => c.slug === item.slug);
      assert.ok(card);
      assert.equal((await listStudyGroupCourses()).find(row => row.slug === item.slug)?.id, card.id);
      assert.equal((await listStudyGroupCourses("reader")).some(c => c.id === card.id), false,
        "a new, unrelated course cannot inherit a former grant");
      assert.notEqual(card.id, item.slug);
    };
    const legacy = { id: "legacy", userId: "reader", source: "purchase", state: "active", validTo: "2099-01-01T00:00:00Z" } as const;
    await t.test("a grant with no explicit scope still reserves its scopeId", async () => {
      item.id = "upstream-b";
      item.slug = "reused-slug";
      await editProductData(data => {
        data.entitlements = [{ ...legacy, courseId: "old-course", scopeId: item.slug }];
      });
      await checkUnrelated();
    });
    await t.test("a grant stored only in an older document also reserves its key", async () => {
      item.id = "upstream-c";
      item.slug = "old-document";
      await editProductData(data => { data.entitlements = []; });
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:entitlements','entitlements',$1)",
        [JSON.stringify([{ ...legacy, courseId: item.slug }])]);
      await checkUnrelated();
    });
    await t.test("catalogue cards preserve public copy, order and duration without fetching lesson bodies", async t => {
      const sample = defaultData().courses[0];
      const first = sample.sections[0].lessons[0];
      const sections = [{ ...sample.sections[0], lessons: [
        { ...first, id: "card-l1", durationMinutes: 7, videoDurationSeconds: 35 },
        { ...first, id: "card-l2", durationMinutes: 9, videoDurationSeconds: 24 },
      ] }];
      await editProductData(data => {
        data.courses.push({
          ...sample, id: "full-card", slug: "full-card", category: "Science",
          title: "Base title", titlesByLanguage: { "zh-CN": "译名" },
          defaultContentLanguage: "en-GB", detailByLanguage: {
            "en-GB": { shortDescription: "English summary", overview: "Long private block".repeat(12000) },
            "zh-CN": { shortDescription: "" },
          },
          sections, archivedSections: sections, authorIds: ["synthetic-author"],
        }, {
          ...sample, id: "fallback-card", slug: "fallback-card", category: "Society", thumbnailPath: null,
          sections: [{ ...sections[0], lessons: [{ ...sections[0].lessons[0], videoDurationSeconds: undefined }, sections[0].lessons[1]] }],
        });
      });
      const expected = (await readCatalogueRows(false))!.courses;
      await admin.query("BEGIN");
      try {
        await admin.query("LOCK TABLE " + schema + ".app_files IN ACCESS EXCLUSIVE MODE");
        const view = await readCatalogueCardRows();
        assert.ok(view);
        assert.deepEqual(view.courses.map(course => course.id), expected.map(course => course.id));
        const [full, fallback] = ["full-card", "fallback-card"].map(key => view.courses.find(course => course.id === key)!);
        assert.ok(full && fallback);
        assert.equal(localizedCourseTitle(full, "zh-CN"), "译名");
        assert.equal(localizedCourseCopy(full, "en-GB").summary, "English summary");
        assert.equal(localizedCourseCopy(full, "zh-CN").summary, "");
        assert.equal(totalCourseMinutes(full.sections.flatMap(section => section.lessons)), 1);
        assert.equal(totalCourseMinutes(fallback.sections.flatMap(section => section.lessons)), 16);
        assert.equal(fallback.thumbnailPath, null);
        assert.equal(fallback.category, "Society");
        assert.equal(full.sections[0].lessons.length, 2);
        assert.equal("id" in full.sections[0].lessons[0], false);
        assert.equal("overview" in full.detailByLanguage!["en-GB"], false);
        assert.equal("archivedSections" in full, false);
        assert.equal("authorIds" in full, false);
        assert.equal(full.createdAt, sample.createdAt);
        const start = received();
        const response = await getCatalogue();
        assert.equal(response.status, 200);
        const { courses } = await response.json();
        assert.deepEqual(courses.find((row: { id: string }) => row.id === "full-card"), {
          id: "full-card", slug: "full-card", title: "Base title", description: sample.description,
          category: "Science", thumbnailPath: sample.cover || sample.thumbnailPath, status: "published",
          createdAt: sample.createdAt, updatedAt: sample.updatedAt,
        });
        const bytes = received() - start;
        t.diagnostic("Public catalogue route received " + bytes + " database bytes");
        assert.ok(bytes < 64000, "the public catalogue must not transfer the synthetic chapter bodies");
      } finally {
        await admin.query("ROLLBACK");
      }
    });

    await t.test("a legacy courses document disables the indexed card projection", async () => {
      await query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:courses','courses','[]')");
      assert.equal(await readCatalogueCardRows(), undefined);
      process.env.PORTAL_COURSE_SOURCE = "store";
      const legacy = (await readProductData()).courses.filter(course => course.origin !== "admin" && course.status === "published");
      const response = await getCatalogue();
      assert.equal(response.status, 200);
      const { courses } = await response.json();
      assert.deepEqual(courses.map((course: { id: string }) => course.id), legacy.map(course => course.id));
    });
  } finally {
    connections.unsubscribe(track);
    globalThis.fetch = fetchBefore;
    await getPool().end();
    await admin.query("DROP SCHEMA " + schema + " CASCADE");
    await admin.end();
    process.env = original;
  }
});
