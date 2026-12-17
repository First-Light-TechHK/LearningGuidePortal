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
