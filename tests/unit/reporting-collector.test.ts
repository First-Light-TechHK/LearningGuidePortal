import test from "node:test";
import assert from "node:assert/strict";
import { GET, POST } from "@/app/api/reporting/events/route";

test("collector stays off until approved and rejects requests without consent or same origin", async () => {
  const enabled = process.env.REPORTING_ANALYTICS_APPROVED, date = process.env.REPORTING_ANALYTICS_START_DATE;
  const request = (cookie = "", origin = "https://site.example") => new Request("https://site.example/api/reporting/events", { method: "POST", headers: { host: "site.example", origin, cookie, "user-agent": "Browser/1.0" }, body: "{}" });
  try {
    delete process.env.REPORTING_ANALYTICS_APPROVED;
    assert.deepEqual(await (await GET(new Request("https://site.example/api/reporting/events"))).json(), { enabled: false });
    assert.equal((await POST(request())).status, 503);
    process.env.REPORTING_ANALYTICS_APPROVED = "true";
    process.env.REPORTING_ANALYTICS_START_DATE = "2026-12-01";
    assert.deepEqual(await (await GET(new Request("https://site.example/api/reporting/events"))).json(), { enabled: true });
    assert.equal((await POST(request())).status, 403);
    assert.equal((await POST(request("lg_analytics_consent=optional", "https://evil.example"))).status, 403);
  } finally {
    if (enabled === undefined) delete process.env.REPORTING_ANALYTICS_APPROVED; else process.env.REPORTING_ANALYTICS_APPROVED = enabled;
    if (date === undefined) delete process.env.REPORTING_ANALYTICS_START_DATE; else process.env.REPORTING_ANALYTICS_START_DATE = date;
  }
});
