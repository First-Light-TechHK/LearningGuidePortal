import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isolate } from "../io/harness";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests } from "../../services/adminCourseMirror";
import { localizedCourseCopy } from "../../lib/courseTitles";

const ADMIN_ID = "4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b2";
const SUMMARY = { id: ADMIN_ID, slug: "modeling-life", title: "Modeling life", category: "Science" };
const EPICUREANISM_SUMMARY = { ...SUMMARY, slug: "epicureanism", title: "Admin Epicureanism" };
const DETAIL = {
  ...SUMMARY,
  shortDescription: "See how mathematics models life.",
  whatYouLearn: ["Model real systems."],
  sections: [{ id: "all", title: "Lessons", lessons: [{ id: "lesson-uuid-1", title: "State spaces", durationSeconds: 600, isPublic: true, contents: [] }] }],
};

type FetchState = {
  list: typeof SUMMARY[];
  detail: typeof DETAIL | null;
  fail: boolean;
};

const originalFetch = globalThis.fetch;
const restoreEnv = () => { globalThis.fetch = originalFetch; resetAdminCatalogueForTests(); resetAdminCourseMirrorForTests(); };

function installProjection(state: FetchState) {
  let detailRequests = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (state.fail) throw new Error("admin down");
    if (url.includes("/api/portal/v1/courses?limit=")) {
      return Response.json({ success: true, data: { courses: state.list, completeness: "complete", unavailableIds: [], nextAfterId: null } });
    }
    if (state.detail && url.endsWith(`/api/portal/v1/courses/${ADMIN_ID}`)) {
      detailRequests++;
      return new Response(JSON.stringify({ success: true, data: state.detail }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return () => detailRequests;
}

afterEach(restoreEnv);

test("mirrors Admin's online course, fetches detail on read and degrades without losing it", async () => {
  const { restore } = await isolate("lg-admin-mirror-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "0";
    resetAdminCourseMirrorForTests();

    const state: FetchState = { list: [SUMMARY], detail: DETAIL, fail: false };
    installProjection(state);

    const store = await import("../../services/productStore");

    const catalogue = await store.listPublishedCourses();
    const mirrored = catalogue.find(course => course.adminCourseId === ADMIN_ID);
    assert.ok(mirrored, "the Admin course appears in the catalogue");
    assert.equal(mirrored!.slug, "modeling-life", "the public alias stays available");
    assert.notEqual(mirrored!.id, "modeling-life", "the local seeded course already owns this key");
    assert.equal((await store.getProductCourse(mirrored!.id))?.adminCourseId, ADMIN_ID);
    assert.equal(mirrored!.origin, "admin");

    const course = await store.getProductCourse("modeling-life");
    assert.ok(course);
    assert.equal(course!.sections.length, 1, "detail is fetched on the detail read");
    assert.equal(course!.sections[0]!.lessons[0]!.id, "lesson-uuid-1");

    // Admin goes away: the previous mirror must survive.
    state.fail = true;
    const degradedCatalogue = await store.listPublishedCourses();
    assert.ok(!degradedCatalogue.some(item => item.adminCourseId === ADMIN_ID), "catalogue withholds an unverified mirror");
    const degradedCourse = await store.getProductCourse("modeling-life");
    assert.equal(degradedCourse, null);
    assert.equal((await store.readProductData()).courses.find(item => item.adminCourseId === ADMIN_ID)?.sections.length, 1,
      "the failure does not erase persisted detail");

    // The course disappears from the projection: archived, not deleted.
    state.fail = false;
    state.list = [];
    const { syncCatalogueIfStale } = await import("../../services/adminCourseMirror");
    await syncCatalogueIfStale(true);
    const afterRemoval = await store.listPublishedCourses();
    assert.equal(afterRemoval.some(item => item.adminCourseId === ADMIN_ID), false, "withdrawn course leaves the catalogue");
    const archived = (await store.readProductData()).courses.find(item => item.adminCourseId === ADMIN_ID);
    assert.equal(archived!.status, "archived", "study records still reference the row");
  } finally {
    await restore();
  }
});

test("switching the source back to store hides mirrored rows", async () => {
  const { restore } = await isolate("lg-admin-mirror-store-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "0";
    resetAdminCourseMirrorForTests();
    installProjection({ list: [SUMMARY], detail: DETAIL, fail: false });

    const store = await import("../../services/productStore");
    await store.listPublishedCourses();
    assert.ok((await store.listPublishedCourses()).some(course => course.origin === "admin"));

    process.env.PORTAL_COURSE_SOURCE = "store";
    const localOnly = await store.listPublishedCourses();
    assert.equal(localOnly.some(course => course.origin === "admin"), false, "store mode is exactly today's behaviour");
  } finally {
    await restore();
  }
});

test("an archived Admin course shadows a same-slug local copy in the catalogue and detail route", async () => {
  const { restore } = await isolate("lg-admin-mirror-archive-collision-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "0";
    resetAdminCourseMirrorForTests();

    const state: FetchState = { list: [EPICUREANISM_SUMMARY], detail: null, fail: false };
    installProjection(state);
    const store = await import("../../services/productStore");
    assert.ok((await store.listPublishedCourses()).some(course => course.slug === "epicureanism" && course.origin === "admin"));

    state.list = [];
    const { syncCatalogueIfStale } = await import("../../services/adminCourseMirror");
    await syncCatalogueIfStale(true);

    assert.equal((await store.listPublishedCourses()).some(course => course.slug === "epicureanism"), false,
      "the local published copy must not resurrect an Admin course after Admin withdraws it");
    assert.equal(await store.getProductCourse("epicureanism"), null,
      "the detail route must not fall through to the local same-slug copy");
    assert.equal((await store.getCoursePage("epicureanism")).pageState, "withdrawn",
      "the tombstone should render as withdrawn rather than expose the local copy");
  } finally {
    await restore();
  }
});

test("catalogue changes refresh summaries without losing translated details of the same publication", async () => {
  const { restore } = await isolate("lg-admin-catalogue-copy-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "3600";
    const first = { ...SUMMARY, publishedVersionId: "v1" };
    const summary = (shortDescriptionsByLanguage: Record<string, string>) => ({ ...first, shortDescriptionsByLanguage });
    const initial = summary({ "zh-CN": "简介" });
    const detail = {
      ...DETAIL, ...initial, defaultContentLanguage: "en-GB",
      detailByLanguage: { "zh-CN": { shortDescription: "简介", overview: "概览全文", whatYouLearn: ["目标"], provides: ["双模式"] } },
    };
    const state: FetchState = { list: [initial], detail, fail: false };
    const requests = installProjection(state);
    const { getProductCourse, listPublishedCourses } = await import("../../services/productStore");
    const read = async () => {
      const course = await getProductCourse(first.slug);
      assert.ok(course);
      const copy = course.detailByLanguage?.["zh-CN"];
      assert.equal(copy?.overview, "概览全文");
      assert.deepEqual(copy?.features, ["双模式"]);
      assert.deepEqual(localizedCourseCopy(course, "zh-CN").outcomes, ["目标"]);
      assert.equal(requests(), 1, "the unchanged publication stays inside the detail TTL");
      return copy;
    };
    assert.equal((await read()).shortDescription, "简介");
    const other = { ...EPICUREANISM_SUMMARY, id: "4d22b6a5-c091-4fc1-90d5-1c16bf2cb1b3" };
    state.list = [initial, other];
    assert.equal((await read()).shortDescription, "简介");
    state.list = [summary({ "zh-CN": "新简介" })];
    assert.equal((await read()).shortDescription, "新简介");
    state.list = [first]; // An older Admin omits the translations field altogether.
    assert.equal((await read()).shortDescription, "新简介");
    state.list = [summary({ "zh-CN": "" })];
    assert.equal((await read()).shortDescription, "");
    state.list = [summary({ "en-GB": "English summary" })];
    assert.equal((await read()).shortDescription, undefined);

    const next = { ...summary({ "zh-CN": "第二版" }), publishedVersionId: "v2" };
    state.list = [next];
    const card = (await listPublishedCourses()).find(course => course.adminCourseId === ADMIN_ID);
    assert.deepEqual(card?.detailByLanguage, { "zh-CN": { shortDescription: "第二版" } });
    assert.equal(card?.adminDetailSyncedAt, undefined);
    assert.deepEqual(card?.sections, []);
  } finally {
    await restore();
  }
});

test("publishing a new version replaces course copy and removes custom items inside the detail TTL", async () => {
  const { restore } = await isolate("lg-admin-course-copy-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "3600";
    const first = { ...SUMMARY, publishedVersionId: "v1" };
    const next = { ...SUMMARY, publishedVersionId: "v2" };
    const copy = { shortDescription: "简介", overview: "概览全文", whatYouLearn: ["目标"] };
    const state: FetchState = {
      list: [first], fail: false, detail: null,
    };
    const details = (version: typeof first, provides: string[]) => ({
      ...DETAIL, ...version, provides, detailByLanguage: {
        "zh-CN": { ...copy, provides, ...(version === first ? { licensor: "学院甲", professorName: "李老师" } : {}) },
        "en-GB": { professorName: version === first ? "Ada Lee" : "J. Chen" },
      },
    });
    state.detail = details(first, ["双模式", "自定义"]);
    installProjection(state);
    const { getProductCourse } = await import("../../services/productStore");
    assert.equal((await getProductCourse(first.slug))?.detailByLanguage?.["zh-CN"]?.licensor, "学院甲");
    assert.equal((await getProductCourse(first.slug))?.detailByLanguage?.["zh-CN"]?.professorName, "李老师");
    assert.equal((await getProductCourse(first.slug))?.detailByLanguage?.["en-GB"]?.professorName, "Ada Lee");
    assert.deepEqual((await getProductCourse(first.slug))?.features, ["双模式", "自定义"]);
    state.list = [next];
    state.detail = details(next, ["双模式"]);
    const updated = await getProductCourse(next.slug);
    assert.deepEqual(updated?.features, ["双模式"]);
    assert.equal(updated?.detailByLanguage?.["en-GB"]?.professorName, "J. Chen");
    assert.deepEqual(updated?.detailByLanguage?.["zh-CN"], {
      shortDescription: "简介", overview: "概览全文", outcomes: ["目标"], features: ["双模式"],
    });
  } finally {
    await restore();
  }
});

test("the course refresh API distinguishes credit-only publications and respects withdrawal inside the detail TTL", async () => {
  const { restore } = await isolate("lg-credit-republish-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://admin.sandbox.test";
    process.env.ADMIN_PORTAL_API_TOKEN = "service-token";
    process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "3600";
    const first = { ...SUMMARY, slug: "credit-only", publishedVersionId: "v1" };
    const next = { ...first, publishedVersionId: "v2" };
    const english = { licensor: "Academy", professorName: "Ada Lee" };
    const detail = (summary: typeof first, chinese: { licensor: string | null; professorName: string }) => ({
      ...DETAIL, ...summary, detailByLanguage: { "zh-CN": chinese, "en-GB": english },
    });
    const state: FetchState = {
      list: [first], fail: false, detail: detail(first, { licensor: "学院甲", professorName: "李老师" }),
    };
    const requests = installProjection(state);
    const { getProductCourse } = await import("../../services/productStore");
    const { GET } = await import("../../app/api/portal/courses/[slug]/route");
    const read = async () => {
      const { slug } = first;
      const response = await GET(new Request(`http://portal.test/api/portal/courses/${slug}?locale=zh-CN`), { params: Promise.resolve({ slug }) });
      assert.equal(response.headers.get("Cache-Control"), "private, no-store");
      return (await response.json()).page;
    };
    const before = await read();
    assert.equal((await getProductCourse(first.slug))?.detailByLanguage?.["zh-CN"]?.professorName, "李老师");
    state.list = [next];
    state.detail = detail(next, { licensor: null, professorName: " " });
    const after = await read();
    const updated = await getProductCourse(first.slug);
    assert.deepEqual(updated?.detailByLanguage?.["zh-CN"], {});
    assert.deepEqual(updated?.detailByLanguage?.["en-GB"], english);
    assert.equal(requests(), 2, "each publication needs only one detail read");
    assert.equal(before.publishedVersionId, "v1");
    assert.equal(after.publishedVersionId, "v2");
    assert.deepEqual(after, { ...before, publishedVersionId: "v2" }, "study state is unchanged");

    state.list = [];
    const withdrawn = await read();
    assert.equal(withdrawn.pageState, "withdrawn");
    assert.equal(withdrawn.publishedVersionId, undefined);
    assert.equal(await getProductCourse(first.slug), null);
    state.list = [next];
    assert.deepEqual(await read(), after);
    assert.deepEqual((await getProductCourse(first.slug))?.detailByLanguage?.["zh-CN"], {});
  } finally {
    await restore();
  }
});
