import assert from "node:assert/strict";
import { test } from "node:test";
import { countryOptions, matchesCountryOption, normaliseCountryRegion } from "../../lib/settingsCountries";
import { getMessages } from "../../lib/i18n/messages";

test("both settings locales offer all 249 assigned ISO country and region codes", () => {
  const english = countryOptions("en-GB");
  const chinese = countryOptions("zh-CN");
  const codes = english.map(option => option.value);
  assert.equal(codes.length, 249);
  assert.equal(new Set(codes).size, 249);
  assert.ok(codes.every(code => /^[A-Z]{2}$/.test(code)));
  assert.deepEqual(chinese.map(option => option.value).sort(), [...codes].sort());
  for (const [code, en, zh] of [["BR", "Brazil", "巴西"], ["GB", "United Kingdom", "英国"], ["JP", "Japan", "日本"]]) {
    assert.equal(english.find(option => option.value === code)?.label, en);
    assert.equal(chinese.find(option => option.value === code)?.label, zh);
  }
  assert.equal(getMessages("en-GB").settingsPage.country, "Country/Region");
  assert.equal(getMessages("zh-CN").settingsPage.country, "国家/地区");
});

test("country search matches both localized names, codes and old labels", () => {
  for (const locale of ["en-GB", "zh-CN"] as const) {
    const options = countryOptions(locale);
    const japan = options.find(option => option.value === "JP");
    assert.ok(japan);
    for (const query of ["japan", "日本", " JP "]) assert.equal(matchesCountryOption(query, japan), true);
    assert.equal(matchesCountryOption("Brazil", japan), false);
    assert.equal(matchesCountryOption("Hong Kong SAR", options.find(option => option.value === "HK")), true);
  }
});

test("existing profile values resolve to a standard option or remain available as legacy values", () => {
  for (const [name, code] of [["United Kingdom", "GB"], ["China", "CN"], ["Hong Kong SAR", "HK"], ["德国", "DE"], [" sg ", "SG"]]) {
    assert.equal(normaliseCountryRegion(name), code);
  }
  assert.equal(normaliseCountryRegion(null), "");
  assert.equal(countryOptions("zh-CN", "Hong Kong SAR").length, 249);
  const custom = countryOptions("zh-CN", "Custom");
  assert.equal(custom.length, 250);
  assert.ok(custom.some(option => option.value === "Custom" && option.label === "Custom"));
});

test("Chinese learning navigation and help use the same learner-facing term", () => {
  const copy = getMessages("zh-CN");
  assert.equal(copy.learning.title, copy.readingNavigation.myLearning);
  assert.doesNotMatch(JSON.stringify(copy.helpPage), /My Learning/);
  assert.doesNotMatch(JSON.stringify(copy.helpCentre), /My Learning/);
});
