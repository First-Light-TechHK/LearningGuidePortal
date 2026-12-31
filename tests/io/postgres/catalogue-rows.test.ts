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
import { readReminderNotices } from "@/repositories/notificationRows";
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
      const notice = { body: "Meeting", title: "Reminder", createdAt: "2026-01-01T00:00:00Z", readAt: null };
      data.notifications.push(
        { ...notice, id: "legacy", userId: "reader" },
        { ...notice, id: "peer", userId: "other" },
        { ...notice, id: "live", userId: "reader", title: "Live", templateId: "LIVE_SESSION_REMINDER" },
      );
    });
    await t.test("group cards and reminders reuse separate statements without retaining the last reader or filter", async () => {
      // The sequential pool returns its last idle connection. Measure reuse in that backend only.
      const usage = async () => (await query<{ pid: number; calls: Record<string, number> }>(
        `SELECT pg_backend_pid() AS pid, COALESCE(json_object_agg(name, generic_plans + custom_plans), '{}'::json) AS calls
         FROM pg_prepared_statements WHERE NOT from_sql`)).rows[0];
      const before = await usage();
      for (let pass = 0; pass < 6; pass++) {
        const reader = await readCatalogueRows(true, "reader");
        assert.deepEqual(reader?.entitlements.map(grant => grant.id), ["orphan"]);
        assert.deepEqual((await readCatalogueRows(true))?.entitlements, []);
        assert.deepEqual((await readCatalogueRows(true, "other"))?.entitlements, []);
        const notices = async (id: string, titles: string[]) => (await readReminderNotices(id, titles))?.map(row => row.id);
        assert.deepEqual(await notices("reader", ["Reminder"]), ["legacy", "live"]);
        assert.deepEqual(await notices("other", ["Reminder"]), ["peer"]);
        assert.deepEqual(await notices("reader", []), ["live"]);
      }
      const after = await usage();
      assert.equal(after.pid, before.pid);
      const reused = Object.entries(after.calls).filter(([name, count]) => count - (before.calls[name] ?? 0) >= 6);
      assert.equal(reused.length, 3, "public cards, learner cards and reminder filters should each reuse a statement");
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

    await t.test("a 304 keeps the live PostgreSQL view and cannot mask a concurrent catalogue change", async () => {
      const upstream = globalThis.fetch;
      const tag = '"lg-catalogue-v1-aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa"';
      const requests: (string | null)[] = [];
      const peerRevision = randomUUID();
      const mirrored = async () => (await admin.query(`
        SELECT catalogue->>'revision' AS revision, payload->>'status' AS status
        FROM ${schema}.product_row_state, ${schema}.orm_rows
        WHERE singleton AND table_name='courses' AND payload->>'adminCourseId'=$1`, [item.id])).rows;
      online = true;
      globalThis.fetch = async (input, init) => {
        const sent = new Headers(init?.headers).get("If-None-Match");
        requests.push(sent);
        if (sent === tag) {
          if (!online) {
            // Another writer commits a different shared revision before this old 304 arrives.
            const peer = await admin.query(`WITH stamp AS (
              UPDATE ${schema}.orm_rows SET payload=jsonb_set(payload,'{revision}',to_jsonb($1::text))
              WHERE table_name='doc:adminCatalogueSnapshot' AND id='adminCatalogueSnapshot' RETURNING payload)
              UPDATE ${schema}.product_row_state SET catalogue=stamp.payload FROM stamp WHERE singleton`, [peerRevision]);
            assert.equal(peer.rowCount, 1);
          }
          return new Response(null, { status: 304, headers: { ETag: tag } });
        }
        const response = await upstream(input, init);
        if (online) response.headers.set("ETag", tag);
        return response;
      };
      try {
        const first = (await listPublishedCourses()).find(row => row.slug === item.slug);
        assert.ok(first);
        const published = await mirrored();
        assert.equal(published.length, 1);
        assert.ok(published[0].revision);
        assert.equal(published[0].status, "published");
        // A syllabus writer can change the detail without changing the catalogue revision.
        await admin.query(`UPDATE ${schema}.orm_rows SET payload=jsonb_set(payload,'{sections,0,title}',to_jsonb($1::text))
          WHERE table_name='courses' AND id=$2`, ["Peer syllabus", first.id]);
        const current = (await listPublishedCourses()).find(row => row.id === first.id);
        assert.equal(current?.sections[0]?.title, "Peer syllabus");
        assert.deepEqual(await mirrored(), published);
        assert.deepEqual(requests, [null, tag]);

        online = false;
        assert.equal((await listPublishedCourses("card")).some(row => row.id === first.id), false);
        assert.deepEqual(requests, [null, tag, tag, null]);
        const withdrawn = await mirrored();
        assert.equal(withdrawn.length, 1);
        assert.equal(withdrawn[0].status, "archived");
        assert.notEqual(withdrawn[0].revision, peerRevision);
        assert.notEqual(withdrawn[0].revision, published[0].revision);
      } finally {
        online = false;
        globalThis.fetch = upstream;
      }
    });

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
