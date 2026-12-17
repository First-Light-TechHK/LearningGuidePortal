// @ts-nocheck
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLiveClient, runLiveSmoke } from "../../scripts/release/liveSmoke.mjs";
import { formatReleaseMessage } from "../../scripts/release/notify.mjs";
import { isRollbackSha } from "../../scripts/release/rollback.mjs";
import { resolveReleaseEnvironment } from "../../scripts/release/environments.mjs";

const sha = "9b3b85cc74f207c62233d7f255961332d3176bad";

test("smoke transport failures identify the request without leaking URL credentials or payloads", async () => {
  const error = new DOMException("SECRET transport detail", "TimeoutError");
  for (const fetchImpl of [
    async () => { throw error; },
    async () => ({ text: async () => { throw error; } })
  ]) {
    const request = createLiveClient("https://uat.example.test", fetchImpl, { wait: async () => {} });
    await assert.rejects(request("https://user:SECRET@uat.example.test/asset?signature=SECRET#SECRET"), {
      message: "GET https://uat.example.test/asset: request timed out"
    });
  }
  const request = createLiveClient("https://uat.example.test", async () => { throw new Error("SECRET"); });
  await assert.rejects(request("/api/auth/login", { method: "POST", body: "SECRET" }), {
    message: "POST https://uat.example.test/api/auth/login: request failed"
  });
});

test('smoke retries transient GET transport failures but never replays writes or HTTP errors', async () => {
  let reads = 0;
  const get = createLiveClient('https://uat.example.test', async () => {
    if (++reads < 3) throw new TypeError('fetch failed');
    return new Response('{"ready":true}', { status: 200 });
  }, { wait: async () => {} });
  assert.equal((await get('/api/health')).body.ready, true);
  assert.equal(reads, 3);
  let writes = 0;
  const post = createLiveClient('https://uat.example.test', async () => {
    writes++; throw new TypeError('fetch failed');
  }, { wait: async () => assert.fail('Writes must not be retried') });
  await assert.rejects(post('/api/auth/register', { method: 'POST' }), /request failed/);
  assert.equal(writes, 1);
  let errors = 0;
  const unavailable = createLiveClient('https://uat.example.test', async () => {
    errors++; return new Response('Unavailable', { status: 503 });
  }, { wait: async () => assert.fail('HTTP errors must remain visible') });
  assert.equal((await unavailable('/api/health')).status, 503);
  assert.equal(errors, 1);
});

function json(status, body, headers = {}) {
  return {
    status,
    body,
    text: JSON.stringify(body),
    headers: { get: (name) => headers[name.toLowerCase()] || null }
  };
}

function html(status, text = "<html><body>Learning Guide</body></html>", extra = {}) {
  return { status, body: null, text, headers: { get: (name) => extra[name.toLowerCase()] || null } };
}

function stub(overrides = {}) {
  return async (path, options = {}) => {
    if (overrides[path]) return overrides[path](options);
    if (path === "/api/health") return json(200, { ok: true, ready: true, environment: "SIT", version: sha, checks: { database: true, paymentMigration: true, storage: true }, missing: [] });
    if (path === "/api/health/config") return json(200, { ready: true, missing: [], storage: "postgresql+s3", payment: { mode: "stripe" } });
    if (path === "/api/portal/courses") return json(200, { ok: true, courses: [{ slug: "epicureanism", status: "published" }] });
    if (path === "/api/portal/courses/epicureanism") return json(200, { ok: true, page: { pageState: "available", syllabus: [{ access: "previewable" }], identity: { title: "Epicureanism" } } });
    if (path === "/en-GB/portal/courses/epicureanism") return html(200, "<html><body><main><h1>Epicureanism</h1><img src=\"https://cdn.example.test/cover.jpg\"></main></body></html>");
    if (path === "/en-GB/portal/courses/epicureanism/public-lesson") return html(307, "", { location: "/en-GB/portal/sign-in?returnTo=lesson" });
    if (path === "https://cdn.example.test/cover.jpg") return html(200, "", { "content-type": "image/jpeg" });
    if (path === "/api/portal/plans") return json(200, { ok: true, plans: [{ id: "everything-pc-6" }] });
    if (path === "/api/my-learning") return json(401, { ok: false });
    if (path === "/api/study/events") return json(401, { ok: false });
    if (path === "/api/purchase/checkout") return json(401, { ok: false });
    if (path === "/api/trial") return json(401, { ok: false });
    if (path === "/api/subscription/portal") return json(401, { ok: false });
    if (path === "/api/payment/webhook") return json(400, { ok: false, code: "invalid_signature" });
    if (path === "/api/backoffice/orders") return json(403, { ok: false });
    if (path === "/api/backoffice/courses") return json(403, { ok: false });
    if (path === "/api/ai-tutor") return json(options.headers?.origin === "https://sit.example.test" ? 401 : 403, { ok: false });
    if (path === "/api/auth/check-email") return json(200, { ok: true, data: {} });
    if (path === "/api/auth/register") return json(200, { ok: true, data: { verificationRequired: true } });
    if (path === "/api/auth/login") return json(401, { ok: false });
    if (path === "/api/auth/resend-verification") return json(200, { ok: true, data: { accepted: true } });
    if (path === "/api/auth/password-reset/request") return json(200, { ok: true, accepted: true, retryAfter: 60 });
    if (path.startsWith("/api/auth/google")) return html(307, "", { location: "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=test&redirect_uri=https%3A%2F%2Fsit.example.test%2Fapi%2Fauth%2Fgoogle%2Fcallback" });
    if (path.startsWith("https://accounts.google.com/o/oauth2/v2/auth")) return { ...html(200, "Sign in"), url: "https://accounts.google.com/v3/signin/identifier" };
    if (path.startsWith("/api/auth/wechat")) return html(307, "", { location: "https://open.weixin.qq.com/connect/qrconnect?appid=test&state=test&redirect_uri=https%3A%2F%2Fsit.example.test%2Fapi%2Fauth%2Fwechat%2Fcallback" });
    if (path === "/en-GB/backoffice") return html(404, "not found");
    return html(200);
  };
}

test("live smoke accepts a healthy SIT origin, registers, and does not pay", async () => {
  const seen = [];
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true,
    testEmail: "tester@example.test"
  }, async (path, options = {}) => {
    seen.push(`${options.method || "GET"} ${path}`);
    return stub()(path, options);
  });
  assert.equal(result.ok, true, result.failures.join("; "));
  assert.deepEqual(result.catalogue, ["epicureanism"]);
  assert.equal(seen.some((item) => item.includes("POST /api/auth/register")), true);
  assert.equal(seen.some((item) => item === "POST /api/purchase/checkout"), true);
  assert.equal(seen.some((item) => item === "POST /api/payment/webhook"), true);
  assert.equal(seen.some((item) => item === "GET https://cdn.example.test/cover.jpg"), true);
});

test("live smoke checks tutor origin and anonymous authentication separately", async () => {
  const origins = [];
  const result = await runLiveSmoke({ origin: "https://sit.example.test", appEnv: "SIT", checkMail: false }, async (path, options = {}) => {
    if (path === "/api/ai-tutor") origins.push(options.headers?.origin);
    return stub()(path, options);
  });
  assert.equal(result.ok, true, result.failures.join("; "));
  assert.deepEqual(origins, [undefined, "https://example.invalid", "https://sit.example.test"]);
});

test("live smoke fails SIT when LIVE_TEST_EMAIL is missing", async () => {
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true
  }, stub());
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((item) => item.startsWith("registration:")));
});

test("course smoke is independent of mail and never mistakes a sign-in page for lesson acceptance", async () => {
  const seen = [];
  const result = await runLiveSmoke({ origin: "https://sit.example.test", appEnv: "SIT", checkMail: false }, async (path, options) => {
    seen.push(path);
    if (path.endsWith('/public-lesson')) return html(200, '<main><h1>Sign in</h1></main>');
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some(item => item.startsWith('public-lesson.access')));
  assert.equal(seen.includes('/api/auth/register'), false);
});

test("course smoke requires sign-in for a public preview and 404 when the curriculum offers none", async () => {
  for (const [access, status, expected] of [["locked", 404, true], ["locked", 200, false], ["previewable", 404, false]] as const) {
    const result = await runLiveSmoke({ origin: "https://sit.example.test", appEnv: "SIT", checkMail: false }, stub({
      "/api/portal/courses/epicureanism": () => json(200, { page: { pageState: "available", syllabus: [{ access }] } }),
      "/en-GB/portal/courses/epicureanism/public-lesson": () => html(status),
    }));
    assert.equal(result.ok, expected, result.failures.join("; "));
    assert.equal(result.failures.some(item => item.startsWith("public-lesson.access")), !expected);
  }
});

test("course smoke checks courses beyond the first and images beyond the fourth", async () => {
  const result = await runLiveSmoke({ origin: "https://sit.example.test", appEnv: "SIT", checkMail: false }, async (path, options) => {
    if (path === '/api/portal/courses') return json(200, { courses: [{ slug: 'epicureanism' }, { slug: 'broken' }] });
    if (path === '/en-GB/portal/courses/broken') return html(200, `<main>${[1,2,3,4,5].map(n => `<img src="https://cdn.example.test/${n}.jpg">`).join('')}</main>`);
    if (path.startsWith('https://cdn.example.test/') && !path.endsWith('cover.jpg')) return html(path.endsWith('/5.jpg') ? 403 : 200, '', { 'content-type': 'image/jpeg' });
    return stub()(path, options);
  });
  assert.ok(result.failures.some(item => item.includes('/5.jpg')));
});

test("live smoke fails when registration leaks an SES IAM error", async () => {
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true,
    testEmail: "tester@example.test"
  }, async (path, options = {}) => {
    if (path === "/api/auth/register") {
      return json(400, {
        ok: false,
        code: "REGISTRATION_FAILED",
        message: "User: arn:aws:sts::851987565851:assumed-role/learning-guide-sit-runtime/ is not authorized to perform: ses:SendEmail"
      });
    }
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((item) => item.includes("IAM") || item.includes("leaked")));
});

test("live smoke fails when health is not ready", async () => {
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true
  }, async (path, options = {}) => {
    if (path === "/api/health") return json(503, { ok: true, ready: false, environment: "SIT", version: sha, missing: ["SESSION_SECRET"] });
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((item) => item.startsWith("health:")));
});

test("live smoke fails when an unsigned webhook is accepted", async () => {
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true,
    testEmail: "tester@example.test"
  }, async (path, options = {}) => {
    if (path === "/api/payment/webhook") return json(200, { ok: true });
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((item) => item.startsWith("payment.webhook:")));
});

test("live smoke fails when course media is missing or still on Tencent", async () => {
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true,
    testEmail: "tester@example.test"
  }, async (path, options = {}) => {
    if (path === "/en-GB/portal/courses/epicureanism") {
      return html(200, "<html><body><main><h1>Epicureanism</h1><img src=\"https://learningguide.myqcloud.com/cover.jpg\"></main></body></html>");
    }
    if (path === "https://learningguide.myqcloud.com/cover.jpg") return html(200, "", { "content-type": "image/jpeg" });
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((item) => item.startsWith("course.media:")));
});

test("live smoke fails when Google stays on the product origin", async () => {
  const result = await runLiveSmoke({
    origin: "https://sit.example.test",
    appEnv: "SIT",
    sha,
    requireDependencyChecks: true,
    requireVersionMatch: true
  }, async (path, options = {}) => {
    if (path.startsWith("/api/auth/google")) return html(200, "local login");
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.ok(result.failures.some((item) => item.startsWith("google.redirect:")));
});

test("live smoke permits the known canonical OAuth origin only from the DEV portal", async () => {
  const devOrigin = "https://www.ilovelearningguide.com";
  const canonicalOrigin = "https://ilovelearningguide.com";
  for (const [appEnv, origin, accepted] of [
    ["DEV", devOrigin, true],
    ["DEV", "https://dev.example.test", false],
    ["SIT", "https://sit.ilovelearningguide.com", false]
  ]) {
    const base = stub({
      "/api/health": () => json(200, { ready: true, environment: appEnv }),
      "/api/ai-tutor": options => json(options.headers?.origin === origin ? 401 : 403, { ok: false })
    });
    const aliasRequests = [];
    const result = await runLiveSmoke({ origin, appEnv, checkMail: false }, async (path, options) => {
      if (/^\/api\/auth\/(?:google|wechat)\?/.test(path)) return html(303, "", { location: canonicalOrigin + path });
      if (path.startsWith(canonicalOrigin)) {
        aliasRequests.push(path);
        const response = await base(path.slice(canonicalOrigin.length), options);
        const target = new URL(response.headers.get("location"));
        target.searchParams.set("redirect_uri", target.searchParams.get("redirect_uri").replace("https://sit.example.test", canonicalOrigin));
        return html(307, "", { location: target.href });
      }
      return base(path, options);
    });
    assert.equal(result.ok, accepted, result.failures.join("; "));
    assert.equal(aliasRequests.length, accepted ? 2 : 0);
    if (!accepted) assert.equal(result.failures.length, 2);
  }
});

test("live release fails if Google rejects the callback after our successful redirect", async () => {
  const result = await runLiveSmoke({ origin: "https://sit.example.test", appEnv: "SIT", checkMail: false }, async (path, options) => {
    if (path.startsWith("https://accounts.google.com/")) return {
      ...html(200, "Sign in. Access blocked: redirect_uri_mismatch"),
      url: "https://accounts.google.com/signin/oauth/error"
    };
    return stub()(path, options);
  });
  assert.equal(result.ok, false);
  assert.match(result.failures.join(), /google.authorisation: redirect_uri_mismatch/);
  assert.equal(result.oauth.checks.google.status, "rejected");
});

test("notify message never includes secret values", () => {
  const message = formatReleaseMessage({
    environment: "SIT",
    sha,
    previousSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    status: "failed",
    origin: "https://sit.ilovelearningguide.com",
    failures: ["health: HTTP 503 ready=false"]
  });
  assert.match(message, /SIT release failed/);
  assert.doesNotMatch(message, /sk_live_|sk_test_|whsec_|BEGIN /);
});

test("rollback requires a full git SHA", () => {
  assert.equal(isRollbackSha(sha), true);
  assert.equal(isRollbackSha("local"), false);
  assert.equal(isRollbackSha("9b3b85c"), false);
});

test("UAT is provisioned; PPE stays blocked until its ARN exists", () => {
  assert.equal(resolveReleaseEnvironment("UAT").provisioned, true);
  assert.match(resolveReleaseEnvironment("UAT").serviceArn, /learning-guide-uat/);
  assert.equal(resolveReleaseEnvironment("PPE").provisioned, false);
  assert.equal(resolveReleaseEnvironment("DEV").provisioned, true);
  assert.equal(resolveReleaseEnvironment("DEV").requireVersionMatch, true);
});

test("DEV live acceptance checks the build even when the displayed version matches", async () => {
  const digest = "c".repeat(64);
  const health = { environment: "DEV", service: "learning-guide", ready: true, version: sha, buildCommit: null, sourceDigest: digest, buildId: "verified-build" };
  const run = (change) => runLiveSmoke({
    origin: "https://sit.example.test", appEnv: "DEV", sha, expectedSourceDigest: digest, expectedBuildId: "verified-build", requireVersionMatch: true, checkMail: false
  }, stub({ "/api/health": () => json(200, { ...health, ...change }) }));
  const result = await run({});
  assert.equal(result.ok, true, result.failures.join("; "));
  for (const change of [{ buildId: "old-build" }, { buildId: null }, { sourceDigest: undefined }, { sourceDigest: "b".repeat(64) }, { buildCommit: "a".repeat(40) }]) {
    const rejected = await run(change);
    assert.equal(rejected.ok, false);
    assert.ok(rejected.failures.some(reason => reason.startsWith("health.identity")));
  }
});
