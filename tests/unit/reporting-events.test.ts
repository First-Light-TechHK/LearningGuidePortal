import test from "node:test";
import assert from "node:assert/strict";
import { parseEvent, analyticsConfigured, validCourseReference, stableCourseId } from "@/modules/reporting/events";
const id = "f46f72f6-ae66-40b0-9741-b81f116fb908";

test("accepts pseudonymous site and canonical course or lesson events", () => {
  assert.deepEqual(parseEvent({ id, visitorId: id, type: "visit" }), { id, visitorId: id, type: "visit", courseId: null, lessonId: null });
  assert.equal(parseEvent({ id, visitorId: id, type: "course", courseId: "course-1" }).courseId, "course-1");
  assert.equal(parseEvent({ id, visitorId: id, type: "lesson", courseId: "course-1", lessonId: "lesson-1" }).lessonId, "lesson-1");
});

test("rejects missing parent, extra data and invalid pseudonyms", () => {
  assert.throws(() => parseEvent({ id, visitorId: id, type: "lesson", lessonId: "lesson-1" }));
  assert.throws(() => parseEvent({ id, visitorId: id, type: "visit", email: "secret@example.com" }));
  assert.throws(() => parseEvent({ id, visitorId: "bad", type: "visit" }));
  assert.throws(() => parseEvent({ id, visitorId: id, type: "visit", studentId: "forged" }));
});

test("analytics stays disabled without explicit approval and coverage date", () => {
  assert.equal(analyticsConfigured({}), false);
  assert.equal(analyticsConfigured({ REPORTING_ANALYTICS_APPROVED: "true" }), false);
  assert.equal(analyticsConfigured({ REPORTING_ANALYTICS_APPROVED: "true", REPORTING_ANALYTICS_START_DATE: "2026-12-01" }), true);
});

test("course event references require a published canonical parent and its own lesson", () => {
  const event = parseEvent({ id, visitorId: id, type: "lesson", courseId: "course-1", lessonId: "lesson-1" });
  const course = { id: "course-1", status: "published", sections: [{ lessons: [{ id: "lesson-1" }] }] };
  assert.equal(validCourseReference(event, course), true);
  assert.equal(validCourseReference(event, { ...course, status: "archived" }), false);
  assert.equal(validCourseReference(event, { ...course, sections: [] }), false);
});


test("slug and persisted IDs resolve to the same stable Admin course identifier", () => {
  const course = { id: "portal-1", slug: "course-slug", adminCourseId: "admin-uuid", status: "published", sections: [{ lessons: [{ id: "lesson-1" }] }] };
  const event = parseEvent({ id, visitorId: id, type: "lesson", courseId: "course-slug", lessonId: "lesson-1" });
  assert.equal(validCourseReference(event, course), true);
  assert.equal(stableCourseId(course), "admin-uuid");
  assert.equal(stableCourseId({ ...course, adminCourseId: undefined }), "portal-1");
  assert.equal(validCourseReference({ ...event, courseId: "different" }, course), false);
});
