import assert from "node:assert/strict";
import { test } from "node:test";
import { countryOptions } from "../../lib/settingsCountries";
import { getMessages } from "../../lib/i18n/messages";

test("localized country choices preserve profile values and custom entries", () => {
  const values = ["United Kingdom", "China", "Hong Kong SAR", "Custom"];
  const options = countryOptions(values, "zh-CN");
  assert.deepEqual(options.map(item => item.value), values);
  assert.deepEqual(options.map(item => item.label), ["英国", "中国", "中国香港特别行政区", "Custom"]);
  assert.deepEqual(countryOptions(values, "en-GB").map(item => item.label), values);
});

test("Chinese learning navigation and help use the same learner-facing term", () => {
  const copy = getMessages("zh-CN");
  assert.equal(copy.learning.title, copy.readingNavigation.myLearning);
  assert.doesNotMatch(JSON.stringify(copy.helpPage), /My Learning/);
  assert.doesNotMatch(JSON.stringify(copy.helpCentre), /My Learning/);
});
