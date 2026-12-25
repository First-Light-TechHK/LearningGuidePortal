import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "os";
import path from "path";
import { createRequire } from "node:module";
import { build, stop } from "esbuild";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getMessages } from "../../lib/i18n/messages";
import type { CoursePage } from "../../lib/coursePage";
import { buildCoursePage } from "../../lib/coursePage";
import type { CourseCurriculumAction } from "../../components/portal/CourseCurriculumAction";
import {
  COURSE_ID,
  PREVIEW_LP,
  PRIVATE_LP,
  activateThreeDayTrial,
  openLearningPoint,
  purchaseCourse,
  readProductData,
  verifiedUser,
  writeProductData,
} from "./helpers/my-learning";

// Break: portal course page must expose store primitives — identity, syllabus
// access, My Learning CTA bands, unique-LP preview progress, withdrawn/failed.
// Chrome leftovers (hardcoded "Course" / "Self-paced" / silent notFound) fail these.

const originalCwd = process.cwd();
const originalStorageBackend = process.env.STORAGE_BACKEND;
let isolatedCwd: string;
let store: typeof import("../../services/productStore");
let initialData: Awaited<ReturnType<typeof store.readProductData>>;
let Action: typeof CourseCurriculumAction;

function assertCurriculumActions(page: CoursePage) {
  for (const locale of ["en-GB", "zh-CN"] as const) {
    const copy = getMessages(locale).courseDetailDesign;
    for (const lesson of page.syllabus) {
      const href = !lesson.openable ? null : lesson.access === "entitled"
        ? `/${locale}/account/learn/${COURSE_ID}?lessonId=${lesson.lessonId}`
        : `/${locale}/portal/courses/${COURSE_ID}/public-lesson?lessonId=${lesson.lessonId}`;
      const html = renderToStaticMarkup(createElement(Action, { lesson, href, copy, className: "preview", cta: page.cta, actionLessonId: page.actionLessonId }));
      if (lesson.access !== "entitled" && lesson.lessonId !== page.actionLessonId) {
        assert.equal(html, "");
        continue;
      }
      assert.ok(html.includes(`>${lesson.access === "entitled" ? lesson.completed ? copy.review : lesson.continuable ? copy.continue : copy.start : copy.preview}</`), html);
      if (href) {
        assert.equal(html.includes('aria-hidden="true"> ›</span>'), lesson.access === "entitled" && !html.includes('data-course-primary="true"'), "entitled Start/Continue/Review actions render the decorative arrow unless they are the primary action; Preview does not");
        assert.ok(html.includes(`href="${href}"`), html);
        assert.ok(!html.includes("disabled"), html);
      } else {
        assert.ok(html.includes("<button") && html.includes("disabled"), html);
        assert.ok(!html.includes("href="), html);
      }
    }
  }
}

before(async () => {
  const bundle = await build({ entryPoints: [path.join(originalCwd, "components/portal/CourseCurriculumAction.tsx")], bundle: true, write: false, platform: "node", format: "cjs", jsx: "automatic", external: ["react", "react/jsx-runtime", "next/link"] });
  const compiled = { exports: {} as { CourseCurriculumAction: typeof CourseCurriculumAction } };
  new Function("module", "exports", "require", bundle.outputFiles[0].text)(compiled, compiled.exports, createRequire(import.meta.url));
  Action = compiled.exports.CourseCurriculumAction;
  isolatedCwd = await mkdtemp(path.join(tmpdir(), "lg-uc-portal-course-"));
  process.chdir(isolatedCwd);
  process.env.STORAGE_BACKEND = "local";
  store = await import("../../services/productStore");
  initialData = await store.readProductData();
});

// Queries are read-only. Start each case with its own persisted catalogue.
beforeEach(() => writeProductData(initialData));

after(async () => {
  await stop();
  process.chdir(originalCwd);
  if (originalStorageBackend === undefined) delete process.env.STORAGE_BACKEND;
  else process.env.STORAGE_BACKEND = originalStorageBackend;
  if (isolatedCwd && path.dirname(isolatedCwd) === tmpdir()) {
    await rm(isolatedCwd, { recursive: true, force: true });
  }
});

test("UC-PORTAL-1: course identity comes from the product store, not KS leftovers", async () => {
  const page = await store.getCoursePage(COURSE_ID, null);

  assert.equal(page.pageState, "available");
  const identity = page.identity;
  assert.ok(identity);
  assert.equal(identity.title, "Epicureanism");
  assert.equal(identity.track, "European Humanities");
  assert.equal(identity.lessonCount, 2);
  assert.equal(identity.previewAvailable, true);
  assert.equal(identity.totalMinutes, 45);
  assert.notEqual(identity.track, "Course");
});

test("course detail title and syllabus use the requested language with default title fallback", () => {
  const page = buildCoursePage({
    course: { title: "English course", titlesByLanguage: { "en-GB": "English course", "zh-CN": "中文课程" }, category: "Science", status: "published", sections: [{ lessons: [
      { id: "translated", title: "English lesson", titlesByLanguage: { "zh-CN": "中文课时" }, isPublic: true },
      { id: "fallback", title: "Untranslated lesson", titlesByLanguage: { "en-GB": "Untranslated lesson" }, isPublic: false },
    ] }] },
    locale: "zh-CN", hasLiveEntitlement: false, accessEnded: false, accessState: "none", openedLessonIds: [], completedLessonIds: [],
  });
  assert.equal(page.identity?.title, "中文课程");
  assert.deepEqual(page.syllabus.map(item => item.title), ["中文课时", "Untranslated lesson"]);
});

test("UC-PORTAL-1: course service exposes the shared video duration with configured-minute fallback", async () => {
  const data = await readProductData();
  const course = data.courses.find((item: { id: string }) => item.id === COURSE_ID);
  const originalSections = structuredClone(course.sections);
  try {
    const lessons = course.sections.flatMap((section: { lessons: any[] }) => section.lessons);
    lessons[0].durationMinutes = 25; lessons[0].videoDurationSeconds = 1469;
    lessons[1].durationMinutes = 27; lessons[1].videoDurationSeconds = 1584;
    await writeProductData(data);
    assert.equal((await store.getCoursePage(COURSE_ID)).identity?.totalMinutes, 51);
    lessons[1].videoDurationSeconds = null;
    await writeProductData(data);
    assert.equal((await store.getCoursePage(COURSE_ID)).identity?.totalMinutes, 52);
  } finally {
    course.sections = originalSections;
    await writeProductData(data);
  }
});

test("UC-PORTAL-1: visitor syllabus is previewable vs locked", async () => {
  const page = await store.getCoursePage(COURSE_ID, null);
  const preview = page.syllabus.find((item) => item.lessonId === PREVIEW_LP);
  const locked = page.syllabus.find((item) => item.lessonId === PRIVATE_LP);

  assert.equal(page.syllabus.length, 2);
  assert.equal(preview?.access, "previewable");
  assert.equal(preview?.openable, true);
  assert.equal(locked?.access, "locked");
  assert.equal(locked?.openable, false);
  assert.equal(page.cta, "start_preview");
  assert.equal(page.secondaryCta, "view_plans");
  assert.equal(page.accessState, "none");
  assert.equal(page.actionLessonId, PREVIEW_LP);
  assertCurriculumActions(page);
});

test("UC-PORTAL-1: a later lesson remains locked even when legacy data marks it public", async () => {
  const data = await readProductData();
  const course = data.courses.find((item: { id: string }) => item.id === COURSE_ID);
  assert.ok(course);
  course.sections[0].lessons[1].isPublic = true;
  await writeProductData(data);

  const page = await store.getCoursePage(COURSE_ID, null);
  assert.equal(page.syllabus.find((item) => item.lessonId === PRIVATE_LP)?.access, "locked");

  const user = await verifiedUser(store, "uc-portal-second-preview@example.test");
  await assert.rejects(
    () => openLearningPoint(store, user.id, PRIVATE_LP, "second-lesson-preview", "preview"),
    /outside the preview range/,
  );
});

// Preview is not learning (BUG-0268, BUG-0269, BUG-0270): opening a preview LP
// records nothing, so buying the course later starts it from the beginning.
test("ML-FR-004: opening a preview LP records no progress and no card; the CTA stays Start preview", async () => {
  const user = await verifiedUser(store, "uc-portal-preview-open@example.test");
  const before = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(before.cta, "start_preview");
  assert.equal(before.openedLearningPointCount, 0);

  await openLearningPoint(store, user.id, PREVIEW_LP, "course-page-preview-open", "preview");

  const page = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(page.cta, "start_preview");
  assert.equal(page.secondaryCta, "view_plans");
  assert.equal(page.openedLearningPointCount, 0);
  assert.equal(page.progress, 0);
  assertCurriculumActions(page);

  const overview = await store.getLearningOverview(user.id);
  assert.equal(overview.courses.find((item) => item.courseId === COURSE_ID), undefined, "a preview must not mint the My Learning card");
});

test("ML-FR-005: completing a preview lesson is rejected", async () => {
  const user = await verifiedUser(store, "uc-portal-preview-limit@example.test");
  await assert.rejects(() => store.recordStudyEvent({
    userId: user.id,
    courseId: COURSE_ID,
    lessonId: PREVIEW_LP,
    event: "complete",
    seconds: 0,
    clientEventId: "course-page-preview-complete",
  }, "preview"), /Preview lessons cannot be completed/);

  const page = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(page.cta, "start_preview");
  const locked = page.syllabus.find((item) => item.lessonId === PRIVATE_LP);
  assert.equal(locked?.access, "locked");
});

test("UC-PORTAL-4: subscribed access marks every LP entitled and Continue learning", async () => {
  const user = await verifiedUser(store, "uc-portal-subscribed@example.test");
  await purchaseCourse(store, user.id);
  await openLearningPoint(store, user.id, PRIVATE_LP, "course-page-paid-open");

  const page = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(page.accessState, "active");
  assert.equal(page.cta, "continue_learning");
  assert.equal(page.secondaryCta, null);
  assert.equal(page.actionLessonId, PRIVATE_LP);
  assert.ok(page.syllabus.every((item) => item.access === "entitled" && item.openable));
  assertCurriculumActions(page);
});

test("completed Lessons retain completion while review resumes the latest Lesson with Course percentages retired", async () => {
  const user = await verifiedUser(store, "course-page-completed@example.test");
  await purchaseCourse(store, user.id);
  await openLearningPoint(store, user.id, PREVIEW_LP, "completed-course-first");
  await openLearningPoint(store, user.id, PRIVATE_LP, "completed-course-last");
  for (const lessonId of [PREVIEW_LP, PRIVATE_LP]) await store.recordStudyEvent({ userId: user.id, courseId: COURSE_ID, lessonId, event: "complete", seconds: 0, clientEventId: `course-page-complete-${lessonId}` });
  await openLearningPoint(store, user.id, PREVIEW_LP, "completed-course-revisit");
  const page = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(page.progress, 0);
  assert.equal(page.actionLessonId, PREVIEW_LP);
  const study = (await store.getLearningOverview(user.id)).courses.find(course => course.courseId === COURSE_ID)!;
  assert.ok([PREVIEW_LP, PRIVATE_LP].every(lessonId => study.completedLessonIds.includes(lessonId)));
  assertCurriculumActions(page);
});

test("Everything subscription grants a Start action for every entitled lesson in every published course", async () => {
  const user = await verifiedUser(store, "uc-portal-everything@example.test");
  const { quote } = await store.createQuote(user.id, "everything-pc-6");
  const { order } = await store.createPendingDemoOrder(user.id, quote.id);
  await store.completeDemoOrder(user.id, order.id);
  for (const course of await store.listPublishedCourses()) {
    assert.equal((await store.checkEntitlement(user.id, course.id)).allowed, true);
    const page = await store.getCoursePage(course.slug, user.id);
    assert.ok(page.syllabus.every(lesson => lesson.access === "entitled" && lesson.openable));
    assertCurriculumActions(page);
  }
});

test("Science plus a single-course subscription keeps a historical locked resume inside the public preview range", async () => {
  const user = await verifiedUser(store, "mixed-course-access@example.test");
  const buy = async (planId: string) => {
    const { quote } = await store.createQuote(user.id, planId);
    const pending = await store.createPendingDemoOrder(user.id, quote.id);
    return store.completeDemoOrder(user.id, pending.order.id);
  };
  // A former paid subscription legitimately leaves progress on private content.
  await buy("everything-pc-6");
  const horace = await store.getProductCourse("quintus-horatius-flaccus");
  assert.ok(horace);
  const lessons = horace.sections.flatMap(section => section.lessons);
  const second = lessons[1];
  assert.ok(second);
  await store.recordStudyEvent({ userId: user.id, courseId: horace.id, lessonId: second.id,
    contentId: second.contents?.[0]?.id, learningMode: "text", event: "open", seconds: 0, clientEventId: "old-horace-second-point" });
  const data = await readProductData();
  for (const sub of data.subscriptions.filter((sub: { userId: string }) => sub.userId === user.id)) {
    sub.state = "expired"; sub.validTo = "2020-01-01T00:00:00Z";
  }
  for (const entitlement of data.entitlements.filter((e: { userId: string }) => e.userId === user.id)) {
    entitlement.state = "expired"; entitlement.validTo = "2020-01-01T00:00:00Z";
  }
  await writeProductData(data);
  await buy("science-pc-6");
  await buy("epicureanism-pc-12");
  await openLearningPoint(store, user.id, PRIVATE_LP, "current-epicureanism-second");
  const historyBefore = (await readProductData()).studyRecords.filter((record: { userId: string; courseId: string }) => record.userId === user.id && record.courseId === horace.id);
  const stoicism = await store.getCoursePage("stoicism", user.id);
  assert.equal(stoicism.actionLessonId, stoicism.syllabus[0].lessonId);
  assert.equal(stoicism.syllabus[0].access, "previewable");
  const epicureanism = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(epicureanism.actionLessonId, PRIVATE_LP);
  assert.ok(epicureanism.syllabus.every(lesson => lesson.access === "entitled"));
  const page = await store.getCoursePage(horace.slug, user.id);
  assert.equal(page.syllabus[1].access, "locked");
  assert.equal(page.actionLessonId, page.syllabus[0].lessonId, "the only Preview action must remain on the accessible public lesson");
  assertCurriculumActions(page);
  assert.deepEqual((await readProductData()).studyRecords.filter((record: { userId: string; courseId: string }) => record.userId === user.id && record.courseId === horace.id), historyBefore);
  for (const patch of [
    { knowledgePositions: undefined, currentMode: undefined, completedAt: null, progress: 50 },
    { knowledgePositions: undefined, currentMode: undefined, completedAt: "2026-01-01T00:00:00Z", progress: 100 },
  ]) {
    const snapshot = await readProductData();
    const record = snapshot.studyRecords.find((record: { userId: string; courseId: string }) => record.userId === user.id && record.courseId === horace.id);
    Object.assign(record, patch);
    await writeProductData(snapshot);
    const persisted = (await readProductData()).studyRecords.find((item: { id: string }) => item.id === record.id);
    const revised = await store.getCoursePage(horace.slug, user.id);
    assert.equal(revised.actionLessonId, revised.syllabus[0].lessonId);
    assert.equal(revised.progress, 0, "legacy percentages remain retired in the compatibility projection");
    assert.deepEqual((await readProductData()).studyRecords.find((item: { id: string }) => item.id === record.id), persisted, "reading the projection preserves historical records");
    assertCurriculumActions(revised);
  }
  const state = { user, store };
  (globalThis as any).courseAccessApi = state;
  try {
    const bundle = await build({ entryPoints: [path.join(originalCwd, "app/api/portal/courses/[slug]/route.ts")], bundle: true, write: false, platform: "node", format: "cjs", external: ["next/server"], plugins: [{ name: "actual-service", setup(builder) {
      builder.onResolve({ filter: /services\/(productStore|productAuth)$/ }, args => ({ path: args.path, namespace: "session" }));
      builder.onLoad({ filter: /.*/, namespace: "session" }, args => ({ contents: args.path.endsWith("productAuth")
        ? "export async function currentProductUser(){return globalThis.courseAccessApi.user}"
        : "export const getCoursePage=(...args)=>globalThis.courseAccessApi.store.getCoursePage(...args)" }));
    } }] });
    const routeModule = { exports: {} as { GET: (request: Request, context: { params: Promise<{ slug: string }> }) => Promise<Response> } };
    new Function("module", "exports", "require", bundle.outputFiles[0].text)(routeModule, routeModule.exports, createRequire(import.meta.url));
    const response = await routeModule.exports.GET(new Request("http://localhost/api/portal/courses/" + horace.slug), { params: Promise.resolve({ slug: horace.slug }) });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.page.actionLessonId, lessons[0].id);
    assert.equal(body.page.syllabus[0].openable, true);
    assert.equal(body.page.syllabus[1].openable, false);
  } finally { delete (globalThis as any).courseAccessApi; }
});

test("an expired earlier entitlement must not hide valid Everything access", async () => {
  const user = await verifiedUser(store, "uc-portal-everything-overlap@example.test");
  const { quote } = await store.createQuote(user.id, "everything-pc-6");
  const { order } = await store.createPendingDemoOrder(user.id, quote.id);
  await store.completeDemoOrder(user.id, order.id);
  const data = await readProductData();
  data.entitlements.unshift({ id:"old-course-entitlement", userId:user.id, courseId:COURSE_ID, scope:"course", scopeId:COURSE_ID, source:"purchase", state:"active", validTo:new Date(Date.now()-86400000).toISOString() });
  await writeProductData(data);
  assert.equal((await store.checkEntitlement(user.id, COURSE_ID)).allowed, true);
  data.entitlements[0].validTo = "invalid-date";
  await writeProductData(data);
  assert.equal((await store.checkEntitlement(user.id, COURSE_ID)).allowed, true);
  const everything = data.entitlements.find((item: { userId:string; scope:string }) => item.userId === user.id && item.scope === "everything");
  assert.ok(everything);
  everything.state = "revoked";
  await writeProductData(data);
  assert.equal((await store.checkEntitlement(user.id, COURSE_ID)).allowed, false,"invalid expiry and revoked Everything cannot grant access");
  everything.state = "active";
  await writeProductData(data);
  const page = await store.getCoursePage(COURSE_ID, user.id);
  assertCurriculumActions(page);
  assert.ok(page.syllabus.every(lesson => lesson.access === "entitled"));
});

test("UC-PORTAL-5: expired access is View plans and private LPs lock again", async () => {
  const user = await verifiedUser(store, "uc-portal-expired@example.test");
  await purchaseCourse(store, user.id);
  await openLearningPoint(store, user.id, PREVIEW_LP, "course-page-before-refund");
  const paid = (await store.getLearningOverview(user.id)).orders.find(
    (order) => order.status === "paid" && order.kind !== "trial_activation",
  );
  assert.ok(paid);
  await store.refundDemoOrder(paid.id);

  const page = await store.getCoursePage(COURSE_ID, user.id);
  assert.equal(page.accessState, "expired");
  assert.equal(page.cta, "view_plans");
  assert.equal(page.syllabus.find((item) => item.lessonId === PREVIEW_LP)?.access, "previewable");
  assert.equal(page.syllabus.find((item) => item.lessonId === PRIVATE_LP)?.access, "locked");
  assertCurriculumActions(page);
});

test("three trial stories stay distinct: 3-day $0 trial is Continue learning, not preview minutes", async () => {
  const user = await verifiedUser(store, "uc-portal-three-day-trial@example.test");
  await activateThreeDayTrial(store, user.id);

  const page = await store.getCoursePage(COURSE_ID, user.id);
  assert.ok((await store.checkEntitlement(user.id, COURSE_ID)).allowed);
  assert.equal(page.cta, "continue_learning");
  assert.notEqual(page.cta, "start_preview");
  assert.notEqual(page.cta, "continue_preview");
  assert.ok(page.syllabus.every((item) => item.access === "entitled"));
  assertCurriculumActions(page);
});

test("ML-FR-022: unpublished course is withdrawn with identity, not a silent empty page", async () => {
  const now = new Date().toISOString();
  const data = await readProductData();
  data.courses.push({
    id: "stoicism-draft",
    slug: "stoicism-draft",
    title: "Stoicism",
    description: "An unpublished companion course.",
    category: "European Humanities",
    thumbnailPath: null,
    status: "draft",
    createdAt: now,
    updatedAt: now,
    sections: [{
      id: "stoic-foundations",
      title: "Foundations",
      lessons: [{
        id: "dichotomy-of-control",
        title: "Dichotomy of Control",
        durationMinutes: 15,
        isPublic: true,
        body: "Draft lesson.",
      }],
    }],
  });
  await writeProductData(data);

  const page = await store.getCoursePage("stoicism-draft", null);
  assert.equal(page.pageState, "withdrawn");
  assert.equal(page.cta, null);
  const identity = page.identity;
  assert.ok(identity);
  assert.equal(identity.title, "Stoicism");
  assert.equal(identity.track, "European Humanities");
  assert.equal(identity.lessonCount, 1);
  assert.notEqual(page.pageState, "available");
});

test("unreadable slug is failed, not an empty published template", async () => {
  const page = await store.getCoursePage("no-such-course", null);
  assert.equal(page.pageState, "failed");
  assert.equal(page.cta, null);
  assert.equal(page.identity, null);
  assert.equal(page.syllabus.length, 0);
});
