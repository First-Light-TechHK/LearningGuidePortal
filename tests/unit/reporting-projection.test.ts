import assert from "node:assert/strict";
import { test } from "node:test";
import { legacyFacts, mergeReportFacts } from "@/modules/reporting/projection";

test("a legacy snapshot cannot pass unselected account fields or invent missing data", () => {
  const minimal = { version: 1, users: [{ id: "one", nickname: "private", createdAt: null }], courses: [], sessions: [] };
  assert.deepEqual(legacyFacts("users", minimal, false), [{ id: "one", createdAt: null }]);
  assert.throws(() => legacyFacts("orders", minimal, false), /Missing report/);
  assert.deepEqual(legacyFacts("orders", minimal, true), []);
  assert.throws(() => legacyFacts("users", { ...minimal, users: [null] }, false), /Invalid report/);
  assert.throws(() => legacyFacts("courses", { ...minimal, sessions: null }, false), /Incomplete/);
});

test("object and SQL sources have the same first-match overlay and duplicate conflict semantics", () => {
  const original = [{ id: "a", value: 1 }, { id: "a", value: 2 }];
  const overlays = [{ id: "a", value: 3 }, { id: "b", value: 4 }, { id: "b", value: 5 }]
    .map(fact => ({ overlay: true, fact }));
  const expected = [{ id: "a", value: 3 }, { id: "a", value: 2 }, { id: "b", value: 5 }];
  assert.deepEqual(mergeReportFacts(original, overlays), expected);
  assert.deepEqual(mergeReportFacts([], [...original.map(fact => ({ overlay: false, fact })), ...overlays]), expected);
  assert.equal(original[0].value, 1);
  assert.deepEqual(mergeReportFacts([], [{ overlay: null, fact: null }]), []);
  assert.throws(() => mergeReportFacts([], [{ overlay: false, fact: null }]), /Invalid/);
  assert.throws(() => mergeReportFacts([], [...overlays, { overlay: false, fact: original[0] }]), /after overlay/);
});
