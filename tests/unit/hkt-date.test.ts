import assert from "node:assert/strict";
import { test } from "node:test";
import { formatOrderDateTime, formatSubscriptionDate, hktDayKey } from "../../lib/hktDate";
import { formatHktDate } from "../../services/notifications/format";

for (const [instant, en, zh] of [
  ["2027-04-13T00:00:00Z", "13 Apr 2027", "2027年4月13日"],
  ["2027-04-13T15:59:59.999Z", "13 Apr 2027", "2027年4月13日"],
  ["2027-04-13T16:00:00Z", "14 Apr 2027", "2027年4月14日"],
  ["2027-04-13T18:00:00Z", "14 Apr 2027", "2027年4月14日"],
  ["2027-04-13T23:59:59Z", "14 Apr 2027", "2027年4月14日"],
  ["2027-08-31T16:00:00Z", "1 Sep 2027", "2027年9月1日"],
  ["2027-12-31T16:00:00Z", "1 Jan 2028", "2028年1月1日"],
  ["2028-02-28T16:00:00Z", "29 Feb 2028", "2028年2月29日"],
  ["2028-02-29T16:00:00Z", "1 Mar 2028", "2028年3月1日"],
  ["2027-04-14T02:00:00+08:00", "14 Apr 2027", "2027年4月14日"],
]) {
  test(`subscription and reminder dates agree in HKT for ${instant}`, () => {
    assert.equal(formatSubscriptionDate("en-GB", instant), en);
    assert.equal(formatSubscriptionDate("zh-CN", instant), zh);
    assert.equal(formatHktDate(instant, "en"), en);
    assert.equal(formatHktDate(instant, "zh"), zh);
  });
}

test("invalid values preserve the existing page and notification fallbacks", () => {
  for (const value of ["", "invalid"]) {
    assert.equal(formatSubscriptionDate("en-GB", value), "Invalid Date");
    assert.equal(formatHktDate(value, "en"), value);
  }
});

for (const [instant, key, en, zh] of [
  ["2026-12-31T00:00:00Z", "2026-12-31", "31 Dec 2026, 08:00", "2026年12月31日 08:00"],
  ["2026-12-31T15:59:59.999Z", "2026-12-31", "31 Dec 2026, 23:59", "2026年12月31日 23:59"],
  ["2026-12-31T16:00:00Z", "2027-01-01", "1 Jan 2027, 00:00", "2027年1月1日 00:00"],
  ["2026-12-31T18:00:00Z", "2027-01-01", "1 Jan 2027, 02:00", "2027年1月1日 02:00"],
  ["2027-01-01T02:00:00+08:00", "2027-01-01", "1 Jan 2027, 02:00", "2027年1月1日 02:00"],
  ["2027-06-30T23:59:59Z", "2027-07-01", "1 Jul 2027, 07:59", "2027年7月1日 07:59"],
  ["2028-02-28T16:01:00Z", "2028-02-29", "29 Feb 2028, 00:01", "2028年2月29日 00:01"],
]) {
  test(`order list, detail, and filter agree at ${instant}`, () => {
    assert.equal(hktDayKey(instant), key);
    assert.equal(formatOrderDateTime("en-GB", instant), en);
    assert.equal(formatOrderDateTime("zh-CN", instant), zh);
  });
}

test("order dates never infer an instant from local time or an invalid calendar day", () => {
  assert.equal(hktDayKey("2027-01-01"), "2027-01-01");
  assert.equal(formatOrderDateTime("en-GB", "2027-01-01"), "1 Jan 2027");
  for (const value of ["", "bad", "2027-02-29T16:00:00Z", "2027-02-29", "2026-12-31T18:00:00"]) {
    assert.equal(hktDayKey(value), "");
    assert.equal(formatOrderDateTime("zh-CN", value), null);
    assert.equal(formatSubscriptionDate("en-GB", value, "N/A"), "N/A");
  }
  assert.equal(formatOrderDateTime("en-GB", null), null);
});
