import test from "node:test";
import assert from "node:assert/strict";
import type { ProductCourse } from "@/contracts/product";
import { reportingCourseReference } from "@/modules/reporting/courseReference";
import { validCourseReference, stableCourseId, type ReportingEvent } from "@/modules/reporting/events";

const course = (hidden = false, status = "published") => ({
  id: "course", adminCourseId: "admin-course", status, adminHidden: hidden,
  sections: [{ lessons: [{ id: "first", isPublic: true }, { id: "second", isPublic: false }] }],
}) as unknown as ProductCourse;
const event = (lessonId: string): ReportingEvent => ({
  id: "event", visitorId: "visitor", type: "lesson", courseId: "course", lessonId,
});

test("reporting verifies public previews and current enrollment independently", async () => {
  let visible: ProductCourse | null = course();
  let enrolled: ProductCourse | null = course(true);
  let permitted = false, enrolledReads = 0;
  const readers = {
    publicCourse: async () => visible,
    entitled: async (user: string) => permitted && user === "learner",
    enrolledCourse: async () => { enrolledReads++; return enrolled; },
  };
  assert.equal(validCourseReference(event("first"), await reportingCourseReference(event("first"), undefined, readers)), true);
  assert.equal(await reportingCourseReference(event("second"), "outsider", readers), null);
  visible = null; // Cold or hidden public catalogue.
  assert.equal(await reportingCourseReference(event("first"), "outsider", readers), null);
  assert.equal(enrolledReads, 0);
  permitted = true;
  const result = await reportingCourseReference(event("second"), "learner", readers);
  assert.equal(validCourseReference(event("second"), result), true);
  assert.equal(stableCourseId(result!), "admin-course");
  enrolled = course(true, "archived");
  assert.equal(validCourseReference(event("second"), await reportingCourseReference(event("second"), "learner", readers)), false);
  enrolled = null;
  assert.equal(await reportingCourseReference(event("first"), "learner", readers), null);
  visible = course();
  assert.equal(validCourseReference(event("first"), await reportingCourseReference(event("first"), undefined, readers)), true);
});
