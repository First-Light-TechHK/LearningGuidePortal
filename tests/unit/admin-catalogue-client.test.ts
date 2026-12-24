import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  AdminCatalogueError,
  adminCatalogueConfig,
  getCourse,
  getPopularCourseIds,
  listCourses,
  readCatalogueSnapshot,
  resetAdminCatalogueForTests,
} from "../../services/adminCatalogue";

const controlledKeys = ["PORTAL_COURSE_SOURCE", "ADMIN_PORTAL_BASE_URL", "ADMIN_PORTAL_API_TOKEN", "ADMIN_PORTAL_TIMEOUT_MS"] as const;
const saved = Object.fromEntries(controlledKeys.map(key => [key, process.env[key]]));
const originalFetch = globalThis.fetch;

function enableProjection() {
  process.env.PORTAL_COURSE_SOURCE = "admin";
  process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test/";
  process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function isKind(error: unknown, kind: AdminCatalogueError["kind"]) {
  return error instanceof AdminCatalogueError && error.kind === kind;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAdminCatalogueForTests();
  for (const key of controlledKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

test("the default is store and missing credentials do not change an explicit Admin source", async () => {
  delete process.env.PORTAL_COURSE_SOURCE;
  delete process.env.ADMIN_PORTAL_BASE_URL;
  delete process.env.ADMIN_PORTAL_API_TOKEN;
  const defaults = adminCatalogueConfig();
  assert.equal(defaults.mode, "store");
  assert.equal(defaults.configured, false);

  process.env.PORTAL_COURSE_SOURCE = "admin";
  process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
  process.env.ADMIN_PORTAL_API_TOKEN = "token";
  assert.equal(adminCatalogueConfig().mode, "admin");

  delete process.env.ADMIN_PORTAL_API_TOKEN;
  assert.equal(adminCatalogueConfig().mode, "admin");
  assert.equal(adminCatalogueConfig().configured, false);
  await assert.rejects(listCourses(), error => isKind(error, "disabled"));
});

test("listCourses authenticates with X-API-Key and returns the projection rows", async () => {
  enableProjection();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({ success: true, data: [{ id: "uuid-1", slug: "modeling-life", title: "Modeling life" }] });
  }) as typeof fetch;

  const rows = await listCourses();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, "uuid-1");
  assert.match(seenUrl, /^https:\/\/admin\.sandbox\.test\/api\/portal\/v1\/courses\?limit=200&paged=1$/);
  assert.equal(seenHeaders["X-API-Key"], "service-token");
  assert.equal(seenHeaders.Accept, "application/json");
});

test("getPopularCourseIds reads the operational projection in Admin order", async () => {
  enableProjection();
  let seenUrl = "";
  let seenHeaders: Record<string, string> = {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input);
    seenHeaders = (init?.headers as Record<string, string>) || {};
    return jsonResponse({
      success: true,
      data: { published: true, courses: [{ id: "uuid-2", sortOrder: 0 }, { id: "uuid-1", sortOrder: 1 }] },
    });
  }) as typeof fetch;

  assert.deepEqual(await getPopularCourseIds(), { published: true, courseIds: ["uuid-2", "uuid-1"] });
  assert.equal(seenUrl, "https://admin.sandbox.test/api/portal/v1/popular-courses");
  assert.equal(seenHeaders["X-API-Key"], "service-token");
  assert.equal(seenHeaders.Accept, "application/json");
});

test("getPopularCourseIds reports an unpublished selection and rejects malformed projections", async () => {
  enableProjection();
  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: false, courses: [] } })) as typeof fetch;
  assert.deepEqual(await getPopularCourseIds(), { published: false, courseIds: [] });

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: "yes", courses: [] } })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: true } })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { published: true, courses: [{ id: "ok" }, { id: " " }] } })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  await assert.rejects(getPopularCourseIds(), error => isKind(error, "http") && error instanceof AdminCatalogueError && error.status === 404);
});

test("401 is classified as unauthorized and cools down instead of retrying every request", async () => {
  enableProjection();
  globalThis.fetch = (async () => new Response("{}", { status: 401 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "unauthorized"));

  let calls = 0;
  globalThis.fetch = (async () => { calls += 1; return jsonResponse({ success: true, data: [] }); }) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "unauthorized"));
  assert.equal(calls, 0, "the cooldown must short-circuit before the network");
});

test("403 stays local to a single course and does not poison catalogue or sibling reads", async () => {
  enableProjection();
  globalThis.fetch = async input => {
    const id = new URL(String(input)).pathname.split("/").at(-1);
    if (id === "b") return new Response(null, { status: 403 });
    return jsonResponse({ success: true, data: id === "courses" ? [{ id: "a" }, { id: "c" }] : { id } });
  };
  assert.equal((await getCourse("a")).id, "a");
  await assert.rejects(getCourse("b"), { kind: "http", status: 403 });
  assert.equal((await getCourse("c")).id, "c");
  assert.equal((await listCourses()).length, 2);
});

test("401 cooldown allows one recovery probe and never carries across credential changes", async t => {
  enableProjection();
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let calls = 0;
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  globalThis.fetch = async () => {
    calls++;
    if (calls <= 2) return new Response(null, {status:401});
    if (calls === 3) { started.resolve(); await release.promise; }
    return jsonResponse({success:true, data:[]});
  };
  await assert.rejects(listCourses(), {kind:"unauthorized"});
  t.mock.timers.tick(30_001);
  await assert.rejects(listCourses(), {kind:"unauthorized"});
  await assert.rejects(getCourse("a"), {kind:"unauthorized"});
  assert.equal(calls, 2);
  t.mock.timers.tick(30_001);
  const probe = listCourses();
  try {
    await started.promise;
    await assert.rejects(listCourses(), {kind:"unauthorized"});
    assert.equal(calls, 3);
  } finally { release.resolve(); await probe; }
  assert.deepEqual(await listCourses(), []);
  globalThis.fetch = async () => new Response(null, {status:401});
  await assert.rejects(listCourses(), {kind:"unauthorized"});
  process.env.ADMIN_PORTAL_API_TOKEN = "new-fixture";
  globalThis.fetch = async () => jsonResponse({success:true, data:[]});
  assert.deepEqual(await listCourses(), []);
});

test("a late 401 from a retired credential cannot reopen the new credential's circuit", async () => {
  enableProjection();
  const release = Promise.withResolvers<void>();
  globalThis.fetch = async () => {
    await release.promise;
    return new Response(null, { status: 401 });
  };
  const pending = listCourses();
  process.env.ADMIN_PORTAL_API_TOKEN = "replacement-fixture";
  globalThis.fetch = async () => jsonResponse({success: true, data: []});
  assert.deepEqual(await listCourses(), []);
  release.resolve();
  await assert.rejects(pending, { kind: "unauthorized" });
  assert.deepEqual(await listCourses(), []);
});

test("cancelling a mode change stops its Admin detail check without cancelling another request", async () => {
  enableProjection();
  const signals: AbortSignal[] = [];
  globalThis.fetch = async (input, init) => {
    assert.ok(init?.signal);
    signals.push(init.signal);
    return jsonResponse({ success: true, data: { id: String(input).split("/").at(-1) } });
  };
  const first = new AbortController();
  const calls = [getCourse("course-a", false, first.signal), getCourse("course-b")];
  first.abort();
  await Promise.all(calls);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false]);
});

test("timeouts, network failures and HTTP errors are distinguished", async () => {
  enableProjection();
  globalThis.fetch = (async () => { const error = new Error("aborted"); error.name = "AbortError"; throw error; }) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "timeout"));

  globalThis.fetch = (async () => { throw new Error("boom"); }) as typeof fetch;
  await assert.rejects(getCourse("uuid-1"), error => isKind(error, "network"));

  globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "http"));
});

test("an invalid JSON body, unsuccessful envelope or malformed detail is rejected", async () => {
  enableProjection();

  globalThis.fetch = (async () => new Response("not json", { status: 200 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: false, error: { code: "X" } })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "invalid"));

  globalThis.fetch = (async () => jsonResponse({ success: true, data: { slug: "no-id" } })) as typeof fetch;
  await assert.rejects(getCourse("uuid-1"), error => isKind(error, "invalid"));
});


test("reads all cursor pages and rejects repeated pages and later failures", async () => {
  enableProjection();
  const page = Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}` }));
  const urls: string[] = [];
  globalThis.fetch = (async input => {
    urls.push(String(input));
    return jsonResponse({ success: true, data: urls.length === 1 ? page : [{ id: "last" }] });
  }) as typeof fetch;
  assert.equal((await listCourses()).length, 201);
  assert.match(urls[1]!, /afterId=id-199$/);
  globalThis.fetch = (async () => jsonResponse({ success: true, data: page })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "invalid"));
  let calls = 0;
  globalThis.fetch = (async () => ++calls === 1 ? jsonResponse({ success: true, data: page }) : new Response("", { status: 500 })) as typeof fetch;
  await assert.rejects(listCourses(), error => isKind(error, "http"));
});

test("snapshot pagination rejects invented or non-advancing cursors", async () => {
  enableProjection();
  const page = (courses: Array<{ id: string }>, nextAfterId: string) =>
    jsonResponse({ success: true, data: { courses, nextAfterId, completeness: "complete", unavailableIds: [] } });
  globalThis.fetch = async () => page([], "unscanned");
  await assert.rejects(readCatalogueSnapshot(), error => isKind(error, "invalid"));
  globalThis.fetch = async () => page([{ id: "a" }], "unscanned");
  await assert.rejects(readCatalogueSnapshot(), error => isKind(error, "invalid"));
  globalThis.fetch = async input => new URL(String(input)).searchParams.has("afterId")
    ? page([{ id: "a" }], "a") : page([{ id: "b" }], "b");
  await assert.rejects(readCatalogueSnapshot(), error => isKind(error, "invalid"));
});
