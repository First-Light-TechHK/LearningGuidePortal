import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { isolate, setCookie, SESSION_COOKIE } from "../io/harness";
import { verifiedUser } from "./helpers/my-learning";
import { resetAdminCatalogueForTests } from "../../services/adminCatalogue";
import { resetAdminCourseMirrorForTests, syncCatalogueIfStale } from "../../services/adminCourseMirror";
import { studyGroupCourseHref } from "../../components/portal/studyGroupClient";
import * as store from "../../services/productStore";

const learner = "identity-learner";

function projection(id: string, slug: string) {
  return {
    id, slug, title: "Modeling life", category: "Science",
    sections: [{ id: "all", title: "Lessons", lessons: [
      { id: "lesson-" + id, title: "Lesson", isPublic: true, durationSeconds: 600, contents: [] },
    ] }],
  };
}

type Projection = ReturnType<typeof projection>;

async function fixture(t: TestContext, ...rows: Projection[]) {
  const { restore } = await isolate("lg-course-identity-");
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    resetAdminCatalogueForTests();
    resetAdminCourseMirrorForTests();
    await restore();
  });
  Object.assign(process.env, {
    PORTAL_COURSE_SOURCE: "admin", ADMIN_PORTAL_BASE_URL: "https://mirror.invalid",
    ADMIN_PORTAL_API_TOKEN: "fixture", ADMIN_PORTAL_CACHE_TTL_SECONDS: "0",
  });
  const state = {
    rows,
    detail: async (id: string): Promise<Projection | undefined> => state.rows.find(row => row.id === id),
  };
  globalThis.fetch = async input => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "mirror.invalid");
    const key = url.pathname.split("/").at(-1)!;
    const data = key === "courses" ? state.rows : await state.detail(key);
    return data ? Response.json({
      success: true,
      data: Array.isArray(data) ? { courses: data, completeness: "complete", unavailableIds: [], nextAfterId: null } : data,
    }) : new Response("{}", { status: 404 });
  };
  return state;
}

const catalogue = async () => (await store.listPublishedCourses()).filter(row => row.origin === "admin");
const grant = (courseId: string, category?: string) => store.editProductData(data => {
  data.entitlements.push({
    id: "grant-" + courseId, userId: learner, courseId, state: "active", source: "purchase",
    validTo: "2099-01-01T00:00:00Z", scope: category ? "category" : "course", scopeId: category ?? courseId,
  });
});
const open = (courseId: string, lessonId: string) => store.recordStudyEvent({
  userId: learner, courseId, lessonId, event: "open", clientEventId: "open-" + lessonId, seconds: 0,
});

test("same-title courses keep independent links and access even when their slugs collide", async t => {
  const state = await fixture(t, projection("A", "same"), projection("B", "same"));
  const cards = await catalogue();
  assert.equal(cards.length, 2);
  assert.notEqual(cards[0].id, cards[1].id);
  await grant(cards[0].id);
  state.rows.reverse();
  for (const card of cards) {
    const course = await store.getProductCourse(card.id);
    assert.equal(course?.adminCourseId, card.adminCourseId);
    assert.equal(course?.sections[0].lessons[0].id, "lesson-" + card.adminCourseId);
    assert.equal((await store.checkEntitlement(learner, card.id)).allowed, card.id === cards[0].id);
  }
});

test("renaming a course preserves its old link, study history and entitlement", async t => {
  const state = await fixture(t, projection("A", "original"));
  const original = await store.getProductCourse("original");
  assert.ok(original);
  await grant(original.id);
  await open(original.id, "lesson-A");
  state.rows = [projection("A", "renamed")];
  assert.equal((await store.getProductCourse("renamed"))?.id, original.id);
  assert.equal((await store.getProductCourse(original.id))?.slug, "renamed");
  assert.equal((await store.checkEntitlement(learner, original.id)).allowed, true);
  assert.equal((await store.getLearningOverview(learner)).courses[0]?.currentLessonId, "lesson-A");
});

test("reusing an archived slug cannot transfer an entitlement or reopen the archived course", async t => {
  const state = await fixture(t, projection("A", "old-link"));
  const [a] = await catalogue();
  await grant(a.id);
  state.rows = [];
  await catalogue();
  state.rows = [projection("B", "old-link")];
  const [b] = await catalogue();
  assert.notEqual(b.id, a.id);
  assert.equal((await store.getProductCourse(b.id))?.adminCourseId, "B");
  assert.equal(await store.getProductCourse(a.id), null);
  assert.equal((await store.checkEntitlement(learner, b.id)).allowed, false);
  assert.equal((await store.checkEntitlement(learner, a.id)).allowed, false);
  state.rows = [projection("A", "old-link")];
  assert.equal((await catalogue())[0].id, a.id);
  assert.equal((await store.checkEntitlement(learner, a.id)).allowed, true);
});

test("a same-slug local course cannot authorize a different Admin course or receive its study events", async t => {
  await fixture(t, projection("A", "epicureanism"));
  await grant("epicureanism", "European Humanities");
  const a = await store.getProductCourse("epicureanism");
  assert.ok(a);
  assert.equal(a.adminCourseId, "A");
  assert.equal((await store.checkEntitlement(learner, a.id)).allowed, false);
  assert.equal((await store.checkEntitlement(learner, "epicureanism")).allowed, false);
  await grant(a.id);
  assert.equal((await open(a.id, "lesson-A"))?.currentLessonId, "lesson-A");
  assert.equal((await store.checkEntitlement(learner, "A")).allowed, false);
  await assert.rejects(open("epicureanism", "lesson-A"), /not available/);
});

test("an already corrupt pair of mirror IDs is isolated, including its archived owner", async t => {
  const state = await fixture(t, projection("A", "first"), projection("B", "second"));
  await catalogue();
  await store.editProductData(data => {
    const b = data.courses.find(row => row.adminCourseId === "B")!;
    b.id = "first";
  });
  await grant("first");
  assert.equal((await store.checkEntitlement(learner, "first")).allowed, false);
  state.rows = [projection("B", "second")];
  await catalogue();
  const both = (await store.readProductData()).courses.filter(row => row.origin === "admin");
  assert.equal(new Set(both.map(row => row.id)).size, 2);
  assert.ok(both.every(row => row.id !== "first"));
  assert.equal(both.find(row => row.adminCourseId === "A")?.status, "archived");
  state.rows.push(projection("C", "first"));
  for (const row of await catalogue()) assert.equal((await store.checkEntitlement(learner, row.id)).allowed, false);
});

test("a detail response for another UUID cannot replace the last valid course", async t => {
  const state = await fixture(t, projection("A", "first"));
  await store.getProductCourse("first");
  state.detail = async () => projection("B", "second");
  assert.equal(await store.getProductCourse("first"), null);
  const a = (await store.readProductData()).courses.find(row => row.adminCourseId === "A");
  assert.equal(a?.adminCourseId, "A");
  assert.equal(a?.sections[0].lessons[0].id, "lesson-A");
  assert.equal((await store.readProductData()).courses.some(row => row.adminCourseId === "B"), false);
});

test("a delayed detail cannot republish a course withdrawn while the request was in flight", async t => {
  const state = await fixture(t, projection("A", "first"));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  state.detail = async () => {
    started.resolve();
    await release.promise;
    return projection("A", "first");
  };
  const pending = store.getProductCourse("first");
  await started.promise;
  state.rows = [];
  await syncCatalogueIfStale(true);
  release.resolve();
  assert.equal(await pending, null);
  assert.equal((await store.readProductData()).courses.find(row => row.adminCourseId === "A")?.status, "archived");
});

test("a new course cannot claim an old grant whose original course row is missing", async t => {
  await fixture(t, projection("B", "previous-id"));
  await grant("previous-id");
  const [course] = await catalogue();
  assert.notEqual(course.id, "previous-id");
  assert.equal((await store.checkEntitlement(learner, course.id)).allowed, false);
});

test("a shared alias has no arbitrary winner on first sync", async t => {
  await fixture(t, projection("A", "shared-alias"), projection("B", "shared-alias"));
  assert.equal(await store.getProductCourse("shared-alias"), null);
  for (const card of await catalogue()) {
    assert.equal((await store.getProductCourse(card.id))?.adminCourseId, card.adminCourseId);
  }
});

test("a stale detail for the previous slug cannot roll back a rename", async t => {
  const state = await fixture(t, projection("A", "old"));
  await store.getProductCourse("old");
  state.rows = [projection("A", "new")];
  state.detail = async () => projection("A", "old");
  assert.equal(await store.getProductCourse("new"), null);
  const a = (await store.readProductData()).courses.find(row => row.adminCourseId === "A");
  assert.equal(a?.slug, "new");
  assert.equal(a?.id, "old");
  assert.equal(a?.sections[0].lessons[0].id, "lesson-A");
});

test("home and catalogue links reach the right learner lesson after alias reuse or collision", async t => {
  const state = await fixture(t, projection("A", "reused"));
  const [old] = await catalogue();
  state.rows = [projection("B", "reused"), projection("C", "shared"), projection("D", "shared")];
  const cards = await catalogue();
  assert.equal(cards.length, 3);
  assert.equal((await store.getCoursePage(old.id)).pageState, "withdrawn");
  const user = await verifiedUser(store, "mirror-learner@example.test");
  setCookie(SESSION_COOKIE, (await store.createSession(user.id)).token);
  delete process.env.KS_TUTOR_BASE_URL;

  // Run the actual route handlers with the test session. Only CSS and the JSX
  // runtime normally injected by the Next bundler need shims here.
  const load = createRequire(import.meta.url);
  const previousCss = load.extensions[".css"];
  const previousReact = (globalThis as typeof globalThis & { React?: typeof React }).React;
  Object.assign(globalThis, { React });
  load.extensions[".css"] = mod => { mod.exports = {}; };
  t.after(() => {
    if (previousCss) load.extensions[".css"] = previousCss;
    else delete load.extensions[".css"];
    Object.assign(globalThis, { React: previousReact });
  });
  const { CatalogueCourseCard } = load("../../components/portal/CatalogueCourseCard.tsx") as typeof import("../../components/portal/CatalogueCourseCard");
  const { default: detail } = load("../../app/[locale]/portal/courses/[slug]/(detail)/page.tsx") as typeof import("../../app/[locale]/portal/courses/[slug]/(detail)/page");
  const { default: learn } = load("../../app/[locale]/account/learn/[courseId]/page.tsx") as typeof import("../../app/[locale]/account/learn/[courseId]/page");
  const locale = "en-GB";
  for (const card of cards) {
    const lessonId = "lesson-" + card.adminCourseId;
    const links = (["home", "catalogue"] as const).map(variant => {
      const html = renderToStaticMarkup(React.createElement(CatalogueCourseCard, { variant, course: card, category: "Science", locale }));
      return html.match(/<a[^>]*href="([^"]+)"/)?.[1];
    });
    const [href] = links;
    assert.ok(href);
    assert.equal(links[1], href);
    const slug = decodeURIComponent(href.split("/").at(-1)!);
    assert.equal((await store.getProductCourse(slug))?.adminCourseId, card.adminCourseId);
    await store.editProductData(data => {
      data.entitlements.push({
        id: "access-" + card.id, userId: user.id, courseId: card.id, state: "active",
        source: "purchase", validTo: "2099-01-01T00:00:00Z",
      });
    });
    const destination = await detail({
      params: Promise.resolve({ locale, slug }), searchParams: Promise.resolve({ lessonEntry: lessonId }),
    }).then(() => assert.fail("a signed-in learner should enter the lesson"), (error: { digest: string }) => {
      assert.match(error.digest, /^NEXT_REDIRECT;/);
      return new URL(error.digest.split(";")[2], "https://portal.invalid");
    });
    assert.equal(destination.pathname, "/en-GB/account/learn/" + card.id);
    const page = await learn({
      params: Promise.resolve({ locale, courseId: destination.pathname.split("/").at(-1)! }),
      searchParams: Promise.resolve(Object.fromEntries(destination.searchParams)),
    });
    const entries = React.Children.toArray(page.props.children).flatMap(child =>
      React.isValidElement<{ courseId?: string; lesson?: { id: string } }>(child) && child.props.lesson
        ? [[child.props.courseId, child.props.lesson.id]] : []);
    assert.deepEqual(entries, [[card.id, lessonId]]);
  }
  // A notice contains the Admin UUID as well as a human-readable slug. The
  // old URL path alone belongs to A, so the UUID must take precedence for B.
  const notice = (slug: string, adminCourseId: string | string[]) => detail({
    params: Promise.resolve({ locale, slug }), searchParams: Promise.resolve({ adminCourseId }),
  }).then(() => assert.fail("a notice must resolve before rendering the slug"), (error: { digest: string }) => {
    assert.match(error.digest, /^NEXT_REDIRECT;/);
    return error.digest.split(";")[2];
  });
  for (const card of cards) {
    assert.equal(await notice(card.slug, card.adminCourseId!), "/en-GB/portal/courses/" + card.id);
  }
  assert.equal(await notice("reused", "A"), "/en-GB/portal/courses");
  assert.equal(await notice("reused", ["B", "D"]), "/en-GB/portal/courses");
  assert.equal(await notice("reused", "missing"), "/en-GB/portal/courses");
  process.env.ADMIN_PORTAL_CACHE_TTL_SECONDS = "60";
  state.rows.push(projection("fresh", "brand-new"));
  assert.equal(await notice("brand-new", "fresh"), "/en-GB/portal/courses/brand-new");
  process.env.PORTAL_COURSE_SOURCE = "store";
  const legacy = await detail({
    params: Promise.resolve({ locale, slug: "epicureanism" }), searchParams: Promise.resolve({ adminCourseId: "B" }),
  });
  assert.ok(React.isValidElement(legacy));
});

test("study-group returns use the stored course ID, never another course's reclaimed slug", async t => {
  await fixture(t, projection("A", "shared"), projection("B", "shared"));
  const cards = await catalogue();
  for (const card of cards) {
    const group = { courseId: card.id, courseSlug: card.slug };
    const link = studyGroupCourseHref("zh-CN", group);
    assert.equal(link, studyGroupCourseHref("zh-CN", card));
    assert.equal((await store.getProductCourse(decodeURIComponent(link.split("/").at(-1)!)))?.adminCourseId, card.adminCourseId);
  }
  assert.equal(studyGroupCourseHref("en-GB", { id: "course 1" }), "/en-GB/portal/courses/course%201");
});

test("older mirrored courses learn the published teaching languages on a normal detail refresh", async t => {
  const summary = projection("A", "language-notice");
  const state = await fixture(t, summary);
  const [initial] = await catalogue();
  assert.equal(initial.learningLanguages, undefined);

  state.detail = async () => ({ ...summary, learningLanguages: ["zh-CN"] });
  const refreshed = await store.getProductCourse(summary.slug);
  assert.deepEqual(refreshed?.learningLanguages, ["zh-CN"]);
});
