import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isolate } from "../io/harness";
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

  // A failed required page does not verify even an earlier healthy page.
  upstream.list = async url => url.searchParams.has("afterId") ? new Response(null, { status: 503 }) : page([a], [], a.id);
  assert.deepEqual(await visible(), []);
  assert.equal(await store.getProductCourse(a.slug), null);
  assert.equal((await store.checkEntitlement(userId, a.slug)).allowed, false);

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
