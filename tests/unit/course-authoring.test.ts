import assert from "node:assert/strict";
import { test } from "node:test";
import { applyCourseDraft, AuthoringError } from "../../services/courseAuthoring";
import type { ProductCourse } from "../../services/productStore";
const course: ProductCourse = { id: "c1", slug: "same-slug", title: "Original", description: "", status: "draft", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", sections: [{ id: "s1", title: "One", lessons: [{ id: "l1", title: "Lesson", body: "Text", durationMinutes: 20, isPublic: false }] }] };
const input = () => ({ title: "Updated", description: "Updated description", expectedUpdatedAt: course.updatedAt, sections: structuredClone(course.sections) });
test("summary trims, clears, preserves legacy omissions and rejects invalid values", () => {
  const existing = structuredClone(course);
  existing.sections[0].lessons[0].summary = "Existing introduction";
  assert.equal(applyCourseDraft(existing, input()).sections[0].lessons[0].summary, "Existing introduction");
  for (const [value, expected] of [[" New introduction ", "New introduction"], ["", ""]]) {
    const draft = input();
    draft.sections[0].lessons[0].summary = value;
    assert.equal(applyCourseDraft(existing, draft).sections[0].lessons[0].summary, expected);
  }
  for (const value of ["x".repeat(501), null, 123]) {
    const draft = input();
    Object.assign(draft.sections[0].lessons[0], { summary: value });
    assert.throws(() => applyCourseDraft(existing, draft), AuthoringError);
  }
});
test("authoring edits and reorders without changing existing course/lesson IDs", () => {
  const draft = input();
  draft.sections.unshift({ id: "new-section", title: "Two", lessons: draft.sections[0].lessons.splice(0) });
  const result = applyCourseDraft(course, draft);
  assert.equal(result.id, course.id); assert.equal(result.slug, course.slug);
  assert.equal(result.sections[0].lessons[0].id, "l1");
  assert.match(result.sections[0].id, /^section_/);
  assert.equal(course.title, "Original");
  assert.notEqual(result.updatedAt, course.updatedAt);
});
test("published and stale edits are rejected", () => {
  assert.throws(() => applyCourseDraft({ ...course, status: "published" }, input()), (e: unknown) => e instanceof AuthoringError && e.code === "published");
  assert.throws(() => applyCourseDraft(course, { ...input(), expectedUpdatedAt: "old" }), (e: unknown) => e instanceof AuthoringError && e.code === "conflict");
});
test("rejects deleted, duplicate and foreign IDs, invalid durations and multiple public lessons", () => {
  for (const mutate of [
    (d: ReturnType<typeof input>) => { d.sections = []; },
    (d: ReturnType<typeof input>) => { d.sections[0].lessons.push(d.sections[0].lessons[0]); },
    (d: ReturnType<typeof input>) => { d.sections[0].id = "foreign"; },
    (d: ReturnType<typeof input>) => { d.sections[0].lessons[0].durationMinutes = NaN; },
    (d: ReturnType<typeof input>) => { d.sections[0].lessons[0].isPublic = true; d.sections[0].lessons.push({ ...d.sections[0].lessons[0], id: "new-second" }); },
  ]) { const draft = input(); mutate(draft); assert.throws(() => applyCourseDraft(course, draft), AuthoringError); }
});

test("legacy moves preserve the stored rich lesson for every accepted spelling of its ID", () => {
  const existing = structuredClone(course);
  const original = existing.sections[0].lessons[0];
  original.summary = "Keep this summary";
  original.contents = [{ id: "point", type: "text", mode: "lecture", title: "Part one", html: "<p>Rich content</p>", nodes: [] }];
  const draft = input();
  const moved = draft.sections[0].lessons.splice(0)[0];
  moved.id = " l1 ";
  moved.body = "Legacy placeholder";
  draft.sections.push({ id: "new-two", title: "Two", lessons: [moved] });
  const result = applyCourseDraft(existing, draft);
  const saved = result.sections[1].lessons[0];
  assert.equal(saved.id, "l1");
  assert.deepEqual(saved.contents, original.contents);
  assert.equal(saved.summary, original.summary);
  assert.match(saved.body, /Rich content/);
  assert.deepEqual(result.archivedSections, []);
  draft.sections[0].lessons.push({ ...moved, id: "l1" });
  assert.throws(() => applyCourseDraft(existing, draft), AuthoringError);
});

test("bulk removal needs explicit consent for every missing lesson and archives in course order", () => {
  const existing = structuredClone(course);
  existing.sections[0].lessons = Array.from({ length: 1000 }, (_, i) => ({ ...course.sections[0].lessons[0], id: "lesson-" + i }));
  const draft = input();
  draft.sections[0].lessons = [existing.sections[0].lessons[499]];
  const removed = existing.sections[0].lessons.filter((_, i) => i !== 499);
  const removedLessonIds = removed.map(lesson => lesson.id).reverse();
  const changed = applyCourseDraft(existing, { ...draft, removedLessonIds });
  assert.deepEqual(changed.archivedSections?.[0].lessons, removed);
  assert.deepEqual(changed.sections[0].lessons.map(l => l.id), ["lesson-499"]);
  for (const ids of [removedLessonIds.slice(1), [...removedLessonIds, "lesson-499"], ["foreign"]]) {
    assert.throws(() => applyCourseDraft(existing, { ...draft, removedLessonIds: ids }), AuthoringError);
  }
});
