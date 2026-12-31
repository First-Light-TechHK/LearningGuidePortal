import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Client } from "pg";
import { proxyAdminCourseMedia } from "@/services/adminCourseMedia";
import { checkDeliveryOnBoot } from "@/repositories/courseDeliveryBoot";
import { POST } from "@/app/api/integration/course-sync/route";
import { getPool, ensureSchema, postgresSsl } from "@/services/persistence/db";
import { editProductData } from "@/repositories/productRepository";
import { getCourseDetail, getLessonBookmarks, saveLessonBookmark, listPublishedCourses, getLearningDashboard } from "@/services/productStore";
import { readPublicLessonCourse, syncCatalogueIfStale } from "@/services/adminCourseMirror";

test("course delivery is ordered, durable and safe across a change of reader", async t => {
  const url = process.env.DATABASE_URL!;
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  const schema = "delivery_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const previous = { ...process.env };
  const realFetch = globalThis.fetch;
  const secret = randomUUID();
  await db.connect();
  await db.query("CREATE SCHEMA " + schema);
  await db.query("SET search_path TO " + schema);
  Object.assign(process.env, { DATABASE_URL: scoped.toString(), DATA_S3_BUCKET: "fixture-only",
    STORAGE_BACKEND: "postgres", PORTAL_COURSE_SOURCE: "admin", COURSE_SYNC_SOURCE: "lg35",
    PORTAL_STUDENTS_TOKEN: secret, ADMIN_PORTAL_BASE_URL: "https://projection.invalid", ADMIN_PORTAL_API_TOKEN: "fixture", PAYMENT_MODE: "mock" });
  let remote = 0;
  let bytes = 0;
  globalThis.fetch = async (raw, init) => {
    const url = new URL(String(raw));
    if (url.hostname === "projection.invalid" && url.pathname.endsWith("/assets/fixtureVideo")
        && url.searchParams.get("publishedVersion") === "edition-1") {
      assert.equal(new Headers(init?.headers).get("range"), "bytes=0-0");
      bytes++;
      return new Response("x", { status: 206, headers: { "x-lg-published-version": "edition-1" } });
    }
    remote++;
    throw Error("unexpected upstream fetch");
  };
  t.after(async () => {
    globalThis.fetch = realFetch;
    process.env = previous;
    await getPool().end();
    await db.end();
  });
  await ensureSchema();
  await editProductData(data => {
    data.courses = [];
    data.users.push({ id: "detail-reader", nickname: "Reader", role: "student", status: "active",
      locale: "en-GB", email: null, passwordHash: null, emailVerifiedAt: null, createdAt: "2025-01-01T00:00:00Z" });
    data.entitlements.push({ id: "reader-grant", userId: "detail-reader", courseId: "*",
      scope: "everything", scopeId: "*", state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z" });
  });
  const id = randomUUID();
  const detail = { id, slug: "test-first", title: "First", category: "Science", publishedVersionId: "edition-1",
    lessonCount: 1, trial: { enabled: true, lessonIds: ["lesson"] },
    sections: [{ id: "sec", lessons: [{ id: "lesson", title: "One", isPublic: true, durationSeconds: 120,
      contents: [{ id: "video1", type: "video", mode: "lecture", url: "/api/portal/v1/media/" + id + "/assets/fixtureVideo", nodes: [] },
        { id: "pt", type: "text", mode: "lecture", html: "<p>One</p>", nodes: [] }] }] }] };
  const asset = (method: string) => proxyAdminCourseMedia(
    new Request("http://localhost/media", { method, headers: { range: "bytes=0-0" } }),
    null, "asset", id, "fixtureVideo",
  );
  const changes = (previous: number, data?: unknown, courseId = id) => [
    { courseId, previous, revision: previous + 1, detail: data },
  ];
  const send = async (operationId: string, phase: string, list: unknown[], expected = 200, source = "lg35", token: string = secret) => {
    const body = JSON.stringify({ source, operationId, phase, changes: list });
    const digest = createHash("sha256").update(body).digest("hex");
    const response = await POST(new Request("http://localhost/api/integration/course-sync", {
      method: "POST", body, headers: { authorization: "Bearer " + token, "x-lg-sync-digest": digest, "content-type": "application/json" },
    }));
    const json = await response.json();
    assert.equal(response.status, expected, JSON.stringify({ phase, json }));
    if (expected === 200) assert.deepEqual(json, { source, operationId, phase, digest });
  };
  const row = async () => (await db.query("SELECT payload FROM orm_rows WHERE table_name='courses' AND payload->>'adminCourseId'=$1",[id])).rows[0]?.payload;
  await t.test("missing baseline, wrong sender, missing restrict, altered operation and interrupted activation", async () => {
    assert.equal(await syncCatalogueIfStale(), false);
    const op = randomUUID();
    await send(op, "restrict", changes(0), 401, "lg35", "invalid");
    await send(op, "restrict", changes(0), 409, "other");
    await send(op, "apply", changes(0, detail), 409);
    await Promise.all([send(op, "restrict", changes(0)), send(op, "restrict", changes(0))]);
    await send(op, "restrict", changes(1), 409);
    await send(randomUUID(), "ready", [], 409);
    await send(op, "apply", changes(0, { ...detail, lessonCount: 2 }), 400);
    assert.equal(await row(), undefined);
    await send(op, "apply", changes(0, detail));
    await send(op, "apply", changes(0, detail));
    await send(op, "apply", changes(0, { ...detail, title: "wrong" }), 409);
    await send(op, "cancel", changes(0), 409);
    assert.equal((await getCourseDetail(detail.slug, "detail-reader")).course, null);
    assert.equal((await getCourseDetail(detail.slug)).page.pageState, "failed");
    const bootstrap = randomUUID();
    await send(bootstrap, "ready", []);
    const prior = globalThis.fetch;
    const { rows: [receipt] } = await db.query("SELECT digest FROM course_delivery_operation WHERE id=$1",[op]);
    const heads = [{ courseId: id, revision: 1, operationId: op, digest: receipt.digest, pending: null }];
    let ready = false;
    globalThis.fetch = async raw => {
      assert.equal(new URL(String(raw)).pathname, "/api/portal/v1/course-delivery-heads");
      return Response.json({success: true,data:{bootstrap,source:"lg35",heads,ready,readyPending:!ready}});
    };
    try {
      await checkDeliveryOnBoot(getPool());
      await send(bootstrap, "ready", []);
      await send(randomUUID(), "ready", [], 409);
      ready = true;
      await checkDeliveryOnBoot(getPool());
      // An inconsistent restore can regress a policy without changing the publication ID.
      const { rows: [before] } = await db.query("SELECT mirror_digest FROM course_delivery_current WHERE course_id=$1", [id]);
      assert.equal(before.mirror_digest.length, 32);
      await db.query("UPDATE course_delivery_current SET mirror_digest=NULL WHERE course_id=$1", [id]);
      await assert.rejects(checkDeliveryOnBoot(getPool()), /revisions disagree/);
      await db.query("UPDATE course_delivery_current SET mirror_digest=$2 WHERE course_id=$1", [id,before.mirror_digest]);
      await checkDeliveryOnBoot(getPool());
    } finally { globalThis.fetch = prior; }
    assert.equal(await syncCatalogueIfStale(), true);
    assert.equal((await row()).title, "First");
    assert.ok((await listPublishedCourses("card")).some(c => c.id === detail.slug));
    assert.ok(await readPublicLessonCourse(detail.slug));
    await getLearningDashboard("fixture-learner");
    const range = await asset("GET");
    assert.equal(range.status, 206);
    assert.equal(await range.text(), "x");
    assert.equal(bytes, 1);
    assert.equal(remote, 0);
  });
  await t.test("delivered detail resolves the source, course and access on one pool checkout", async t => {
    const pool = getPool();
    const counts: number[] = [];
    for (const user of [undefined, "detail-reader", "fixture-learner"]) {
      let borrowed = 0;
      const onAcquire = () => { borrowed++; };
      pool.on("acquire", onAcquire);
      const view = await getCourseDetail(detail.slug, user, "zh-CN").finally(() => pool.off("acquire", onAcquire));
      counts.push(borrowed);
      assert.equal(view.course?.adminPublishedVersionId, "edition-1");
      assert.equal(view.page.pageState, "available");
      assert.equal(view.page.syllabus[0].access, user === "detail-reader" ? "entitled" : "previewable");
    }
    t.diagnostic("detail pool checkouts (guest, enrolled, preview): " + counts.join(", "));
    assert.equal(remote, 0);
    assert.ok(counts.every(count => count <= 1), "clean delivered reads must not queue for the pool again");
  });
  await t.test("a delivered save and replay check the edition without loading the entire bookmark history twice", async t => {
    const courseId = (await row()).id;
    const versions = (await getLessonBookmarks("detail-reader", courseId)).versions;
    const body = { courseId, lessonId: "lesson", mode: "video", positionMs: 1000, contentId: "video1",
      clientEventId: "delivered-video", contentVersion: versions.lesson.video, expectedLessonRevision: 0, expectedRevision: 0 };
    const pool = getPool();
    let checkouts = 0;
    const count = () => { checkouts++; };
    pool.on("acquire", count);
    try {
      const saved = await saveLessonBookmark("detail-reader", body);
      assert.equal(saved.revision, 1);
      assert.deepEqual(await saveLessonBookmark("detail-reader", body), saved);
    } finally {
      pool.off("acquire", count);
    }
    await assert.rejects(() => saveLessonBookmark("detail-reader", { ...body, positionMs: 1500 }), { status: 409 });
    await assert.rejects(() => saveLessonBookmark("fixture-learner", body), { status: 403 });
    process.env.COURSE_SYNC_SOURCE = "wrong-source";
    try {
      await assert.rejects(() => saveLessonBookmark("detail-reader", body), { status: 503 });
    } finally {
      process.env.COURSE_SYNC_SOURCE = "lg35";
    }
    const actual = await db.query("SELECT revision::int, bookmark->>'clientEventId' AS event FROM lesson_bookmark_slots");
    assert.deepEqual(actual.rows, [{ revision: 1, event: body.clientEventId }]);
    t.diagnostic("preflight and save checkouts for two attempts: " + checkouts);
    assert.ok(checkouts <= 4, "at most one preflight and one write checkout per attempt");
  });
  await t.test("a different delivery source cannot inherit readiness from a pooled read", async () => {
    process.env.COURSE_SYNC_SOURCE = "wrong-source";
    try {
      assert.equal((await getCourseDetail(detail.slug)).course, null);
      assert.equal((await getCourseDetail(detail.slug, "detail-reader")).page.pageState, "failed");
    } finally {
      process.env.COURSE_SYNC_SOURCE = "lg35";
    }
    assert.equal((await getCourseDetail(detail.slug)).page.pageState, "available");
  });
  await t.test("cancel before delivery, rollback, conflict and reordering never remove a newer restriction", async () => {
    const cancelled = randomUUID(), op = randomUUID();
    await send(cancelled, "cancel", changes(1));
    await send(cancelled, "restrict", changes(1), 409);
    await send(op, "restrict", changes(1));
    const restricted = await row();
    assert.equal(restricted.adminCatalogueUnavailable, true);
    assert.equal((await getCourseDetail(detail.slug, "detail-reader")).course, null);
    await assert.rejects(asset("GET"), { status: 503 });
    assert.equal(await readPublicLessonCourse(detail.slug), null);
    await send(randomUUID(), "restrict", changes(1), 409);
    await send(op, "cancel", changes(1));
    assert.ok(await readPublicLessonCourse(detail.slug));
    assert.equal((await getCourseDetail(detail.slug, "detail-reader")).page.syllabus[0].access, "entitled");
    const op2 = randomUUID();
    await send(op2, "restrict", changes(1));
    await send(op, "cancel", changes(1));
    assert.equal((await row()).adminCatalogueUnavailable, true);
    await send(op2, "apply", changes(1, { ...detail, slug: "renamed", trial: { enabled: false, lessonIds: [] } }));
    assert.equal((await row()).id, detail.slug);
    assert.equal((await row()).sections[0].lessons[0].isPublic, false);
    for (const method of ["GET", "HEAD"]) await assert.rejects(asset(method), { status: 403 });
    assert.equal(bytes, 1);
    await send(randomUUID(), "restrict", changes(1), 409);
    assert.equal(remote, 0);
  });
  await t.test("a renamed delivery rechecks due access and retains the non-preview policy", async () => {
    const read = () => getCourseDetail("renamed", "detail-reader");
    assert.equal((await read()).page.syllabus[0].access, "entitled");
    await db.query(`UPDATE orm_rows SET payload=jsonb_set(payload,'{validTo}',to_jsonb($1::text))
      WHERE table_name='entitlements' AND id='reader-grant'`, ["2020-01-01T00:00:00Z"]);
    assert.equal((await read()).page.syllabus[0].access, "locked");
    const grant = await db.query(`SELECT payload->>'state' AS state FROM orm_rows
      WHERE table_name='entitlements' AND id='reader-grant'`);
    assert.equal(grant.rows[0].state, "expired");
  });
  await t.test("batch rollback, hidden, withdrawal and independent revision readback", async () => {
    const op = randomUUID(), hide = randomUUID();
    await send(op, "restrict", [...changes(2), ...changes(8, undefined, randomUUID())], 409);
    assert.ok(!(await row()).adminCatalogueUnavailable);
    await send(hide, "restrict", changes(2));
    await send(hide, "apply", changes(2, { ...detail, liveStatus: "HIDDEN" }));
    assert.equal(await readPublicLessonCourse(detail.slug), null);
    assert.equal((await getCourseDetail(detail.slug, "detail-reader")).hidden, true);
    await send(op, "restrict", changes(3));
    await send(op, "apply", changes(3, null));
    assert.equal((await row()).status, "archived");
    assert.equal((await getCourseDetail(detail.slug, "detail-reader")).course, null);
    assert.equal((await db.query("SELECT revision::integer FROM course_delivery_current WHERE course_id=$1", [id])).rows[0].revision, 4);
    assert.equal(remote, 0);
  });
});
