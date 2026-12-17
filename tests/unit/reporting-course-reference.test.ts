import test from "node:test";
import assert from "node:assert/strict";
import type { ProductCourse } from "@/contracts/product";
import { reportingCourseReference } from "@/modules/reporting/courseReference";
import { type ReportingEvent } from "@/modules/reporting/events";

const course = (hidden = false, status = "published") => ({
  id: "course", adminCourseId: "admin-course", status, adminHidden: hidden,
  sections: [{ lessons: [{ id: "first", isPublic: true }, { id: "second", isPublic: false }] }],
}) as unknown as ProductCourse;
const event = (lessonId: string): ReportingEvent => ({
  id: "event", visitorId: "visitor", type: "lesson", courseId: "course", lessonId,
});

test("reporting uses one current publication and separates invalid, restricted and unavailable references", async () => {
  const resolve = (lesson: string, course: ProductCourse, entitled = false) =>
    reportingCourseReference(event(lesson), async () => ({ status: "available", course, entitled }));
  assert.deepEqual(await resolve("first", course()), { status: 200, courseId: "admin-course" });
  assert.equal((await resolve("second", course())).status, 403);
  assert.equal((await resolve("unknown", course(), true)).status, 400);
  assert.equal((await resolve("first", course(true))).status, 400);
  assert.deepEqual(await resolve("second", course(true), true), { status: 200, courseId: "admin-course" });
  assert.equal((await resolve("second", course(true, "archived"), true)).status, 400);
  assert.equal((await reportingCourseReference(event("first"), async () => ({ status: "missing" }))).status, 400);
  let reads = 0;
  assert.equal((await reportingCourseReference(event("first"), async () => {
    reads++;
    return { status: "unavailable" };
  })).status, 503);
  assert.equal(reads, 1);
});
