import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client } from "pg";
import { isolate, SESSION_COOKIE } from "../harness";
import { verifiedUser } from "../../unit/helpers/my-learning";
import * as store from "@/services/productStore";
import { syncCatalogueIfStale } from "@/services/adminCourseMirror";
import { GET, POST } from "@/app/api/reporting/events/route";
import { ensureSchema, getPool } from "@/services/persistence/db";

test("reporting route validates cold public and current hidden enrollment before inserting", async () => {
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
    scoped.searchParams.set("options", "-c search_path=" + schema);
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
  } finally {
    globalThis.fetch = oldFetch;
    await getPool().end();
    await client.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
    await client.end();
    await isolation.restore();
  }
});
