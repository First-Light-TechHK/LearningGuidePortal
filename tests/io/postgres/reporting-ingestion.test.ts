import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "pg";
import { isolate, SESSION_COOKIE } from "../harness";
import { verifiedUser } from "../../unit/helpers/my-learning";
import { hashToken } from "@/services/productIdentity";
import * as store from "@/services/productStore";
import { syncCatalogueIfStale } from "@/services/adminCourseMirror";
import { GET, POST } from "@/app/api/reporting/events/route";
import { ensureSchema, getPool } from "@/services/persistence/db";

test("reporting route validates cold public and current hidden enrollment before inserting", async t => {
  const db = process.env.DATABASE_URL;
  assert.ok(db);
  const schema = "reporting_" + randomUUID().replaceAll("-", "");
  const client = new Client({ connectionString: db, ssl: false });
  const migration = await readFile(path.resolve("db/migrations/030_reporting_events.sql"), "utf8");
  await client.connect();
  const isolation = await isolate("reporting-ingestion-");
  const oldFetch = globalThis.fetch;
  try {
    await client.query("CREATE SCHEMA " + schema + "; SET search_path TO " + schema);
    await client.query(migration);
    const scoped = new URL(db);
    scoped.searchParams.set("options", "-c search_path=" + schema + " -c lock_timeout=1500");
    process.env.DATABASE_URL = scoped.toString();
    process.env.DATABASE_SSL = "0";
    process.env.STORAGE_BACKEND = "postgres";
    process.env.DATA_S3_BUCKET = "local-test-no-s3";
    await ensureSchema();
    Object.assign(process.env, { PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid",
      ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
      REPORTING_ANALYTICS_APPROVED: "true", REPORTING_ANALYTICS_START_DATE: "2026-12-01" });
    let liveStatus = "ONLINE";
    let reads = 0, unavailable = false;
    const row = () => ({ id: "admin-aa", slug: "case-aa", title: "A", category: "Science",
      publishedVersionId: "v1", lessonCount: 1, liveStatus });
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      if (url.hostname !== "projection.invalid") throw Error("unexpected network");
      reads++;
      if (unavailable) return new Response(null, { status: 503 });
      if (liveStatus === "OFFLINE" && !url.pathname.endsWith("/courses")) return new Response(null, { status: 404 });
      const data = url.pathname.endsWith("/courses") ? {
        courses: liveStatus === "OFFLINE" ? [] : [row()], unavailableIds: [], completeness: "complete", nextAfterId: null,
      } : { ...row(),
        trial: { enabled: true, lessonIds: ["lesson"] },
        sections: [{ id: "s", lessons: [{ id: "lesson", title: "Lesson", isPublic: true,
          durationSeconds: 120, contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Hello</p>", nodes: [] }] }] }] };
      return Response.json({ success: true, data });
    };
    const learner = await verifiedUser(store, "learner@example.test");
    const outsider = await verifiedUser(store, "outsider@example.test");
    await store.listPublishedCourses();
    await store.editProductData(data => data.entitlements.push({ id: "grant", userId: learner.id, courseId: "case-aa",
      state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: "case-aa" }));
    const token = (await store.createSession(learner.id)).token;
    const other = (await store.createSession(outsider.id)).token;
    const send = async (session: string, lessonId = "lesson", id = randomUUID(), context?: string) => POST(new Request("https://site.example/api/reporting/events", {
      method: "POST", headers: { ...(context ? { "x-reporting-context": context } : {}), host: "site.example", origin: "https://site.example",
        cookie: SESSION_COOKIE + "=" + session + "; lg_analytics_consent=optional", "user-agent": "Browser/1" },
      body: JSON.stringify({ id, visitorId: randomUUID(), type: "lesson", courseId: "case-aa", lessonId }),
    }));
    const count = async () => Number((await client.query("SELECT count(*) AS n FROM reporting_page_events")).rows[0].n);
    const duplicate = randomUUID();
    assert.equal((await send(other, "lesson", duplicate)).status, 204);
    assert.equal((await send(other, "lesson", duplicate)).status, 204);
    assert.equal(await count(), 1);
    assert.equal((await send(other, "missing")).status, 400);
    liveStatus = "HIDDEN";
    assert.equal(await syncCatalogueIfStale(true), true);
    assert.equal((await send( token)).status, 204);
    assert.equal((await send(other)).status, 400);
    assert.equal(await count(), 2);
    await store.editProductData(data => { data.entitlements.find(g => g.id === "grant")!.state = "revoked"; });
    assert.equal((await send(token)).status, 400);
    assert.equal(await count(), 2);
    await store.editProductData(data => { data.entitlements.find(g => g.id === "grant")!.state = "active"; });
    liveStatus = "OFFLINE";
    assert.equal(await syncCatalogueIfStale(true), true);
    assert.equal((await send(token)).status, 400);
    assert.equal(await count(), 2);
    liveStatus = "ONLINE";
    assert.equal(await syncCatalogueIfStale(true), true);
    assert.equal((await send(other)).status, 204);
    assert.equal(await count(), 3);
    const replay = randomUUID();
    const preflight = await GET(new Request("https://site.example/api/reporting/events", { headers: {
      host: "site.example", cookie: SESSION_COOKIE + "=" + other + "; lg_analytics_consent=optional", "x-reporting-event": replay,
    } }));
    const context = preflight.headers.get("x-reporting-context");
    assert.ok(context);
    assert.equal((await send(token, "lesson", replay, context)).status, 409, "never move a retry to another account");
    assert.equal((await send(other, "lesson", randomUUID(), context)).status, 409, "never reuse another opening");
    reads = 0;
    unavailable = true;
    assert.equal((await send(other, "lesson", replay, context)).status, 503);
    assert.equal(reads, 1, "a transient verifier failure must not start a second catalogue read");
    assert.equal(await count(), 3);
    unavailable = false;
    assert.equal((await send(other, "lesson", replay, context)).status, 204);
    assert.equal((await send(other, "lesson", replay, context)).status, 204);
    assert.equal(await count(), 4);
    const ids = (await client.query("SELECT DISTINCT course_id FROM reporting_page_events")).rows;
    assert.deepEqual(ids, [{ course_id: "admin-aa" }]);

    // A normal visit has no course reference. Consent and identity are checked
    // on both requests; the POST must never inherit the approval's identity.
    const endpoint = "https://site.example/api/reporting/events";
    const headers = (session: string) => ({
      host: "site.example", origin: "https://site.example", "user-agent": "Browser/1",
      cookie: SESSION_COOKIE + "=" + session + "; lg_analytics_consent=optional",
    });
    const approve = (session: string, id: string) => GET(new Request(endpoint, {
      headers: { ...headers(session), "x-reporting-event": id },
    }));
    await t.test("a changed lesson viewer is rejected before reading the course or product file", async () => {
      const id = randomUUID();
      const approved = await approve(token, id);
      assert.equal(approved.status, 200);
      const bound = approved.headers.get("x-reporting-context");
      assert.ok(bound);
      const previousCount = await count();
      const previousReads = reads;
      await client.query("BEGIN");
      try {
        await client.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
        const rejected = await send(other, "lesson", id, bound);
        assert.equal(rejected.status, 409);
        assert.equal(reads, previousReads);
        assert.equal(await count(), previousCount);
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal((await client.query("SELECT 1 FROM reporting_page_events WHERE event_id=$1", [id])).rowCount, 0);
    });
    const visitorId = randomUUID();
    const visit = (session: string, id: string, bound?: string) => POST(new Request(endpoint, {
      method: "POST", headers: { ...headers(session), ...(bound ? { "x-reporting-context": bound } : {}) },
      body: JSON.stringify({ type: "visit", id, visitorId }),
    }));
    const owners = async (id: string) => (await client.query(
      "SELECT student_id FROM reporting_page_events WHERE event_id=$1 AND event_type='visit' AND visitor_id=$2",
      [id, visitorId])).rows.map(row => row.student_id);
    const versions = async () => (await client.query(`
      SELECT path AS key, xmin::text FROM app_files
      UNION ALL SELECT table_name || ':' || id, xmin::text FROM orm_rows ORDER BY 1`)).rows;
    const duplicateToken = randomUUID();
    await store.editProductData(data => {
      const session = { tokenHash: hashToken(duplicateToken), createdAt: "2025-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" };
      data.sessions.push({ ...session, id: "first", userId: learner.id }, { ...session, id: "second", userId: outsider.id });
    });
    const beforeReads = reads;
    await t.test("signed-in visit and anonymous miss work while the product file is unavailable", async () => {
      const id = randomUUID(), miss = randomUUID(), unknown = randomUUID();
      const before = await versions();
      await client.query("BEGIN");
      try {
        await client.query("LOCK TABLE app_files IN ACCESS EXCLUSIVE MODE");
        const approval = await approve(token, id);
        const header = approval.headers.get("x-reporting-context");
        const write = await visit(token, id, header ?? undefined);
        assert.deepEqual([approval.status, write.status], [200, 204]);
        assert.ok(header);
        assert.equal((await visit(token, id, header)).status, 204);
        assert.equal((await visit(other, id, header)).status, 409);
        assert.deepEqual(await owners(id), [learner.id]);
        const anonymous = (await approve(unknown, miss)).headers.get("x-reporting-context");
        assert.ok(anonymous);
        assert.equal((await visit(unknown, miss, anonymous)).status, 204);
        assert.deepEqual(await owners(miss), [null]);
      } finally {
        await client.query("ROLLBACK");
      }
      assert.deepEqual(await versions(), before);
    });
    await t.test("a concurrent replay adds one hit and a failed projection leaves neither row", async () => {
      const stableVisitor = randomUUID();
      const sendVisit = (id: string) => POST(new Request(endpoint, {
        method: "POST", headers: headers(token),
        body: JSON.stringify({ type: "visit", id, visitorId: stableVisitor }),
      }));
      const counts = async () => (await client.query(`
        SELECT (SELECT count(*)::int FROM reporting_page_events WHERE visitor_id=$1) AS events,
               (SELECT sum(hits)::int FROM reporting_daily_visitors WHERE visitor_id=$1) AS hits
      `, [stableVisitor])).rows[0];
      const id = randomUUID();
      assert.deepEqual((await Promise.all([sendVisit(id), sendVisit(id)])).map(result => result.status), [204, 204]);
      assert.deepEqual(await counts(), { events: 1, hits: 1 });
      const failure = randomUUID();
      await client.query(`CREATE FUNCTION fixture_fail_delta() RETURNS trigger LANGUAGE plpgsql AS $fixture$
        BEGIN
          RAISE EXCEPTION 'invalid reporting projection' USING ERRCODE = '22000';
        END
        $fixture$;
        CREATE TRIGGER fixture_fail_delta BEFORE INSERT OR UPDATE ON reporting_daily_visitors
        FOR EACH ROW WHEN (NEW.visitor_id = '${stableVisitor}'::uuid) EXECUTE FUNCTION fixture_fail_delta()`);
      try {
        assert.equal((await sendVisit(failure)).status, 503);
        assert.deepEqual(await counts(), { events: 1, hits: 1 });
        assert.deepEqual((await client.query("SELECT event_id FROM reporting_page_events WHERE visitor_id=$1", [stableVisitor])).rows,
          [{ event_id: id }]);
      } finally {
        await client.query("DROP TRIGGER fixture_fail_delta ON reporting_daily_visitors; DROP FUNCTION fixture_fail_delta()");
      }
      assert.equal((await sendVisit(failure)).status, 204);
      assert.deepEqual(await counts(), { events: 2, hits: 2 });
    });
    await t.test("Hong Kong day rollover rejects both old approval and a stale app clock", async t => {
      const { now, midnight } = (await client.query(`SELECT now() AS now,
        date_trunc('day', now() AT TIME ZONE 'Asia/Hong_Kong') AT TIME ZONE 'Asia/Hong_Kong' AS midnight`)).rows[0];
      const id = randomUUID();
      const past = new Date(midnight.getTime() - 1);
      t.mock.timers.enable({ apis: ["Date"], now: past });
      try {
        const previous = (await approve(token, id)).headers.get("x-reporting-context");
        assert.ok(previous);
        t.mock.timers.setTime(now.getTime());
        assert.equal((await visit(token, id, previous)).status, 409, "previous-day approval cannot move an event");
        t.mock.timers.setTime(past.getTime());
        assert.equal((await visit(token, id, previous)).status, 409, "the database rejects the stale receipt day");
        assert.deepEqual(await owners(id), []);
        const refused = await POST(new Request(endpoint, {
          method: "POST", headers: { ...headers(token), cookie: SESSION_COOKIE + "=" + token },
          body: JSON.stringify({ type: "visit", id, visitorId }),
        }));
        assert.equal(refused.status, 403);
        assert.deepEqual(await owners(id), []);
      } finally {
        t.mock.timers.reset();
      }
      const current = (await approve(token, id)).headers.get("x-reporting-context");
      assert.ok(current);
      assert.equal((await visit(token, id, current)).status, 204);
      assert.deepEqual(await owners(id), [learner.id]);
    });
    await t.test("visits recheck exclusions and revocation without refreshing the catalogue", async () => {
      const id = randomUUID();
      const header = (await approve(other, id)).headers.get("x-reporting-context");
      assert.ok(header);
      process.env.REPORTING_EXCLUDED_STUDENT_IDS = outsider.id;
      try {
        assert.equal((await visit(other, id, header)).status, 204);
        assert.deepEqual(await owners(id), []);
      } finally {
        delete process.env.REPORTING_EXCLUDED_STUDENT_IDS;
      }
      await store.deleteSession(other);
      assert.equal((await visit(other, id, header)).status, 409);
      assert.deepEqual(await owners(id), []);
      assert.equal((await visit(other, id)).status, 204);
      assert.deepEqual(await owners(id), [null]);
    });
    await t.test("ambiguous sessions and a document override use the stored viewer in the original order", async () => {
      const id = randomUUID(), replaced = randomUUID();
      assert.equal((await visit(duplicateToken, id)).status, 204);
      assert.deepEqual(await owners(id), [learner.id]);
      const header = (await approve(token, replaced)).headers.get("x-reporting-context");
      assert.ok(header);
      await client.query("INSERT INTO orm_rows(table_name,id,payload) VALUES ('doc:sessions','sessions',$1)", [
        JSON.stringify([{ id: "override", tokenHash: hashToken(token), userId: outsider.id,
          createdAt: "2025-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z" }]),
      ]);
      try {
        assert.equal((await visit(token, replaced, header)).status, 409);
        assert.deepEqual(await owners(replaced), []);
        const current = (await approve(token, replaced)).headers.get("x-reporting-context");
        assert.ok(current);
        assert.equal((await visit(token, replaced, current)).status, 204);
        assert.deepEqual(await owners(replaced), [outsider.id]);
      } finally {
        await client.query("DELETE FROM orm_rows WHERE table_name='doc:sessions'");
      }
    });
    await t.test("missing coverage needs actual stored data and cannot manufacture a viewer or a visit", async () => {
      const legacy = randomUUID(), missing = randomUUID();
      await client.query("DELETE FROM product_row_state");
      assert.equal((await visit(token, legacy)).status, 204);
      assert.deepEqual(await owners(legacy), [learner.id]);
      await client.query("DELETE FROM app_files WHERE path='learning_guide/product.json'");
      const before = await versions();
      assert.equal((await approve(token, missing)).status, 503);
      assert.equal((await visit(token, missing)).status, 503);
      assert.deepEqual(await owners(missing), []);
      assert.deepEqual(await versions(), before);
    });
    assert.equal(reads, beforeReads, "visits do not fetch or repair a course mirror");
  } finally {
    globalThis.fetch = oldFetch;
    await getPool().end();
    await client.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await client.end();
    await isolation.restore();
  }
});
