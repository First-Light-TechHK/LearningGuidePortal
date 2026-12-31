import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { isolate, setCookie, SESSION_COOKIE } from "../io/harness";
import { createRequire } from "node:module";
import React from "react";
import type { CoursewareReference } from "../../contracts/courseware";
import { coursewareAccess, coursewareAvailability, coursewareFrameUrl, loadCoursewareFile, publishedCourseware } from "../../services/courseware";
import { verifiedUser } from "./helpers/my-learning";
import * as store from "../../services/productStore";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { courseNoticeTarget, refreshCourseIfStale, resetAdminCourseMirrorForTests, syncCatalogueIfStale } from "../../services/adminCourseMirror";
import { checkEntitlement, editProductData, getCoursePage, getProductCourse, listPublishedCourses, readProductData } from "../../services/productStore";
import { GET } from "../../app/api/portal/courses/route";
import { toProductCourseSummary } from "../../lib/adminCourseAdapter";

const row = { id: "admin-424", slug: "course-424", title: "Withdrawn course", category: "Science" };
const success = (data: unknown) => Response.json({
  success: true,
  data: Array.isArray(data) ? { courses: data, completeness: "complete", unavailableIds: [], nextAfterId: null } : data,
});
const visible = async () => (await listPublishedCourses()).some(course => course.adminCourseId === row.id);
async function fixture(t: TestContext) {
  const { restore } = await isolate("lg-withdrawal-");
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  });
  Object.assign(process.env, {
    PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://projection.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "3600",
  });
  const upstream = {
    list: async (_init?: RequestInit) => success([row]),
    detail: async () => success({ ...row, sections: [] }),
  };
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "projection.invalid");
    return url.pathname.endsWith("/courses") ? upstream.list(init) : upstream.detail();
  };
  assert.equal(await visible(), true);
  return upstream;
}

test("a new catalogue request sees withdrawal inside the detail TTL, including active grants", async t => {
  const upstream = await fixture(t);
  await editProductData(data => {
    data.entitlements.push({ id: "grant", userId: "reader", courseId: row.slug, state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: row.slug });
  });
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, true);
  upstream.list = async () => success([]);
  const response = await GET();
  assert.equal((await response.json()).courses.some((item: { id: string }) => item.id === row.slug), false);
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, false);
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
  upstream.list = async () => success([row]);
  assert.equal(await visible(), true);
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, true);
});

test("direct course reads verify visibility even when the detail is cached", async t => {
  const upstream = await fixture(t);
  assert.equal((await getProductCourse(row.slug))?.id, row.slug);
  upstream.list = async () => success([]);
  assert.equal(await getProductCourse(row.slug), null);
});

test("a mismatched detail cannot replace the catalogue identity or grant access across categories", async t => {
  const upstream = await fixture(t);
  const summary = { ...row, category: "Unmapped category", coverUrl: null };
  upstream.list = async () => success([summary]);
  assert.equal(await visible(), true);
  const revision = (await readProductData()).adminCatalogueSnapshot?.revision;
  await editProductData(data => {
    data.entitlements.push({ id: "category-grant", userId: "reader", courseId: "*", state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "category", scopeId: "European Humanities" });
  });
  const sections = [{ id: "all", title: "Syllabus", lessons: [] }];
  upstream.detail = async () => success({ ...summary, category: "European Humanities", coverUrl: "/unexpected-cover", sections });

  const verifiedDetail = await refreshCourseIfStale(row.slug);
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, false, "the detail cannot turn a display fallback into a grant");
  assert.equal(verifiedDetail, false);
  assert.equal((await readProductData()).adminCatalogueSnapshot?.revision, revision);
  const course = (await readProductData()).courses.find(item => item.adminCourseId === row.id);
  assert.deepEqual(course && [course.id, course.slug, course.category, course.categoryUnmapped, course.cover, course.sections],
    [row.slug, row.slug, "European Humanities", true, null, []]);

  upstream.detail = async () => success({ ...summary, slug: "different-alias", sections });
  assert.equal(await refreshCourseIfStale(row.slug), false);
  upstream.detail = async () => success({ ...summary, title: "Details title", coverUrl: "/unexpected-cover", sections });
  assert.equal(await refreshCourseIfStale(row.slug), true);
  const updated = await getProductCourse(row.slug);
  assert.deepEqual(updated && [updated.title, updated.cover, updated.sections.map(section => section.title)],
    [summary.title, null, ["Syllabus"]]);
});

test("an older list response cannot resurrect a withdrawal or undo a relaunch", async t => {
  const upstream = await fixture(t);
  process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "0";
  for (const live of [false, true]) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    upstream.list = async () => {
      started.resolve();
      await release.promise;
      return success(live ? [] : [row]);
    };
    const oldRead = visible();
    await started.promise;
    upstream.list = async () => success(live ? [row] : []);
    const newer = visible();
    try {
      assert.equal(await Promise.race([newer, new Promise(resolve => {
        const timer = setTimeout(() => resolve("stale read blocked fresh request"), 2000);
        timer.unref();
      })]), live);
    } finally {
      release.resolve();
      await Promise.all([oldRead, newer]);
    }
    assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, live ? "published" : "archived");
  }
});

test("timeouts, duplicate rows and incomplete pagination keep the last good mirror", async t => {
  const upstream = await fixture(t);
  process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "0";
  upstream.list = async () => { throw new Error("network"); };
  assert.equal(await visible(), false);
  upstream.list = async () => success([{ id: "other" }, { id: "other" }]);
  assert.equal(await visible(), false);
  let pages = 0;
  upstream.list = async () => ++pages === 1
    ? Response.json({ success: true, data: Array.from({ length: 200 }, (_, i) => ({ id: "other-" + i })) })
    : new Response("", { status: 503 });
  assert.equal(await visible(), false);
  assert.equal(pages, 2);
  assert.equal((await readProductData()).courses.some(c => c.adminCourseId?.startsWith("other-")), false);
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "published");
});

test("explicitly absent covers do not produce guaranteed 404s, legacy projections still use the proxy", () => {
  assert.equal(toProductCourseSummary({ ...row, coverUrl: null }, "now").cover, null);
  assert.equal(toProductCourseSummary(row, "now").cover, "/api/admin-course-media/admin-424/cover");
});


test("concurrent page and detail readers validate one projection and skip unchanged writes", async t => {
  const upstream = await fixture(t);
  let requests = 0;
  upstream.list = async () => { requests++; return success([row]); };
  const revision = (await readProductData()).adminCatalogueSnapshot?.revision;
  await Promise.all([getCoursePage(row.slug), getProductCourse(row.slug)]);
  assert.equal(requests, 1);
  assert.equal((await readProductData()).adminCatalogueSnapshot?.revision, revision);
  await visible();
  assert.equal(requests, 2, "an independent request checks visibility again");
});

test("a stalled list leaves room for a fresh batch across a forced scan", async t => {
  const upstream = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();
  upstream.list = async () => { started.resolve(); return stalled.promise; };
  const old = syncCatalogueIfStale();
  await started.promise;
  try {
    let requests = 0;
    upstream.list = async () => { requests++; return success([row]); };
    const waiting = syncCatalogueIfStale();
    // A forced scan runs independently while the old upstream and the
    // simulated coalescing clock are both stopped.
    assert.equal(await syncCatalogueIfStale(true), true);
    upstream.list = async () => { requests++; return success([]); };
    const joined = syncCatalogueIfStale();
    t.mock.timers.tick(5);
    assert.deepEqual(await Promise.all([waiting, joined]), [true, true]);
    assert.equal(requests, 2, "one forced scan and one fresh scan for both readers");
    assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
  } finally {
    stalled.resolve(success([row]));
    await old;
  }
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
});

test("a failed list releases the next readers without advancing the clock or reusing the failure", async t => {
  const upstream = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers<void>();
  const failed = Promise.withResolvers<Response>();
  upstream.list = async () => { started.resolve(); return failed.promise; };
  const old = syncCatalogueIfStale();
  await started.promise;
  let requests = 0;
  upstream.list = async () => { requests++; return success([]); };
  const readers = [syncCatalogueIfStale(), syncCatalogueIfStale()];
  failed.resolve(new Response(null, { status: 503 }));
  assert.equal(await old, false);
  assert.deepEqual(await Promise.all(readers), [true, true]);
  assert.equal(requests, 1);
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
  upstream.list = async () => success([row]);
  assert.equal(await visible(), true, "a solitary reader neither waits nor reuses a completed batch");
});

test("an independent entitlement lookup needs live detail even during catalogue failure", async t => {
  const upstream = await fixture(t);
  await editProductData(data => {
    data.entitlements.push({ id: "grant", userId: "reader", courseId: row.slug, state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: row.slug });
  });
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, true);
  upstream.list = async () => new Response("", { status: 503 });
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, true, "the UUID detail is independently verifiable");
  upstream.detail = async () => new Response("", { status: 503 });
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, false);
  assert.equal(await visible(), false, "an outage cannot verify the last known catalogue");
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "published");
  assert.equal((await getCoursePage(row.slug, "reader")).pageState, "failed");
  assert.equal(await courseNoticeTarget(row.id), null);
  upstream.list = async () => success([]);
  assert.equal(await visible(), false);
  upstream.detail = async () => success({ ...row, sections: [] });
  assert.equal((await checkEntitlement("reader", row.slug)).allowed, false);
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
});
test("an unchanged upstream response rechecks the shared revision before declaring it fresh", async t => {
  const upstream = await fixture(t);
  upstream.list = async () => success([]);
  assert.equal(await visible(), false);
  let requests = 0;
  upstream.list = async () => {
    if (++requests === 1) {
      // A different worker commits a stale relaunch while this list is being read.
      await editProductData(data => {
        data.adminCatalogueSnapshot = { revision: "other-worker", digest: "other" };
        data.courses.find(course => course.adminCourseId === row.id)!.status = "published";
      });
    }
    return success([]);
  };
  assert.equal(await visible(), false);
  assert.equal(requests, 2);
});

test("group discovery and memberships use one current catalogue per list, with no per-course details", async t => {
  const upstream = await fixture(t);
  const { createStudyGroupRepository } = await import("../../modules/group-study/repository");
  const { studyGroupService } = await import("../../modules/group-study/runtime");
  const { systemRoot } = await import("../../services/fileStore");
  const repo = createStudyGroupRepository(systemRoot() + "/learning_guide/study-group");
  process.env.STUDY_GROUP_STORE = "file";
  const now = "2026-12-08T00:00:00.000Z";
  const other = { ...row, id: "admin-other", slug: "course-other" };
  const rows = [row, other];
  await repo.update(data => {
    for (const course of rows) {
      data.groups.push({ id: course.id, title: "Group", courseId: course.slug, about: "", hostUserId: "host",
        status: "active", createdAt: now, updatedAt: now });
      data.memberships.push({ id: "membership-" + course.id, groupId: course.id, userId: "host", role: "host", joinedAt: now, leftAt: null });
    }
  });
  let lists = 0, details = 0;
  upstream.list = async () => { lists++; return success(rows); };
  upstream.detail = async () => { details++; return success(row); };
  const groups = studyGroupService();
  assert.equal((await groups.listDiscover({ actorUserId: null })).length, 2);
  assert.deepEqual([lists, details], [1, 0]);
  rows.pop();
  const mine = await groups.listMine("host");
  assert.deepEqual(mine.filter(group => group.courseAvailable).map(group => group.courseId), [row.slug]);
  assert.deepEqual([lists, details], [2, 0]);
  upstream.list = async () => new Response("", { status: 503 });
  assert.equal((await groups.listDiscover({ actorUserId: null })).length, 0);
});

test("an old media URL cannot bypass withdrawal, and a range never requests a full catalogue", async t => {
  const upstream = await fixture(t);
  const store = await import("../../services/productStore");
  const { verifiedUser } = await import("./helpers/my-learning");
  const { signCourseMediaUrl } = await import("../../services/persistence/s3");
  const { proxyAdminCourseMedia, AdminMediaError } = await import("../../services/adminCourseMedia");
  const reader = await verifiedUser(store, "viewer424@example.test");
  const published = { ...row, publishedVersionId: "v1" };
  upstream.list = async () => success([published]);
  upstream.detail = async () => success({ ...published, sections: [{ id: "s", lessons: [{
    id: "private", title: "Private", isPublic: false, contents: [{ id: "c", type: "video", url: "/api/portal/v1/media/admin-424/assets/clip" }],
  }] }] });
  await getProductCourse(row.slug);
  await editProductData(data => {
    data.entitlements.push({ id: "grant", userId: reader.id, courseId: row.slug, state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: row.slug });
  });
  const url = "/api/admin-course-media/admin-424/assets/clip";
  assert.equal(await signCourseMediaUrl(url), url, "the proxy URL must never become a direct object link");
  const request = new Request("https://portal.invalid" + url, { headers: { range: "bytes=0-0" } });
  const previous = globalThis.fetch;
  const paths: string[] = [];
  let live = true;
  globalThis.fetch = async input => {
    paths.push(new URL(String(input)).pathname);
    return live ? new Response(new Uint8Array([1]), { status: 206, headers: { "X-LG-Published-Version": "v1" } }) : new Response(null, { status: 404 });
  };
  const read = () => proxyAdminCourseMedia(request, reader, "asset", row.id, "clip");
  const denied = (error: unknown) => error instanceof AdminMediaError && error.status === 404;
  assert.equal((await read()).status, 206);
  live = false;
  await assert.rejects(read(), denied);
  assert.deepEqual(paths, Array(2).fill("/api/portal/v1/media/admin-424/assets/clip"));
  globalThis.fetch = previous;
  upstream.list = async () => success([]);
  assert.equal(await visible(), false);
  await assert.rejects(read(), denied);
});

test("an unknown Admin category cannot confer access through the display fallback", async t => {
  const upstream = await fixture(t);
  await editProductData(data => {
    data.entitlements.push({ id: "category-grant", userId: "reader", courseId: "*", state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "category", scopeId: "European Humanities" });
  });
  for (const [category, allowed] of [["European Humanities", true], ["Unmapped code", false], ["Science", false], ["European Humanities", true]] as const) {
    upstream.list = async () => success([{ ...row, category }]);
    upstream.detail = async () => success({ ...row, category, sections: [] });
    await visible();
    assert.equal((await checkEntitlement("reader", row.slug)).allowed, allowed, category);
  }
});

function previewProps(result: { props: { children?: unknown } }) {
  const children = ([result.props.children].flat(3).filter(Boolean)) as { props?: Record<string, unknown> & { lesson?: unknown } }[];
  const preview = children.find(child => child?.props?.lesson);
  assert.ok(preview?.props, "expected the page to render PreviewLessonView with lesson props");
  return preview.props;
}

async function previewReader(t: TestContext) {
  const upstream = await fixture(t);
  const user = await verifiedUser(store, "preview-reader@example.test");
  setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
  delete process.env.KS_TUTOR_BASE_URL;
  // Use the real page, session, projection client, store and preview policy.
  // Only the stylesheet loader and JSX runtime normally provided by Next need shims.
  const load = createRequire(import.meta.url);
  const css = load.extensions[".css"];
  const react = (globalThis as typeof globalThis & { React?: typeof React }).React;
  Object.assign(globalThis, { React });
  load.extensions[".css"] = mod => { mod.exports = {}; };
  t.after(() => {
    if (css) load.extensions[".css"] = css;
    else delete load.extensions[".css"];
    Object.assign(globalThis, { React: react });
  });
  const { default: page } = load("../../app/[locale]/portal/courses/[slug]/public-lesson/page.tsx") as typeof import("../../app/[locale]/portal/courses/[slug]/public-lesson/page");
  const open = () => page({ params: Promise.resolve({ locale: "en-GB", slug: row.slug }), searchParams: Promise.resolve({ lessonId: "lesson", viewMode: "text" }) });
  const detail = {
    ...row, trial: { enabled: true, lessonIds: ["lesson"] },
    sections: [{ id: "all", title: "All", lessons: [{
      id: "lesson", title: "Preview", isPublic: true, durationSeconds: 120,
      contents: ["READABLE", "PRIVATE"].map((id, index) => ({ id: "point-" + index, type: "text", mode: "lecture", html: "<p>" + id + "</p>", nodes: [] })),
    }] }],
  };
  upstream.detail = async () => success(detail);
  await getProductCourse(row.slug);
  const first = JSON.stringify(previewProps(await open()).lesson);
  assert.match(first, /READABLE/);
  assert.doesNotMatch(first, /PRIVATE/);
  return { upstream, open, detail, user };
}

const notFound = (error: unknown) => /NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/.test(String((error as { digest?: string }).digest));

test("a cached public text URL stops serving HTML when trial is revoked or its lesson is deselected", async t => {
  const { upstream, open, detail } = await previewReader(t);
  for (const trial of [{ enabled: false, lessonIds: ["lesson"] }, { enabled: true, lessonIds: [] }]) {
    upstream.detail = async () => success({ ...detail, trial });
    await assert.rejects(open(), notFound);
  }
  upstream.detail = async () => success(detail);
  assert.match(JSON.stringify(previewProps(await open()).lesson), /READABLE/);
});

test("failed or mismatched live detail never authorizes cached text, while the catalogue survives", async t => {
  const { upstream, open, detail } = await previewReader(t);
  for (const response of [() => new Response("", { status: 503 }), () => success({ ...detail, id: "other" }),
    () => success({ ...detail, slug: "other" })]) {
    upstream.detail = async () => response();
    const failed = await open();
    assert.equal(failed.props.error?.status, 503);
    assert.doesNotMatch(JSON.stringify(failed.props), /READABLE|PRIVATE/);
  }
  upstream.detail = async () => success({ ...detail, category: "Society" });
  await assert.rejects(open(), notFound);
  upstream.detail = async () => success(detail);
  upstream.list = async () => new Response("", { status: 503 });
  const independent = previewProps(await open());
  assert.equal(independent.entitled, false);
  assert.match(JSON.stringify(independent.lesson), /READABLE/);
  assert.doesNotMatch(JSON.stringify(independent.lesson), /PRIVATE/);
  assert.equal(await visible(), false);
  assert.equal((await readProductData()).courses.find(course => course.adminCourseId === row.id)?.status, "published");
});

test("an earlier in-flight detail cannot authorize a new preview or survive a catalogue revision", async t => {
  const { upstream, open, detail } = await previewReader(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  upstream.detail = async () => {
    started.resolve();
    await release.promise;
    return success(detail);
  };
  const delayed = open();
  const waiting = await Promise.race([started.promise.then(() => true), delayed.then(() => false)]);
  assert.equal(waiting, true, "the cached preview must make a new detail request");
  const pending = assert.rejects(delayed, notFound);
  try {
    upstream.detail = async () => success({ ...detail, trial: { enabled: false, lessonIds: [] } });
    await Promise.race([assert.rejects(open(), notFound), new Promise((_, reject) => {
      setTimeout(() => reject(new Error("preview joined an older in-flight read")), 3000).unref();
    })]);
    upstream.list = async () => success([]);
    assert.equal(await visible(), false);
  } finally {
    release.resolve();
    await pending;
  }
});

test("public text is rendered from current detail without changing the ordinary cache or hiding entitled content", async t => {
  const { upstream, open, detail, user } = await previewReader(t);
  const updated = structuredClone(detail);
  updated.sections[0].lessons[0].contents[0].html = "<p>REPLACEMENT</p>";
  upstream.detail = async () => success(updated);
  const preview = JSON.stringify(previewProps(await open()).lesson);
  assert.match(preview, /REPLACEMENT/);
  assert.doesNotMatch(preview, /READABLE|PRIVATE/);
  assert.match(JSON.stringify((await getProductCourse(row.slug))?.sections), /READABLE/);
  await editProductData(data => {
    data.entitlements.push({ id: "paid", userId: user.id, courseId: row.slug, state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "course", scopeId: row.slug });
  });
  let details = 0;
  upstream.detail = async () => ++details === 1 ? success(updated) : new Response(null, { status: 503 });
  const paid = previewProps(await open());
  assert.equal(details, 1, "a successful publication check supplies both the lesson and the learner's rights");
  assert.equal(paid.entitled, true);
  assert.match(JSON.stringify(paid.lesson), /PRIVATE/);
});

test("BUG-0422: an online course without its own price follows the current category for old and new subscribers", async t => {
  const upstream = await fixture(t);
  const grant = async (userId: string, scopeId: string) => editProductData(data => {
    data.entitlements.push({ id: "category-" + userId, userId, courseId: "*", state: "active",
      source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: "category", scopeId });
  });
  const access = async (user: string) => (await checkEntitlement(user, row.slug)).allowed;
  upstream.list = async () => success([]);
  upstream.detail = async () => new Response(null, { status: 404 });
  await grant("existing", "Science");
  await grant("other", "Chinese Humanities");
  assert.equal(await access("existing"), false);
  upstream.list = async () => success([row]);
  upstream.detail = async () => success({ ...row, sections: [] });
  assert.equal(await visible(), true);
  assert.equal((await readProductData()).plans.some(plan => plan.courseId === row.slug), false);
  assert.equal(await access("existing"), true);
  assert.equal(await access("other"), false);
  assert.equal(await access("visitor"), false);
  await grant("new", "Science");
  assert.equal(await access("new"), true);

  upstream.list = async () => success([{ ...row, category: "Chinese Humanities" }]);
  await visible();
  assert.equal(await access("existing"), false, "a stale detail cannot overrule a newer category restriction");
  assert.equal(await access("other"), false, "a mismatched detail cannot confer the new category either");
  upstream.detail = async () => success({ ...row, category: "Chinese Humanities", sections: [] });
  assert.equal(await access("existing"), false);
  assert.equal(await access("new"), false);
  assert.equal(await access("other"), true);
  upstream.list = async () => success([]);
  await visible();
  assert.equal(await access("other"), false);
  upstream.list = async () => success([row]);
  upstream.detail = async () => success({ ...row, sections: [] });
  await visible();
  assert.equal(await access("existing"), true);
  assert.equal(await access("new"), true);
  assert.equal(await access("other"), false);
});

test("Hidden preserves enrolled learners but excludes catalogue visitors and scope-only learners", async t => {
  const upstream = await fixture(t);
  await editProductData(data => {
    for (const [userId, scope, scopeId] of [
      ["specific", "course", row.slug],
      ["started", "category", "Science"],
      ["scope-only", "category", "Science"],
      ["preview-only", "category", "Science"],
    ] as const) {
      data.entitlements.push({ id: "grant-" + userId, userId, courseId: scope === "course" ? row.slug : "*", state: "active",
        source: "purchase", validTo: "2099-01-01T00:00:00Z", scope, scopeId });
    }
    for (const [userId, accessContext] of [["started", "entitled"], ["preview-only", "preview"]] as const) {
      data.studyRecords.push({
        id: "study-" + userId, userId, courseId: row.slug, accessContext, currentLessonId: "lesson",
        startedAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", totalSeconds: 12, progress: 1, completedAt: null
      });
    }
  });
  const hidden = { ...row, liveStatus: "HIDDEN" };
  upstream.list = async () => success([hidden]);
  upstream.detail = async () => success({ ...hidden, sections: [] });
  assert.equal(await visible(), false);
  assert.equal(await getProductCourse(row.slug), null);
  assert.equal((await checkEntitlement("specific", row.slug)).allowed, true);
  assert.equal((await checkEntitlement("started", row.slug)).allowed, true);
  assert.equal((await checkEntitlement("scope-only", row.slug)).allowed, false);
  assert.equal((await checkEntitlement("preview-only", row.slug)).allowed, false);
  upstream.list = async () => success([]);
  assert.equal(await visible(), false);
  assert.equal((await checkEntitlement("started", row.slug)).allowed, false);
  assert.equal((await readProductData()).studyRecords.find(record => record.userId === "started")?.totalSeconds, 12);
  upstream.list = async () => success([row]);
  assert.equal((await listPublishedCourses()).filter(course => course.id === row.slug).length, 1);
});


test("hidden courseware binds the service audience to the actual course and rechecks grants for signed files", async t => {
  const upstream = await fixture(t);
  const hidden = { ...row, liveStatus: "HIDDEN", publishedVersionId: "edition" };
  upstream.list = async () => success([hidden]);
  upstream.detail = async () => success({ ...hidden, sections: [{ id: "all", title: "Syllabus", lessons: [{
    id: "lesson", title: "Lesson", contents: [{ id: "clip", type: "video", title: "Clip", url: "/api/portal/v1/media/admin-424/assets/clip" }]
  }] }] });
  await editProductData(data => {
    for (const userId of ["direct", "scope"]) {
      const direct = userId === "direct";
      data.entitlements.push({ id: "grant-" + userId, userId, courseId: direct ? row.slug : "*", state: "active",
        source: "purchase", validTo: "2099-01-01T00:00:00Z", scope: direct ? "course" : "category", scopeId: direct ? row.slug : "Science" });
    }
  });
  assert.equal(await visible(), false);
  assert.equal((await coursewareAccess("scope", row.slug, "lesson")).status, 403);
  const access = await coursewareAccess("direct", row.slug, "lesson");
  assert.equal(access.status, 200);
  if (access.status !== 200) throw new Error("Expected course access");
  const { course } = access;
  const catalogue = globalThis.fetch;
  process.env.TUTOR_FEEDBACK_BACKOFFICE_URL = "https://courseware.invalid";
  process.env.KS_TUTOR_API_KEY = "fixture";
  const projections: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "courseware.invalid") return catalogue(input, init);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("X-API-Key"), "fixture");
    assert.equal(headers.get("X-Enrolled-Course-Id"), row.id);
    projections.push(url.pathname);
    return Response.json({ data: [] });
  };
  const ref = { id: "ref", releaseId: "edition", manifest: { entry: "index.html" } } as CoursewareReference;
  await publishedCourseware(course.slug, "lesson", undefined, course);
  assert.equal((await coursewareAvailability(course.slug, "lesson", ref, undefined, course)).status, 200);
  const token = coursewareFrameUrl("direct", course.id, "lesson", ref)!.split("/")[4];
  assert.equal((await loadCoursewareFile(token, "index.html"))?.status, 200);
  const root = "/api/portal/v1/courseware/" + row.slug + "/lesson";
  assert.deepEqual(projections, [root, root + "/edition/ref/availability", root + "/edition/ref/files/index.html"]);
  await editProductData(data => {
    data.entitlements = data.entitlements.filter(item => item.id !== "grant-direct");
  });
  assert.equal(await loadCoursewareFile(token, "index.html"), null);
  assert.equal(projections.length, 3);
});

test("a course relaunched with the same published version keeps cached syllabus for existing learner progress", async t => {
  const upstream = await fixture(t);
  const online = { ...row, publishedVersionId: "published-1" };
  const sections = [{ id: "all", title: "Syllabus", lessons: [{
    id: "lesson-1", title: "Original lesson", contents: [
      { id: "clip-1", type: "video", title: "Original point", url: "/api/portal/v1/media/admin-424/assets/clip" }
    ]
  }] }];
  upstream.list = async () => success([online]);
  upstream.detail = async () => success({ ...online, sections });
  assert.equal((await getProductCourse(row.slug))?.sections[0].lessons[0].id, "lesson-1");

  upstream.list = async () => success([]);
  assert.equal(await visible(), false);
  assert.equal(await getProductCourse(row.slug), null);

  upstream.list = async () => success([online]);
  assert.equal((await listPublishedCourses()).filter(course => course.id === row.slug).length, 1);
  const restored = (await readProductData()).courses.find(course => course.id === row.slug);
  assert.equal(restored?.sections[0].lessons[0].contents?.[0].id, "clip-1");

  upstream.list = async () => success([{ ...online, publishedVersionId: "published-2" }]);
  assert.equal(await visible(), true);
  assert.deepEqual((await readProductData()).courses.find(course => course.id === row.slug)?.sections, []);
});

const strongTag = '"lg-catalogue-v1-aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa"';
const conditional = (init?: RequestInit) => new Headers(init?.headers).get("If-None-Match");
function tagged(data: unknown, value = strongTag) {
  const response = success(data);
  response.headers.set("ETag", value);
  return response;
}
const unchanged = (value = strongTag) => new Response(null, { status: 304, headers: { ETag: value } });

test("conditional catalogue checks contact Admin every time and immediately archive a withdrawal", async t => {
  const upstream = await fixture(t);
  const calls: (string | null)[] = [];
  upstream.list = async init => {
    calls.push(conditional(init));
    if (calls.length === 4) return success([]);
    return conditional(init) ? unchanged() : tagged([row]);
  };
  assert.equal(await visible(), true);
  assert.equal(await visible(), true);
  assert.equal(await syncCatalogueIfStale(true), true);
  assert.equal(await visible(), false);
  assert.deepEqual(calls, [null, strongTag, null, strongTag]);
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
});

test("conditional catalogue checks never authorize on an unsolicited, mismatched or failed response", async t => {
  const upstream = await fixture(t);
  upstream.list = async () => unchanged();
  assert.equal(await syncCatalogueIfStale(), false);
  upstream.list = async () => tagged([row]);
  assert.equal(await visible(), true);
  for (const reply of [unchanged('"other"'), new Response(null, { status: 304 }), new Response(null, { status: 503 })]) {
    upstream.list = async () => reply;
    assert.equal(await syncCatalogueIfStale(), false);
  }
  let sent: string | null = "unexpected";
  process.env.ADMIN_PORTAL_API_TOKEN = "other-fixture";
  upstream.list = async init => { sent = conditional(init); return success([]); };
  assert.equal(await visible(), false);
  assert.equal(sent, null);
});

test("conditional catalogue checks refetch after a concurrent mirror change during 304", async t => {
  const upstream = await fixture(t);
  upstream.list = async () => tagged([row]);
  assert.equal(await visible(), true);
  const calls: (string | null)[] = [];
  upstream.list = async init => {
    calls.push(conditional(init));
    if (calls.length > 1) return success([]);
    await editProductData(data => {
      data.adminCatalogueSnapshot = { ...data.adminCatalogueSnapshot!, revision: "other-writer" };
    });
    return unchanged();
  };
  assert.equal(await syncCatalogueIfStale(), true);
  assert.deepEqual(calls, [strongTag, null]);
  assert.equal((await readProductData()).courses.find(c => c.adminCourseId === row.id)?.status, "archived");
});

test("conditional catalogue checks ignore partial pages, cursors, legacy and generic tags", async t => {
  const upstream = await fixture(t);
  const calls: (string | null)[] = [];
  const pages = [
    tagged({ courses: [row], completeness: "partial", unavailableIds: ["missing"], nextAfterId: null }),
    tagged({ courses: [row], completeness: "complete", unavailableIds: [], nextAfterId: row.id }),
    tagged([]),
    tagged([row], "W/" + strongTag),
    tagged([row], '"unrelated"'),
    Response.json({ success: true, data: [row] }, { headers: { ETag: strongTag } }),
    success([]),
  ];
  upstream.list = async init => { calls.push(conditional(init)); return pages.shift()!; };
  for (let n = 0; n < 6; n++) assert.equal(await syncCatalogueIfStale(), true);
  assert.deepEqual(calls, Array(7).fill(null));
});
