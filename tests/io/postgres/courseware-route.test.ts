import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { Client } from "pg";
import type { CoursewareReference, CoursewareState } from "@/contracts/courseware";
import type { ProductConversation, ProductEntitlement, ProductUser } from "@/contracts/product";
import { editProductData } from "@/repositories/productRepository";
import { createSession, deleteSession } from "@/services/loginSessions";
import { getPool, postgresSsl } from "@/services/persistence/db";
import { saveConversation } from "@/services/productStore";
import { installNextHeadersMock, setCookie, clearCookies, SESSION_COOKIE } from "../harness";
import { COURSE_ID, PREVIEW_LP, PRIVATE_LP } from "../../unit/helpers/my-learning";

const origin = "http://portal.test";
const admin = "http://admin.test";
const at = "2026-01-01T00:00:00Z";
const reference: CoursewareReference = {
  id: "ref", releaseId: "release", versionId: "v1", coursewareId: "example", label: "Example",
  scope: "lesson", recommend: true, guide: "Change x.", inputs: { x: 1 },
  manifest: {
    protocol: 1, entry: "index.html", title: "Example", teachingNotes: "Observe x.",
    inputs: { x: { type: "number", label: "X", meaning: "Input" } }, outputs: {}, actions: {},
  },
};
const state = (x: number): CoursewareState => ({ inputs: { x }, outputs: {}, actions: [] });
const learner = (id: string): ProductUser => ({
  id, email: id + "@example.test", nickname: id, status: "active", role: "student",
  locale: "en-GB", createdAt: at, emailVerifiedAt: at, passwordHash: null,
});
const grant = (userId: string): ProductEntitlement => ({
  id: "grant-" + userId, userId, courseId: COURSE_ID, scope: "course", scopeId: COURSE_ID,
  state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z",
});
function conversation(id: string, userId: string, lessonId: string): ProductConversation {
  return {
    id, userId, courseId: COURSE_ID, lessonId, mode: "lecture", updatedAt: at,
    messages: [
      { role: "user", createdAt: at, content: "Show the example." },
      { role: "assistant", createdAt: at, content: "Change x.", courseware: { instanceId: "card", reference, initialInputs: { x: 1 } } },
    ],
    coursewareStates: { card: state(1) },
  };
}

test("courseware routes isolate preview, restore real writes, and reject canceled or stale intents", async t => {
  const url = process.env.DATABASE_URL;
  assert.ok(url, "A disposable PostgreSQL database is required.");
  const schema = "m14_routes_" + randomUUID().replaceAll("-", "");
  const scoped = new URL(url);
  scoped.searchParams.set("options", "-c search_path=" + schema);
  const db = new Client({ connectionString: url, ssl: postgresSsl(url) });
  const env = { ...process.env };
  const originalFetch = globalThis.fetch;
  await db.connect();
  await db.query("CREATE SCHEMA " + schema + "; SET search_path TO " + schema);
  t.after(async () => {
    globalThis.fetch = originalFetch;
    clearCookies();
    await getPool().end();
    await db.end();
    process.env = env;
  });
  Object.assign(process.env, {
    DATABASE_URL: scoped.toString(), STORAGE_BACKEND: "postgres", DATA_S3_BUCKET: "unused-local", PORTAL_COURSE_SOURCE: "store",
    TUTOR_FEEDBACK_BACKOFFICE_URL: admin, KS_TUTOR_BASE_URL: admin,
    KS_TUTOR_API_KEY: "synthetic-service-key", SESSION_SECRET: "synthetic-ticket-secret",
  });
  installNextHeadersMock();
  const { GET, PUT } = await import("@/app/api/courseware/route");
  const files = await import("@/app/api/courseware/files/[token]/[...path]/route");
  const preview = await import("@/app/api/study/preview/route");
  const study = await import("@/app/api/study/events/route");
  const tutor = await import("@/app/api/ai-tutor/route");

  const ownerId = "card-owner", otherId = "card-peer";
  await editProductData(data => { data.users.push(learner(ownerId), learner(otherId)); });
  const owner = await createSession(ownerId);
  const other = await createSession(otherId);
  const query = new URLSearchParams({ courseId: COURSE_ID, lessonId: PREVIEW_LP });
  const referenceQuery = new URLSearchParams({ ...Object.fromEntries(query), referenceId: reference.id, releaseId: reference.releaseId });
  const cardQuery = new URLSearchParams({ ...Object.fromEntries(query), conversationId: "target-chat", instanceId: "card" });
  const control = { fileStatus: 200, availabilityStatus: 200, gets: 0, fileGets: 0 };
  let onAvailability: ((signal: AbortSignal) => Promise<void>) | undefined;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, admin, "only synthetic courseware and tutor requests are permitted");
    if (url.pathname.startsWith("/api/portal/v1/courseware/")) {
      assert.equal(init?.cache, "no-store");
      if (url.pathname.endsWith("/availability")) {
        await onAvailability?.(init!.signal!);
        return control.availabilityStatus === 410
          ? Response.json({ error: { code: "COURSEWARE_WITHDRAWN" } }, { status: 410 })
          : new Response(null, { status: control.availabilityStatus });
      }
      if (url.pathname.includes("/files/")) {
        control.fileGets++;
        return new Response(control.fileStatus === 200 ? "<p>Example file</p>" : null, {
          status: control.fileStatus, headers: { "Content-Type": "text/html" },
        });
      }
      control.gets++;
      return Response.json({ data: [reference] });
    }
    if (url.pathname === "/api/user/ai-tutors") return Response.json({ data: [{
      externalId: COURSE_ID, courseRef: { source: "legacy", key: COURSE_ID }, available: true, online: true,
    }] });
    assert.match(url.pathname, /\/welcome$/);
    return Response.json({ data: {} });
  };

  function request(path: string, method = "GET", options: {
    token?: string | null; expected?: string; body?: unknown; signal?: AbortSignal;
  } = {}) {
    const token = options.token === undefined ? owner.token : options.token;
    return new Request(origin + path, {
      method, signal: options.signal, body: options.body === undefined ? undefined : JSON.stringify(options.body),
      headers: {
        Origin: origin, "Content-Type": "application/json",
        ...(token ? { Cookie: SESSION_COOKIE + "=" + token } : {}),
        ...(options.expected ? { "X-LG-Expected-User": options.expected } : {}),
      },
    });
  }
  function save(x: number, options: { token?: string; expected?: string; signal?: AbortSignal; lessonId?: string } = {}) {
    return PUT(request("/api/courseware", "PUT", { ...options, body: {
      courseId: COURSE_ID, lessonId: options.lessonId ?? PREVIEW_LP, conversationId: "target-chat",
      instanceId: "card", state: state(x),
    } }));
  }
  async function snapshot(omitTarget = false) {
    const { rows: [row] } = await db.query(`
      SELECT (SELECT json_agg(json_build_array(path, xmin::text) ORDER BY path) FROM app_files) AS files,
        (SELECT json_agg(json_build_array(table_name, id, payload, xmin::text) ORDER BY table_name, id)
          FROM orm_rows WHERE NOT ($1::boolean AND table_name='conversations' AND id='target-chat')) AS records`,
    [omitTarget]);
    return row;
  }
  async function storedState() {
    return (await db.query("SELECT payload->'coursewareStates'->'card' AS state FROM orm_rows WHERE table_name='conversations' AND id='target-chat'")).rows[0]?.state;
  }
  async function file(path: string, signal?: AbortSignal) {
    const [, , , , token, ...segments] = path.split("/");
    return files.GET(request(path, "GET", { token: null, signal }), { params: Promise.resolve({ token, path: segments }) });
  }

  await t.test("preview grant denial and public open leave physical rows unchanged", async () => {
    const before = await snapshot();
    setCookie(SESSION_COOKIE, owner.token);
    try {
      const response = await preview.POST(request("/api/study/preview", "POST", {
        expected: ownerId, body: { courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "open", accessContext: "entitled" },
      }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { record: null });
    } finally {
      clearCookies();
    }
    assert.equal((await GET(request("/api/courseware?" + referenceQuery, "GET", { token: null }))).status, 401);
    assert.equal((await GET(request("/api/courseware?" + referenceQuery))).status, 403);
    assert.equal((await save(2)).status, 403);
    assert.equal(control.gets, 0);
    assert.deepEqual(await snapshot(), before);
  });

  await editProductData(data => { data.entitlements.push(grant(ownerId), grant(otherId)); });
  await saveConversation(conversation("target-chat", ownerId, PREVIEW_LP));
  await saveConversation(conversation("other-lesson", ownerId, PRIVATE_LP));
  await saveConversation(conversation("other-user", otherId, PREVIEW_LP));

  await t.test("the formal learning endpoint records only the entitled study event", async () => {
    const before = (await db.query("SELECT count(*)::int AS count FROM orm_rows WHERE table_name='studyEvents'")).rows[0].count;
    setCookie(SESSION_COOKIE, owner.token);
    try {
      const response = await study.POST(request("/api/study/events", "POST", {
        body: { courseId: COURSE_ID, lessonId: PREVIEW_LP, event: "open", clientEventId: "formal-open", seconds: 0 },
      }));
      assert.equal(response.status, 200);
      assert.equal((await response.json()).record.userId, ownerId);
    } finally {
      clearCookies();
    }
    const result = await db.query("SELECT payload FROM orm_rows WHERE table_name='studyEvents'");
    assert.equal(result.rowCount, before + 1);
    const { payload } = result.rows.find(row => row.payload.clientEventId === "formal-open")!;
    assert.equal(payload.accessContext, "entitled");
    assert.equal(payload.userId, ownerId);
    assert.equal(payload.lessonId, PREVIEW_LP);
  });

  let filePath = "";
  await t.test("formal learning reads and writes only its course, learner and card", async () => {
    const before = await snapshot(true);
    const open = await GET(request("/api/courseware?" + referenceQuery, "GET", { expected: ownerId }));
    assert.equal(open.status, 200);
    assert.equal(open.headers.get("Cache-Control"), "private, no-store");
    filePath = (await open.json()).url;
    const asset = await file(filePath);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), "<p>Example file</p>");
    assert.equal(asset.headers.get("Cache-Control"), "private, no-store");
    assert.equal((await GET(request("/api/courseware?" + cardQuery, "GET", { token: other.token }))).status, 404);
    assert.equal((await save(2, { token: other.token, expected: ownerId })).status, 403);
    assert.equal((await save(2, { token: other.token })).status, 404);
    assert.equal((await save(2, { lessonId: PRIVATE_LP })).status, 404);
    assert.equal((await save(2)).status, 200);
    assert.deepEqual(await storedState(), state(2));
    const history = await tutor.GET(request("/api/ai-tutor?" + query, "GET", { expected: ownerId }));
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).conversation.coursewareStates, { card: state(2) });
    const replay = await snapshot();
    assert.equal((await save(2)).status, 200);
    assert.deepEqual(await snapshot(), replay);
    assert.deepEqual(await snapshot(true), before);
  });

  await t.test("503 is private and recoverable; withdrawal and invalid files stay denied", async () => {
    const before = await snapshot();
    control.fileStatus = 503;
    const transient = await file(filePath);
    assert.equal(transient.status, 503);
    assert.equal(transient.headers.get("Cache-Control"), "private, no-store");
    control.fileStatus = 200;
    assert.equal((await file(filePath)).status, 200);
    control.availabilityStatus = 503;
    assert.equal((await save(3)).status, 503);
    control.availabilityStatus = 410;
    const open = await GET(request("/api/courseware?" + cardQuery));
    assert.equal(open.status, 410);
    assert.equal((await open.json()).code, "COURSEWARE_WITHDRAWN");
    assert.equal((await save(3)).status, 410);
    control.fileStatus = 410;
    assert.equal((await file(filePath)).status, 410);
    control.fileStatus = 200;
    control.availabilityStatus = 200;
    const count = control.fileGets;
    assert.equal((await file("/api/courseware/files/invalid/index.html")).status, 404);
    assert.equal(control.fileGets, count);
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("request cancellation while waiting for the write lock protects every row", async () => {
    const before = await snapshot();
    const controller = new AbortController();
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(719306, hashtext($1))", [ownerId]);
    const pending = save(4, { signal: controller.signal });
    try {
      let waiting = false;
      for (let i = 0; i < 50 && !waiting; i++) {
        const { rows: [probe] } = await db.query("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=719306 AND NOT granted) AS waiting");
        waiting = probe.waiting;
        if (!waiting) await delay(20);
      }
      assert.ok(waiting, "the real save must reach the held learner lock");
      controller.abort();
    } finally {
      await db.query("ROLLBACK");
      assert.equal((await pending).status, 409);
    }
    assert.deepEqual(await snapshot(), before);
  });

  await t.test("a grant removed while checking release denies the write and the prior file URL", async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onAvailability = async () => { entered.resolve(); await release.promise; };
    const saving = save(5);
    await Promise.race([entered.promise, saving.then(response => assert.fail("Release check was skipped: " + response.status))]);
    try {
      await editProductData(data => { data.entitlements.find(item => item.id === grant(ownerId).id)!.state = "revoked"; });
      const before = await snapshot();
      release.resolve();
      assert.equal((await saving).status, 409);
      const count = control.fileGets;
      assert.equal((await file(filePath)).status, 404);
      assert.equal((await GET(request("/api/courseware?" + cardQuery))).status, 403);
      assert.equal(control.fileGets, count);
      assert.deepEqual(await snapshot(), before);
    } finally {
      onAvailability = undefined;
      release.resolve();
    }
  });

  await t.test("a session revoked during the release check keeps the stored card", async () => {
    await editProductData(data => { data.entitlements.find(item => item.id === grant(ownerId).id)!.state = "active"; });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    onAvailability = async () => { entered.resolve(); await release.promise; };
    const saving = save(6);
    await Promise.race([entered.promise, saving.then(response => assert.fail("Release check was skipped: " + response.status))]);
    try {
      await deleteSession(owner.token);
      const before = await snapshot();
      release.resolve();
      assert.equal((await saving).status, 409);
      assert.equal((await save(6)).status, 401);
      assert.deepEqual(await storedState(), state(2));
      assert.deepEqual(await snapshot(), before);
    } finally {
      onAvailability = undefined;
      release.resolve();
    }
  });
});
