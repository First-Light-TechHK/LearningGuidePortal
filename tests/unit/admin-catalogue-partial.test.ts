import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isolate, jsonRequest, SESSION_COOKIE } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";
import * as store from "../../services/productStore";

const rows = ["a", "b", "c"].map(id => ({
  id: "upstream-" + id, slug: "fixture-" + id, title: id, category: "Science", publishedVersionId: "v1-" + id, lessonCount: 1,
}));
const success = (data: unknown) => Response.json({ success: true, data });
const page = (courses = rows, unavailableIds: string[] = [], nextAfterId: string | null = null) =>
  success({ courses, unavailableIds, completeness: unavailableIds.length ? "partial" : "complete", nextAfterId });

async function fixture(t: TestContext) {
  const { restore } = await isolate("lg-admin-partial-");
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  });
  Object.assign(process.env, {
    PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid", ADMIN_PORTAL_API_TOKEN: "fixture",
    ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
  });
  const detail = (row: typeof rows[number]) => success({
    ...row, trial: { enabled: true, lessonIds: ["lesson"] },
    sections: [{ id: "section", lessons: [{ id: "lesson", title: "Chapter", isPublic: true, durationSeconds: 120,
      contents: [{ id: "point", type: "text", mode: "lecture", html: "<p>Read</p>", nodes: [] }] }] }],
  });
  const upstream = { list: async (_url: URL, _signal?: AbortSignal | null) => success(rows), detail: async (row: typeof rows[number]) => detail(row) };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "projection.invalid");
    if (url.pathname.endsWith("/courses")) return upstream.list(url, init?.signal);
    const row = rows.find(row => url.pathname.endsWith("/" + row.id));
    return row ? upstream.detail(row) : new Response(null, { status: 404 });
  };
  const { id: userId } = await verifiedUser(store, "catalogue-reader@example.test");
  const visible = async () => (await store.listPublishedCourses()).filter(course => course.origin === "admin").map(course => course.id);
  assert.deepEqual(await visible(), rows.map(row => row.slug));
  await store.editProductData(data => {
    for (const row of rows) data.entitlements.push({
      id: "grant-" + row.id, userId, courseId: row.slug, scope: "course", scopeId: row.slug, state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z",
    });
  });
  return { upstream, userId, detail, visible };
}

test("partial pages preserve uncertain rows and only authorize verified courses", async t => {
  const { upstream, userId, visible } = await fixture(t);
  const [a, b, c] = rows;
  upstream.list = async url => {
    assert.equal(url.searchParams.get("snapshot"), "1");
    if (!url.searchParams.has("afterId")) return page([a], [], a.id);
    if (url.searchParams.get("afterId") === a.id) return page([], [b.id], b.id);
    assert.equal(url.searchParams.get("afterId"), b.id);
    return page([c]);
  };
  assert.deepEqual(await visible(), [a.slug, c.slug]);
  for (const row of [a, c]) {
    assert.ok(await store.getEnrolledCourse(row.slug, userId));
    assert.equal((await store.checkEntitlement(userId, row.slug)).allowed, true);
  }
  assert.equal(await store.getProductCourse(b.slug), null);
  assert.equal(await store.getProductCourse(b.slug, "public-lesson"), null);
  assert.equal(await store.getEnrolledCourse(b.slug, userId), null);
  assert.equal((await store.checkEntitlement(userId, b.slug)).allowed, false);
  assert.equal((await store.readProductData()).courses.find(course => course.id === b.slug)?.status, "published");

  // A verified prefix survives transport failure. Unscanned rows still require live detail.
  upstream.list = async url => url.searchParams.has("afterId") ? new Response(null, { status: 503 }) : page([a], [], a.id);
  assert.deepEqual(await visible(), [a.slug]);
  assert.ok(await store.getProductCourse(a.slug));
  assert.equal((await store.checkEntitlement(userId, a.slug)).allowed, true);

  // A complete empty catalogue is affirmative withdrawal, not an upstream error.
  upstream.list = async () => page([]);
  assert.deepEqual(await visible(), []);
  const removed = (await store.readProductData()).courses.filter(course => course.origin === "admin");
  assert.ok(removed.every(course => course.status === "archived"));
  upstream.list = async () => success(rows); // Older Admin ignores snapshot=1.
  assert.deepEqual(await visible(), rows.map(row => row.slug));
  assert.ok(await store.getEnrolledCourse(b.slug, userId));
  upstream.list = async () => success([a, c]);
  assert.deepEqual(await visible(), [a.slug, c.slug]);
  assert.equal(await store.getEnrolledCourse(b.slug, userId), null);
  assert.equal((await store.readProductData()).courses.find(course => course.id === b.slug)?.status, "published");
});

test("one-course reads verify UUIDs independently during interrupted pagination and recovery", async t => {
  const { upstream, userId, visible, detail } = await fixture(t);
  const [a, b, c] = rows;
  let pages = 0;
  const reads: string[] = [];
  upstream.list = async url => {
    pages++;
    return url.searchParams.has("afterId") ? new Response(null, {status:503}) : page([a], [], a.id);
  };
  upstream.detail = async row => {
    reads.push(row.id);
    return row.id === b.id ? new Response(null, {status:403}) : detail(row);
  };
  assert.deepEqual(await visible(), [a.slug]);
  const baseline = await store.readProductData();
  assert.ok(await store.getEnrolledCourse(a.slug, userId));
  assert.equal((await store.readLearnerCourse(b.slug, userId)).status, "unavailable");
  assert.equal((await store.checkEntitlement(userId, c.slug)).allowed, true);
  const observed = await store.readLearnerCourse(c.slug, userId);
  assert.equal(observed.status, "available");
  assert.ok(observed.entitled);
  assert.deepEqual(reads, [a.id, b.id, c.id, c.id]);
  assert.equal(pages, 2);
  assert.deepEqual((await store.readProductData()).courses, baseline.courses);
  process.env.PORTAL_INTEGRATION_TOKEN = "fixture";
  const { GET } = await import("../../app/api/integration/catalogue/route");
  const legacy = await GET(new Request("https://portal.invalid/api/integration/catalogue", { headers: { "x-api-key": "fixture" } }));
  assert.equal(legacy.status, 503);
  upstream.detail = async () => new Response(null,{status:404});
  assert.equal((await store.readLearnerCourse(c.slug, userId)).status, "missing");
  assert.equal((await store.checkEntitlement(userId, c.slug)).allowed, false);
  upstream.list = async () => page([a,b]);
  assert.deepEqual(await visible(), [a.slug,b.slug]);
  assert.equal((await store.readProductData()).courses.find(course=>course.id===c.slug)?.status, "archived");
  upstream.list = async () => page();
  upstream.detail = async row => detail(row);
  assert.deepEqual(await visible(), rows.map(row=>row.slug));
  assert.ok(await store.getEnrolledCourse(c.slug,userId));
});

test("a cold course lookup can use a verified first page, then discover a later ID on retry", async t => {
  const { upstream, userId } = await fixture(t);
  const [a,b,c] = rows;
  await store.editProductData(data => {
    data.courses = data.courses.filter(row => row.origin !== "admin");
    data.entitlements = data.entitlements.filter(grant => grant.userId !== userId);
    delete data.adminCatalogueSnapshot;
  });
  upstream.list = async url => url.searchParams.has("afterId") ? new Response(null, {status:503}) : page([a], [], a.id);
  const cold = await store.readLearnerCourse(a.slug, userId);
  assert.equal(cold.status, "available");
  assert.equal(cold.entitled, false);
  assert.equal((await store.readLearnerCourse(c.slug, userId)).status, "unavailable");
  const revision = (await store.readProductData()).adminCatalogueSnapshot?.revision;
  await store.listPublishedCourses();
  assert.equal((await store.readProductData()).adminCatalogueSnapshot?.revision, revision);
  upstream.list = async url => url.searchParams.has("afterId") ? page([b,c]) : page([a], [], a.id);
  assert.equal((await store.readLearnerCourse(c.slug, userId)).status, "available");
  assert.equal((await store.readLearnerCourse("no-course", userId)).status, "missing");
});

test("legacy rows still require live detail and a cancelled read cannot authorize a late result", async t => {
  const { upstream, userId, visible, detail } = await fixture(t);
  const legacy = { ...rows[0], publishedVersionId: undefined };
  upstream.list = async () => success([legacy]);
  assert.deepEqual(await visible(), [legacy.slug]);
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  upstream.detail = async row => {
    started.resolve();
    await release.promise;
    return detail(row);
  };
  const pending = store.readLearnerCourse(legacy.slug, userId, controller.signal);
  try {
    assert.equal(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), true);
    controller.abort();
  } finally { release.resolve(); }
  assert.equal((await pending).status, "unavailable");
  upstream.detail = async () => success({ ...legacy, sections: [{id: "s", lessons: [{id: "l", title: "Legacy"}]}] });
  assert.equal((await store.readLearnerCourse(legacy.slug, userId)).status, "available");
  assert.equal((await store.checkEntitlement(userId, legacy.slug)).allowed, true);
  upstream.detail = async () => new Response(null, {status:404});
  assert.equal((await store.checkEntitlement(userId, legacy.slug)).allowed, false);
});

test("Study Group creation validates one live course with no duplicate list or detail", async t => {
  const { upstream, userId, detail } = await fixture(t);
  const { studyGroupService } = await import("../../modules/group-study/runtime");
  process.env.STUDY_GROUP_STORE = "file";
  let lists = 0, details = 0;
  upstream.list = async () => { lists++; return new Response(null, { status: 503 }); };
  upstream.detail = async row => { details++; return detail(row); };
  const groups = studyGroupService();
  const created = await groups.createGroup({ actorUserId: userId, title: "Book club", courseId: rows[0].slug });
  assert.equal(created.courseTitle, rows[0].title);
  assert.deepEqual([lists, details], [0, 1]);
  await groups.getGroup({ actorUserId: "visitor", groupId: created.id });
  assert.deepEqual([lists, details], [0, 2]);
  upstream.detail = async () => new Response(null, { status: 404 });
  const missing = await groups.getGroup({ actorUserId: null, groupId: created.id });
  assert.equal(missing.courseAvailable, false);
});

test("Study Group join HTTP distinguishes verification outage, withdrawal, denial and a repeated join", async t => {
  const { upstream, userId, detail } = await fixture(t);
  process.env.STUDY_GROUP_STORE = "file";
  const { studyGroupService } = await import("../../modules/group-study/runtime");
  const { POST } = await import("../../app/api/study-groups/[groupId]/join/route");
  const groups = studyGroupService();
  const courseId = rows[0].slug;
  const { id: groupId } = await groups.createGroup({ actorUserId: userId, title: "Book club", courseId });
  const reader = await verifiedUser(store, "club-reader@example.test");
  const cookie = SESSION_COOKIE + "=" + (await store.createSession(reader.id)).token;
  let lists = 0, details = 0, status = 503;
  upstream.list = async () => { lists++; return new Response(null, { status: 503 }); };
  upstream.detail = async row => { details++; return status === 200 ? detail(row) : new Response(null, { status }); };
  const join = async (expected: number, code: string) => {
    const before = details;
    const request = jsonRequest("POST", "http://localhost/api/study-groups/" + groupId + "/join", {}, { cookie });
    const response = await POST(request, { params: Promise.resolve({ groupId }) });
    const body = await response.json();
    assert.deepEqual([response.status, body.code], [expected, code]);
    assert.deepEqual([lists, details - before], [0, 1]);
    return body.data;
  };
  await join(503, "course_verification_unavailable");
  await assert.rejects(groups.getGroupContent({ actorUserId: reader.id, groupId }), { code: "course_verification_unavailable" });
  await assert.rejects(groups.createGroup({ actorUserId: reader.id, title: "Other club", courseId }), { code: "course_verification_unavailable" });
  status = 404;
  await join(409, "course_unavailable");
  status = 200;
  await join(403, "course_access_required");
  assert.equal((await groups.learnerSchedule(reader.id)).memberships.length, 0);
  await store.editProductData(data => {
    data.entitlements.push({ id: "club-grant", userId: reader.id, courseId, scope: "course", scopeId: courseId,
      state: "active", source: "purchase", validTo: "2099-01-01T00:00:00Z" });
  });
  assert.equal((await join(200, "ok")).memberCount, 2);
  status = 503;
  assert.equal((await join(200, "ok")).memberCount, 2);
  assert.equal((await groups.learnerSchedule(reader.id)).memberships.length, 1);
});

test("Study Group enter and token HTTP retry a verifier outage without weakening Hidden access", async t => {
  const { upstream, userId, detail, visible } = await fixture(t);
  delete process.env.LIVEKIT_PROJECTS_SECRET_ID;
  Object.assign(process.env, {
    STUDY_GROUP_STORE: "file", LIVEKIT_FAKE_GATEWAY: "1",
    LIVEKIT_PROJECTS_JSON: JSON.stringify([{ id: "local-test", state: "active", url: "wss://livekit.example.test", credentialSecretId: "local-test" }]),
    LIVEKIT_LOCAL_CREDENTIALS_JSON: JSON.stringify({ "local-test": { apiKey: "local-fixture", apiSecret: "fake-livekit-key-for-local-test-only" } }),
    STUDY_GROUP_TOKEN_LOG_KEY: Buffer.alloc(32, 9).toString("base64"),
  });
  const { studyGroupService } = await import("../../modules/group-study/runtime");
  const { POST: enter } = await import("../../app/api/study-groups/sessions/[sessionId]/enter/route");
  const { POST: token } = await import("../../app/api/study-groups/sessions/[sessionId]/token/route");
  const groups = studyGroupService();
  const courseId = rows[0].slug;
  const { id: groupId } = await groups.createGroup({ actorUserId: userId, title: "Book club", courseId });
  const { id: sessionId } = await groups.scheduleSession({ actorUserId: userId, groupId, title: "Reading",
    startsAt: new Date(Date.now() + 300_000).toISOString(), durationSeconds: 1800, maxParticipants: 2 });
  const cookie = SESSION_COOKIE + "=" + (await store.createSession(userId)).token;
  const call = async (route: "enter" | "token", recovery = false) => {
    const url = "http://localhost/api/study-groups/sessions/" + sessionId + "/" + route;
    const response = await (route === "enter" ? enter : token)(
      jsonRequest("POST", url, recovery ? { recovery } : {}, { cookie }), { params: Promise.resolve({ sessionId }) });
    const { code, data } = await response.json();
    if (!response.ok) assert.equal(data, null);
    return [response.status, code];
  };
  assert.deepEqual(await call("enter"), [200, "ok"]);
  await groups.startSession({ actorUserId: userId, sessionId, view: "content" });
  const hidden = { ...rows[0], liveStatus: "HIDDEN" };
  upstream.list = async () => page([hidden, ...rows.slice(1)]);
  assert.ok(!(await visible()).includes(courseId));
  let details = 0, lists = 0;
  upstream.list = async () => { lists++; return new Response(null, { status: 503 }); };
  upstream.detail = async () => { details++; return new Response(null, { status: 503 }); };
  const outage = [503, "course_verification_unavailable"];
  assert.deepEqual([await call("enter"), await call("token"), await call("token", true)], [outage, outage, outage]);
  assert.deepEqual([lists, details], [0, 3]);
  upstream.detail = async () => { details++; return detail(hidden); };
  assert.deepEqual(await call("enter"), [200, "ok"]);
  assert.deepEqual(await call("token"), [200, "ok"]);
  assert.deepEqual([lists, details], [0, 5]);
  await store.editProductData(data => {
    const grant = data.entitlements.find(item => item.userId === userId && item.courseId === courseId);
    assert.ok(grant);
    Object.assign(grant, { courseId: "*", scope: "everything", scopeId: "*" });
  });
  // Membership and an all-courses grant do not establish Hidden enrolment.
  for (const route of ["enter", "token"] as const) assert.deepEqual(await call(route), [403, "course_access_required"]);
  assert.deepEqual([lists, details], [0, 5]);
});

test("other course changes leave open writes, bookmarks and previews valid", async t => {
  const { upstream, userId, detail, visible } = await fixture(t);
  const [a, b, c] = rows;
  const progress = (row: typeof a, clientEventId: string) => store.recordStudyEvent({
    userId, courseId: row.slug, lessonId: "lesson", contentId: "point", learningMode: "text",
    event: "text_progress", seconds: 2, clientEventId,
  });
  async function race<T>(row: typeof a, label: string, action: () => Promise<T>) {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    upstream.detail = async candidate => {
      if (candidate.id === row.id) { started.resolve(); await release.promise; }
      return detail(candidate);
    };
    const pending = action();
    try {
      assert.equal(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), true);
      upstream.list = async () => success([a, { ...b, title: label }, c]);
      assert.deepEqual(await visible(), [a.slug, b.slug, c.slug]);
    } finally {
      release.resolve();
      upstream.detail = async candidate => detail(candidate);
    }
    return pending;
  }
  await race(a, "during A write", () => progress(a, "a-write"));
  await race(c, "during C write", () => progress(c, "c-write"));
  assert.ok(await race(a, "during bookmark read", () => store.getLessonBookmarks(userId, a.slug)));
  assert.ok(await race(a, "during preview", () => store.getProductCourse(a.slug, "public-lesson")));
  assert.deepEqual((await store.readProductData()).studyEvents.map(event => event.clientEventId), ["a-write", "c-write"]);
});

test("configuration and deadline failures preserve identity while withholding unverified courses", async t => {
  const { upstream, visible } = await fixture(t);
  const a = { ...rows[0], slug: "epicureanism" };
  upstream.list = async () => success([a, ...rows.slice(1)]);
  assert.ok((await visible()).includes(rows[0].slug));
  delete process.env.ADMIN_PORTAL_API_TOKEN;
  assert.deepEqual(await visible(), []);
  assert.equal(await store.getProductCourse("epicureanism"), null, "the same-slug store course cannot replace a mirror");
  assert.ok((await store.listPublishedCourses()).some(course => course.origin !== "admin" && course.slug !== "epicureanism"));

  process.env.ADMIN_PORTAL_API_TOKEN = "fixture";
  process.env.ADMIN_PORTAL_TIMEOUT_MS = "10";
  upstream.list = async (_url, signal) => new Promise((_, reject) => {
    const keepAlive = setTimeout(() => reject(new Error("expected upstream deadline")), 1000);
    signal!.addEventListener("abort", () => { clearTimeout(keepAlive); reject(signal!.reason); }, { once: true });
  });
  assert.deepEqual(await visible(), []);
  assert.ok((await store.readProductData()).courses.some(course => course.id === rows[0].slug && course.status === "published"));
  upstream.list = async () => new Response(null, { status: 401 });
  assert.deepEqual(await visible(), []);
  resetAdminCatalogueForTests();
  upstream.list = async () => success([a, ...rows.slice(1)]);
  assert.deepEqual(await visible(), rows.map(row => row.slug));
});

test("integration catalogue verifies cold and republished syllabuses and distinguishes partial and empty", async t => {
  const { upstream, detail } = await fixture(t);
  const [a, b, c] = rows;
  process.env.PORTAL_INTEGRATION_TOKEN = "fixture";
  const { GET } = await import("../../app/api/integration/catalogue/route");
  const request = (snapshot = false) => GET(new Request("https://portal.invalid/api/integration/catalogue" + (snapshot ? "?snapshot=1" : ""), {
    headers: { "x-api-key": "fixture" },
  }));
  const admin = (result: { courses: Array<{ externalId: string; lessons: unknown[] }> }) =>
    result.courses.filter(course => rows.some(row => row.slug === course.externalId));
  assert.equal((await GET(new Request("https://portal.invalid/api/integration/catalogue"))).status, 401);
  assert.equal((await request()).status, 503, "the legacy upstream array cannot prove an exhaustive integration catalogue");
  upstream.list = async () => page();
  const cold = await request();
  assert.equal(cold.status, 200);
  assert.deepEqual(admin(await cold.json()).map(course => course.lessons.length), [1, 1, 1]);

  const next = { ...a, publishedVersionId: "v2-a" };
  const empty = { ...c, publishedVersionId: "v2-c", lessonCount: 0 };
  upstream.list = async () => page([next, b, empty]);
  upstream.detail = async row => row.id === a.id ? new Response(null, { status: 503 })
    : row.id === c.id ? success({ ...empty, sections: [] }) : detail(row);
  assert.equal((await request()).status, 503);
  const snapshot = await request(true);
  assert.equal(snapshot.status, 200);
  const payload = await snapshot.json();
  assert.equal(payload.completeness, "partial");
  assert.deepEqual(payload.unavailableIds, [a.slug]);
  assert.deepEqual(admin(payload).map(course => [course.externalId, course.lessons.length]), [[b.slug, 1], [c.slug, 0]]);

  upstream.detail = async row => row.id === a.id ? detail(next) : row.id === c.id ? success({ ...empty, sections: [] }) : detail(row);
  const recovered = await request();
  assert.equal(recovered.status, 200);
  assert.deepEqual(admin(await recovered.json()).map(course => course.lessons.length), [1, 1, 0]);
  upstream.list = async () => page([next, empty], [b.id]);
  assert.equal((await request()).status, 503);
  process.env.PORTAL_COURSE_SOURCE = "store";
  const local = await request();
  assert.equal(local.status, 200);
  assert.deepEqual(admin(await local.json()), []);
});

test("an unavailable mirror retains its shared alias until confirmed withdrawal", async t => {
  const { upstream, detail, visible } = await fixture(t);
  const a = { ...rows[0], slug: "shared-projection" };
  const b = { ...rows[1], slug: a.slug };
  upstream.list = async () => page([a, b, rows[2]]);
  upstream.detail = async row => detail(row.id === a.id ? a : row.id === b.id ? b : row);
  await visible();
  assert.equal(await store.getProductCourse(a.slug), null);
  upstream.list = async () => page([a, rows[2]], [b.id]);
  assert.ok(await store.getProductCourse(rows[0].slug), "the healthy canonical link remains available");
  assert.equal(await store.getProductCourse(a.slug), null);
  upstream.list = async () => page([a, rows[2]]);
  assert.equal((await store.getProductCourse(a.slug))?.adminCourseId, a.id);
});

test("a summary with one lesson never caches an empty course detail", async t => {
  const { upstream, userId, detail } = await fixture(t);
  const next = { ...rows[0], publishedVersionId: "v2-a" };
  upstream.list = async () => page([next, ...rows.slice(1)]);
  upstream.detail = async row => row.id === next.id ? success({ ...next, sections: [] }) : detail(row);
  assert.equal(await store.getEnrolledCourse(next.slug, userId), null);
  const mirror = () => store.readProductData().then(data => data.courses.find(course => course.id === next.slug));
  assert.equal((await mirror())?.adminDetailSyncedAt, undefined);
  assert.deepEqual((await mirror())?.sections, []);

  // A previously persisted incomplete detail may carry a recent timestamp.
  await store.editProductData(data => {
    data.courses.find(course => course.id === next.slug)!.adminDetailSyncedAt = new Date().toISOString();
  });
  upstream.detail = async row => row.id === next.id ? detail(next) : detail(row);
  assert.equal((await store.getEnrolledCourse(next.slug, userId))?.sections[0].lessons.length, 1);
});

test("integration excludes duplicate external IDs without removing unrelated courses from a snapshot", async t => {
  const { upstream, detail } = await fixture(t);
  const [a, b, c] = rows;
  const collision = { ...b, slug: a.slug };
  upstream.list = async () => page([a, collision, c]);
  const reads: string[] = [];
  upstream.detail = async row => { reads.push(row.id); return detail(row); };
  process.env.PORTAL_INTEGRATION_TOKEN = "fixture";
  const { GET } = await import("../../app/api/integration/catalogue/route");
  const request = (snapshot: string) => GET(new Request("https://portal.invalid/api/integration/catalogue" + snapshot, {
    headers: { "x-api-key": "fixture" },
  }));
  assert.equal((await request("")).status, 503);
  const snapshot = await request("?snapshot=1");
  assert.equal(snapshot.status, 200);
  const payload = await snapshot.json();
  assert.equal(payload.completeness, "partial");
  assert.deepEqual(payload.unavailableIds, [a.slug]);
  assert.ok(payload.courses.some((row: { externalId: string }) => row.externalId === c.slug));
  assert.ok(!payload.courses.some((row: { externalId: string }) => row.externalId === a.slug));
  assert.deepEqual(reads, [c.id]);
});
