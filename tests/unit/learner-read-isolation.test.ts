import assert from "node:assert/strict";
import test from "node:test";
import { isolate, SESSION_COOKIE, setCookie } from "../io/harness";
import { readProductData, verifiedUser, writeProductData } from "./helpers/my-learning";

test("subscription GET and personal cards never project unrelated damaged historical courses or persist expiry", async () => {
  const { restore } = await isolate("lg-scoped-read-");
  try {
    const store = await import("@/services/productStore");
    const user = await verifiedUser(store, "local-scope@example.test");
    const other = await verifiedUser(store, "other-scope@example.test");
    const token = (await store.createSession(user.id)).token;
    setCookie(SESSION_COOKIE, token);
    const { GET } = await import("@/app/api/subscription/route");
    const data = await readProductData();
    const plan = data.plans[0];
    const expired = { id: "a", userId: user.id, state: "active", planId: plan.id, validTo: "2001-01-01T00:00:00Z" };
    data.subscriptions = [expired, { ...expired, userId: other.id, id: "b" }];
    const good = { ...data.courses[0], origin: "admin", adminCourseId: "admin-a", adminDetailSyncedAt: "2025-03-09T00:00:00Z",
      status: "published", slug: "course-a", id: "course-a" };
    const damaged = { ...good, adminCourseId: "admin-b", slug: "course-b", id: "course-b", catalogueLessonCount: 5, sections: [{ lessons: null }] };
    data.courses = [good, damaged];
    data.studyRecords = [{ id: "record", userId: user.id, courseId: good.id, accessContext: "entitled", totalSeconds: 47 }];
    data.entitlements = [{ id:"grant", userId:user.id, state:"active", scope:"course", scopeId:good.id, courseId:good.id, validTo:"2099-01-01T00:00:00Z" }];
    await writeProductData(data);
    process.env.PORTAL_COURSE_SOURCE = "admin";
    process.env.ADMIN_PORTAL_BASE_URL = "https://projection.invalid";
    process.env.ADMIN_PORTAL_API_TOKEN = "fixture";
    const before = await readProductData();
    const response = await GET();
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).subscriptions.map((s: { id:string; state:string }) => [s.id, s.state]), [["a", "expired"]]);
    const overview = await store.getLearningOverview(user.id);
    assert.deepEqual(overview.courses.map(c => c.courseId), [good.id]);
    assert.deepEqual(overview.subscriptions.map(s => s.id), ["a"]);
    assert.deepEqual((await store.getSubscriptionOverview(other.id)).subscriptions.map(s => s.id), ["b"]);
    assert.deepEqual(await readProductData(), before);
    data.courses = [good];
    await writeProductData(data);
    assert.deepEqual(await store.getLearningOverview(user.id), overview);
  } finally { await restore(); }
});

test("many-course dashboard preserves history order, visibility and the first matching grant", async () => {
  const { restore } = await isolate("lg-dashboard-index-");
  try {
    process.env.PORTAL_COURSE_SOURCE = "store";
    const store = await import("@/services/productStore");
    const { id: userId } = await verifiedUser(store, "many-courses@example.test");
    const data = await readProductData();
    const ids = Array.from({ length: 100 }, (_, i) => `course-${i}`);
    const lesson = { id: "shared-lesson", title: "Reading", durationMinutes: 5, body: "Read", contents: [] };
    data.courses = ids.map(id => ({
      ...data.courses[0], id, slug: id, title: id, status: "published", category: "Science",
      defaultContentLanguage: "en-GB", sections: [{ id: "one", lessons: [lesson] }],
    }));
    data.courses[3].adminHidden = true;
    data.courses.unshift({ ...data.courses[0], status: "archived", title: "First edition" });
    const at = "2025-01-01T00:00:00Z";
    const recorded = ids.slice(0, 97).reverse();
    data.studyRecords = recorded.map(courseId => ({
      id: `record-${courseId}`, userId, courseId, accessContext: "entitled", totalSeconds: 42, startedAt: at,
      selectedModeByLanguage: { "en-GB": "video", "zh-CN": "text" },
    }));
    data.studyRecords.push({ ...data.studyRecords[0], id: "duplicate", totalSeconds: 999 });
    const event = (id: string, courseId: string, accessContext = "entitled") => ({
      id, userId, courseId, accessContext, lessonId: lesson.id, createdAt: at, event: "open", seconds: 3,
    });
    data.studyEvents = [
      event("early-preview", ids[97], "preview"), event("preview-only", ids[98], "preview"),
      event("first-open", ids[99]), event("second-open", ids[97]),
      { ...event("video", ids[5]), learningMode: "video" }, event("preview", ids[5], "preview"),
      { ...event("other", ids[5]), userId: "other" }, { ...event("text", ids[5]), learningMode: "text" },
    ];
    data.entitlements = ids.map((scopeId, i) => ({
      id: `grant-${i}`, userId, courseId: i === 1 ? "old-id" : scopeId, scope: "course", scopeId,
      state: i === 4 ? "revoked" : "active", validTo: "2099-01-01T00:00:00Z",
    }));
    delete data.entitlements[2].scope;
    delete data.entitlements[2].scopeId;
    await writeProductData(data);
    const { overview, cardEvents, cardRecords, courses } = await store.getLearningDashboard(userId, "zh-CN");
    assert.deepEqual(courses.map(course => course.id), ids);
    assert.deepEqual(overview.courses.map(card => card.courseId), [...recorded, ids[99], ids[97]]);
    assert.equal(overview.courses[0].id, `record-${recorded[0]}`);
    assert.equal(overview.courses[0].preferredMode, "video"); // falls back to the English track
    const first = overview.courses.find(card => card.courseId === ids[0]);
    assert.equal(first?.courseTitle, "First edition");
    assert.equal(first?.entitlement?.id, "grant-0");
    assert.deepEqual(overview.entitlements.map(grant => grant.id), ids.flatMap((_, i) => i === 4 ? [] : [`grant-${i}`]));
    assert.equal(cardRecords.has(ids[1]), true);
    assert.equal(overview.courses.find(card => card.courseId === ids[2])?.entitlement?.id, "grant-2");
    assert.equal(cardRecords.has(ids[4]), false);
    assert.equal(cardRecords.get(ids[5])?.totalSeconds, 6);
    assert.equal(cardRecords.get(ids[5])?.currentMode, "text");
    assert.deepEqual(cardEvents.get(ids[5])?.map(item => item.id), ["video", "text"]);
    data.entitlements.unshift({ ...data.entitlements[2], id: "global", courseId: "*" });
    await writeProductData(data);
    const all = await store.getLearningOverview(userId);
    assert.equal(all.courses.find(card => card.courseId === ids[4])?.entitlement?.id, "global");
    data.entitlements.unshift({ ...data.entitlements[0], id: "category", scope: "category", scopeId: "Science", courseId: "*" });
    await writeProductData(data);
    process.env.PORTAL_COURSE_SOURCE = "admin";
    const mixed = await store.getLearningOverview(userId);
    assert.equal(mixed.courses.some(card => card.courseId === ids[0]), false); // ambiguous in Admin mode
    assert.equal(mixed.courses.find(card => card.courseId === ids[1])?.entitlement?.id, "category");
  } finally { await restore(); }
});
