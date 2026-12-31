import assert from "node:assert/strict";
import test from "node:test";
import { portalRoute, type Job } from "../../scripts/portal-routes";
import { adminHosts } from "../../services/adminHost";
import { handle } from "../../scripts/portal-worker";

const base = "http://127.0.0.1:38586";
function makeJob(path: string, method = "GET"): Job {
  const headers = { host: "portal.example.test", ...method === "POST" ? { "content-length": "2" } : {} };
  const route = portalRoute(method, path, headers);
  assert.ok(route);
  return { id: 1, route, method, url: base + path, headers };
}

test("the API dispatcher keeps Next redirects, room actions, and streams on the original server", () => {
  for (const path of ["/", "/api/my-learning/", "/api/portal/courses", "/api/portal/courses/a/b",
    "/api/portal/courses/..", "/api/portal/courses/a%2fb", "/api/study-groups?view=reminders",
    "/api/my-learning#x", "/api/study-groups?view=something-else"]) {
    assert.equal(portalRoute("GET", path, {}), undefined);
  }
  assert.deepEqual(portalRoute("GET", "/api/portal/courses/new-1?locale=zh-CN", {}), { slug: "new-1" });
  assert.equal(portalRoute("POST", "/api/study-groups", {}), undefined);
  assert.equal(portalRoute("GET", "/api/my-learning", { rsc: "1" }), undefined);
  assert.equal(portalRoute("POST", "/api/study/bookmarks", { "transfer-encoding": "chunked" }), undefined);
  assert.equal(portalRoute("POST", "/api/study/bookmarks", { "content-length": "65537" }), undefined);
});

const mePath = "/api/auth/me";

test("the session worker keeps guest reads private and leaves device writes on Next", async () => {
  for (const path of [mePath, mePath + "?refresh=1"]) {
    const guest = await handle(makeJob(path));
    assert.equal(guest.status, 200);
    assert.deepEqual(await guest.json(), { ok: true, user: null });
    assert.match(guest.headers.get("cache-control") ?? "", /\bprivate\b/i);
    assert.match(guest.headers.get("cache-control") ?? "", /\bno-store\b/i);
    assert.match(guest.headers.get("vary") ?? "", /\bcookie\b/i);
    for (const name of ["set-cookie", "x-avatar-version", "x-avatar-cleanup"]) {
      assert.equal(guest.headers.has(name), false);
    }
  }
  for (const method of ["HEAD", "OPTIONS", "POST", "PATCH", "DELETE"]) {
    assert.equal(portalRoute(method, mePath, {}), undefined);
  }
  assert.equal(portalRoute("PATCH", mePath, { "content-length": "64" }), undefined);
  assert.equal(portalRoute("GET", mePath, { "content-length": "1" }), undefined);
  assert.equal(portalRoute("GET", mePath, { rsc: "1" }), undefined);
  for (const path of [mePath + "/", mePath + "/device", "/api/auth/%6de", "/api/auth/login"]) {
    assert.equal(portalRoute("GET", path, {}), undefined);
  }
});

const overviewPath = "/api/my-learning/overview";

test("only exact, bodyless overview GETs use the API workers", () => {
  for (const suffix of ["", "?locale=en-GB", "?locale=zh-CN"]) {
    assert.ok(portalRoute("GET", overviewPath + suffix, {}));
  }
  for (const suffix of ["/", "/extra", ".json", "#fragment"]) {
    assert.equal(portalRoute("GET", overviewPath + suffix, {}), undefined);
  }
  assert.equal(portalRoute("GET", "/api/my-learning/%6fverview", {}), undefined);
  for (const method of ["HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"]) {
    assert.equal(portalRoute(method, overviewPath, {}), undefined);
  }
  for (const headers of [{ "content-length": "1" }, { "transfer-encoding": "chunked" }, { "content-encoding": "gzip" },
    { expect: "100-continue" }, { rsc: "1" }, { "next-action": "action" }, { upgrade: "websocket" }]) {
    assert.equal(portalRoute("GET", overviewPath + "?locale=en-GB", headers), undefined);
  }
});

test("direct handlers enforce the same admin host decision before login or data lookup", async () => {
  for (const path of [mePath, "/api/my-learning", overviewPath + "?locale=zh-CN", "/api/portal/courses/a",
    "/api/study-groups?view=mine", "/api/study/bookmarks"]) {
    const job = makeJob(path);
    job.headers["x-forwarded-host"] = adminHosts()[0];
    const response = await handle(job);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), "/en-GB/backoffice");
  }
});
test("no ambient cookie store, invalid locale and unauthenticated requests retain their contract", async () => {
  const mine = await handle(makeJob("/api/my-learning"));
  assert.equal(mine.status, 401);
  assert.equal((await mine.json()).ok, false);
  // Even an invalid locale must not bypass the sign-in check.
  for (const suffix of ["?locale=zh-CN", "?locale=fr"]) {
    const guest = await handle(makeJob(overviewPath + suffix));
    assert.equal(guest.status, 401);
    assert.equal((await guest.json()).ok, false);
  }
  const detail = await handle(makeJob("/api/portal/courses/a?locale=fr"));
  assert.equal(detail.status, 400);
  assert.equal((await detail.json()).code, "invalid_locale");
  const groups = await handle(makeJob("/api/study-groups?view=mine"));
  assert.equal(groups.status, 401);
  const save = await handle({ ...makeJob("/api/study/bookmarks", "POST"), body: Buffer.from("{}") });
  assert.equal(save.status, 401);
  assert.equal((await save.json()).error, "unauthenticated");
});

const inboxPath = "/api/my-learning/notifications";
const readPath = inboxPath + "/read";

test("bounded inbox and read requests use workers, ambiguous bodies and analytics stay on Next", () => {
  assert.ok(portalRoute("GET", inboxPath + "?filter=unread&limit=1&locale=zh-CN", {}));
  const length = { "content-length": "65536" };
  assert.ok(portalRoute("POST", readPath, length));
  for (const method of ["GET", "POST", "PATCH", "HEAD", "OPTIONS"]) {
    assert.equal(portalRoute(method, inboxPath + "/analytics", length), undefined);
  }
  for (const path of [readPath + "/", inboxPath + "/%72ead", inboxPath, "/api/internal/notifications/run"]) {
    assert.equal(portalRoute("POST", path, length), undefined);
  }
  assert.equal(portalRoute("GET", inboxPath, length), undefined);
  assert.equal(portalRoute("GET", readPath, {}), undefined);
  for (const value of [undefined, "0", "65537", "1.2", "2e3", "1, 2"]) {
    assert.equal(portalRoute("POST", readPath, { "content-length": value }), undefined);
  }
  for (const headers of [{ "transfer-encoding": "chunked" }, { "content-encoding": "gzip" },
    { expect: "100-continue" }, { rsc: "1" }, { "next-action": "action" }, { upgrade: "websocket" }]) {
    assert.equal(portalRoute("POST", readPath, { ...length, ...headers }), undefined);
  }
});

test("worker inbox and read enforce host, session and origin before accepting an update", async () => {
  const get = makeJob(inboxPath);
  const post = { ...makeJob(readPath, "POST"), body: Buffer.from("{}") };
  for (const job of [get, post]) {
    const redirected = await handle({ ...job, headers: { ...job.headers, "x-forwarded-host": adminHosts()[0] } });
    assert.equal(redirected.status, 307);
    assert.equal(redirected.headers.get("location"), "/en-GB/backoffice");
  }
  assert.equal((await handle(get)).status, 401);
  assert.equal((await handle(post)).status, 403);
  const foreign = await handle({ ...post, headers: { ...post.headers, origin: "https://other.example.test" } });
  assert.equal(foreign.status, 403);
  const own = await handle({ ...post, headers: { ...post.headers, origin: "https://portal.example.test" } });
  assert.equal(own.status, 401);
  assert.equal((await own.json()).ok, false);
});
