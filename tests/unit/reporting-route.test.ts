import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "@/app/api/integration/reporting/students/route";

test("report integration rejects missing token and never substitutes local seed data", async () => {
  const oldToken = process.env.PORTAL_STUDENTS_TOKEN;
  const oldStorage = process.env.STORAGE_BACKEND;
  process.env.PORTAL_STUDENTS_TOKEN = "test-reporting-token";
  process.env.STORAGE_BACKEND = "local";
  try {
    const request = (token?: string, period = "7") => new Request(`http://localhost/api/integration/reporting/students?period=${period}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    assert.equal((await GET(request())).status, 401);
    assert.equal((await GET(request("test-reporting-token", "2"))).status, 400);
    assert.equal((await GET(request("test-reporting-token"))).status, 503);
  } finally {
    if (oldToken === undefined) delete process.env.PORTAL_STUDENTS_TOKEN; else process.env.PORTAL_STUDENTS_TOKEN = oldToken;
    if (oldStorage === undefined) delete process.env.STORAGE_BACKEND; else process.env.STORAGE_BACKEND = oldStorage;
  }
});
