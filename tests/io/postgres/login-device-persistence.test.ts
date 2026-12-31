import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Client } from "pg";
import { ensureSchema, getPool, postgresSsl } from "../../../services/persistence/db";
import { hashToken } from "../../../services/productIdentity";
import { clearCookies, installNextHeadersMock, jsonRequest, PASSWORD, SESSION_COOKIE, setCookie } from "../harness";
import { closePool, requireDatabaseUrl } from "./harness";

const origin = "https://login-device.example.test";
const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const macDevice = { type: "pc", system: "Mac", browser: "Chrome", countryCode: null };
const iphoneDevice = { type: "mobile", system: "iPhone", browser: "Safari", countryCode: null };
const unknown = { type: null, system: null, browser: null, countryCode: null };
const geoProof = "test-only-login-persistence-edge-key-2026";

before(async () => {
  requireDatabaseUrl();
  process.env.STORAGE_BACKEND = "postgresql";
  process.env.DATA_S3_BUCKET = "lg-io-unused";
  process.env.APP_ENV = "DEV";
  process.env.EMAIL_VERIFICATION_REQUIRED = "0";
  process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN = geoProof;
  installNextHeadersMock();
  await ensureSchema();
  await getPool().query(readFileSync("db/migrations/009_product_payment_keys.sql", "utf8"));
});

after(closePool);

async function registerDevice(headers: Record<string, string>, browserDevice?: object) {
  const { POST: register } = await import("../../../app/api/auth/register/route");
  const email = `device-${randomUUID()}@example.test`;
  const body = { email, password: PASSWORD };
  const response = await register(jsonRequest("POST", origin + "/api/auth/register",
    { ...body, nickname: "Device Learner", termsAccepted: true, browserDevice }, headers));
  assert.equal(response.status, 200);
  const token = response.cookies.get(SESSION_COOKIE)?.value;
  assert.ok(token);
  const user = (await response.json()).data.user as { id: string };
  return { body, token, userId: user.id };
}

async function settings(token: string, requestHeaders: Record<string, string> = {}) {
  const { currentSettingsAccount } = await import("../../../services/productAuth");
  clearCookies();
  setCookie(SESSION_COOKIE, token);
  jsonRequest("GET", origin + "/en-GB/account/my-learning/settings", undefined, requestHeaders);
  return currentSettingsAccount();
}

async function readStoredSessions(userId: string) {
  const { rows } = await getPool().query<{
    token_hash: string; device: unknown; browser_device: unknown; row_version: string;
  }>(`SELECT token_hash, device, browser_device, xmin::text AS row_version
      FROM auth_sessions WHERE user_id = $1 ORDER BY created_at, study_position, id`, [userId]);
  return rows;
}

async function storedDevices(userId: string) {
  return (await readStoredSessions(userId)).map(row => row.device);
}

// A separate reader observes only committed state, independently of the application pool.
async function readDesktopCopies(userId: string) {
  const connectionString = requireDatabaseUrl();
  const reader = new Client({ connectionString, ssl: postgresSsl(connectionString) });
  await reader.connect();
  try {
    const { rows } = await reader.query(`
      SELECT s.payload->'device' AS orm, snapshot->'device' AS file,
             ARRAY(SELECT peer.xmin::text FROM orm_rows peer
                   WHERE peer.table_name = 'sessions' AND peer.payload->>'userId' = $1
                   ORDER BY peer.id) AS row_versions, f.xmin::text AS file_version
      FROM orm_rows s
      JOIN app_files f ON f.path = 'learning_guide/product.json'
      CROSS JOIN LATERAL jsonb_array_elements(f.content::jsonb->'sessions') snapshot
      WHERE s.table_name = 'sessions' AND s.payload->>'userId' = $1
        AND s.payload->'device'->>'type' = 'pc' AND snapshot->>'id' = s.id
    `, [userId]);
    assert.equal(rows.length, 1);
    return rows[0];
  } finally {
    await reader.end();
  }
}

test("a legacy row missing only the country retains its own login region through a profile save", async () => {
  const { POST: login } = await import("../../../app/api/auth/login/route");
  const { PATCH: save } = await import("../../../app/api/my-learning/settings/route");
  const phone = await registerDevice({ "user-agent": iphone });
  const signedIn = await login(jsonRequest("POST", origin + "/api/auth/login", phone.body, {
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36",
    "cloudfront-viewer-country": "CN", "x-lg-login-geo-edge-token": geoProof,
  }));
  assert.equal(signedIn.status, 200);
  const token = signedIn.cookies.get(SESSION_COOKIE)?.value;
  assert.ok(token);
  const labels = { type: "pc", system: "Windows", browser: "Chrome" };
  const desktop = { ...labels, countryCode: "CN" };
  // A row-only login has no snapshot twin until a compatibility save.
  const { editProductData } = await import("../../../services/productStore");
  await editProductData(() => undefined);
  const original = await readDesktopCopies(phone.userId);
  assert.deepEqual(original.file, desktop);
  assert.deepEqual(original.orm, desktop);

  const update = await getPool().query(`
    UPDATE orm_rows SET payload = payload #- '{device,countryCode}'
    WHERE table_name = 'sessions' AND payload->>'userId' = $1 AND payload->'device'->>'type' = 'pc'
  `, [phone.userId]);
  assert.equal(update.rowCount, 1);
  // This fixture models a complete 041 checkpoint. A raw update alone
  // invalidates coverage, so import the completed legacy checkpoint.
  await getPool().query("UPDATE product_row_state SET ordered_rows=ordered_rows WHERE singleton");
  assert.equal((await getPool().query("SELECT auth_ready FROM product_row_state WHERE singleton")).rows[0]?.auth_ready, true);
  const legacy = await readDesktopCopies(phone.userId);
  const beforeProfile = await readStoredSessions(phone.userId);
  assert.deepEqual(beforeProfile.find(row => row.token_hash === hashToken(token))?.device, labels);
  assert.deepEqual(legacy.orm, labels);
  assert.deepEqual(legacy.file, desktop);
  const projected = await settings(token, { "cloudfront-viewer-country": "HK", "x-lg-login-geo-edge-token": geoProof });
  const expected = [iphoneDevice, desktop];
  assert.deepEqual(projected?.devices, expected);
  assert.deepEqual(projected?.displayDevices, expected);
  assert.deepEqual(await readDesktopCopies(phone.userId), legacy, "reading settings must not write either copy");

  const saved = await save(jsonRequest("PATCH", origin + "/api/my-learning/settings",
    { nickname: "Updated Learner", country: "Canada", locale: "zh-CN" }));
  assert.equal(saved.status, 200);
  const updated = await settings(token);
  assert.equal(updated?.user.nickname, "Updated Learner");
  assert.deepEqual(updated?.devices, expected);
  assert.deepEqual(updated?.displayDevices, expected);
  assert.deepEqual((await settings(phone.token))?.devices, expected);
  assert.deepEqual(await readDesktopCopies(phone.userId), legacy, "a profile edit must not rewrite a legacy login or the snapshot");
  assert.deepEqual(await readStoredSessions(phone.userId), beforeProfile, "a profile edit must not rewrite relation sessions");

  // A later compatibility save must preserve the original region in both copies.
  await editProductData(() => undefined);
  const after = await readDesktopCopies(phone.userId);
  assert.deepEqual(after.file, desktop);
  assert.deepEqual(after.orm, desktop);
  assert.deepEqual((await settings(phone.token))?.devices, expected);
});

test("registration and password login use their own request metadata and persist only device labels", async () => {
  const { POST: login } = await import("../../../app/api/auth/login/route");
  const { POST: logout } = await import("../../../app/api/auth/logout/route");
  const registered = await registerDevice({ "user-agent": mac });
  assert.deepEqual(await storedDevices(registered.userId), [macDevice]);
  assert.deepEqual((await settings(registered.token, { "user-agent": iphone }))?.devices, [macDevice]);

  const loginResponse = await login(jsonRequest("POST", origin + "/api/auth/login", registered.body, {
    "user-agent": iphone, "cloudfront-viewer-country": "HK", "x-lg-login-geo-edge-token": geoProof,
  }));
  assert.equal(loginResponse.status, 200);
  const loginToken = loginResponse.cookies.get(SESSION_COOKIE)?.value;
  assert.ok(loginToken);
  const mobile = { ...iphoneDevice, countryCode: "HK" };
  assert.deepEqual(await storedDevices(registered.userId), [macDevice, mobile]);
  assert.deepEqual((await settings(loginToken))?.devices, [macDevice, mobile]);

  const logoutResponse = await logout(jsonRequest("POST", origin + "/api/auth/logout"));
  assert.equal(logoutResponse.status, 200);
  assert.equal(await settings(loginToken), null);
  assert.deepEqual(await storedDevices(registered.userId), [macDevice]);
});

test("only the current active legacy session can use the settings request browser, with no inferred login country", async () => {
  const { createSession, editProductData } = await import("../../../services/productStore");
  const registered = await registerDevice({ "user-agent": mac });
  const current = await createSession(registered.userId);
  const other = await createSession(registered.userId);
  const expired = await createSession(registered.userId);
  const expiredHash = hashToken(expired.token);
  await editProductData(data => {
    const target = data.sessions.find(session => session.userId === registered.userId && session.tokenHash === expiredHash);
    assert.ok(target);
    target.expiresAt = "2000-01-01T00:00:00.000Z";
  });
  const evidence = { "user-agent": iphone, "cloudfront-viewer-country": "HK", "x-lg-login-geo-edge-token": geoProof };
  assert.equal(await settings(expired.token, evidence), null);
  assert.equal(await settings("invalid-session", evidence), null);
  assert.deepEqual((await settings(current.token))?.devices, [macDevice, unknown, unknown]);
  assert.deepEqual((await settings(current.token, evidence))?.devices, [macDevice, iphoneDevice, unknown]);
  const projected = await settings(current.token, evidence);
  assert.deepEqual(projected?.displayDevices, [macDevice, { ...iphoneDevice, countryCode: "HK" }, unknown]);
  assert.deepEqual((await settings(current.token))?.displayDevices, [macDevice, unknown, unknown]);
  assert.deepEqual((await settings(other.token, { "user-agent": "Amazon CloudFront" }))?.devices, [macDevice, unknown, unknown]);
  assert.equal((await storedDevices(registered.userId)).filter(device => device === null).length, 3,
    "reading settings does not rewrite historical session metadata");
});

test("settings display is request-scoped and does not change a stored login or an unknown one", async () => {
  const trusted = { "cloudfront-viewer-country": "HK", "x-lg-login-geo-edge-token": geoProof };
  const desktop = await registerDevice({ "user-agent": mac });
  const { POST: login } = await import("../../../app/api/auth/login/route");
  const mobile = await login(jsonRequest("POST", origin + "/api/auth/login", desktop.body,
    { ...trusted, "user-agent": iphone, "cloudfront-viewer-country": "CN" }));
  const phone = mobile.cookies.get(SESSION_COOKIE)?.value;
  assert.ok(phone);
  const saved = [macDevice, { ...iphoneDevice, countryCode: "CN" }];
  const before = await readStoredSessions(desktop.userId);
  assert.deepEqual(before.map(row => row.device), saved);
  assert.deepEqual((await settings(desktop.token, trusted))?.displayDevices, [{ ...macDevice, countryCode: "HK" }, saved[1]]);
  assert.deepEqual((await settings(phone, trusted))?.displayDevices, saved);
  assert.deepEqual((await settings(desktop.token, { "cloudfront-viewer-country": "JP" }))?.displayDevices, saved);
  assert.deepEqual(await readStoredSessions(desktop.userId), before);
});

test("device-less origin request reproduces the unknown row without inventing a country", async () => {
  const registered = await registerDevice({
    "user-agent": "Amazon CloudFront", "cloudfront-viewer-country": "CN", "x-forwarded-for": "203.0.113.123",
  });
  assert.deepEqual(await storedDevices(registered.userId), [unknown]);
  assert.deepEqual((await settings(registered.token, { "user-agent": "Amazon CloudFront" }))?.devices, [unknown]);
  assert.deepEqual((await settings(registered.token, { "user-agent": iphone }))?.devices, [iphoneDevice]);
});

test("the proxy fallback stores allowlisted display labels at sign-in without accepting a browser country", async () => {
  const { POST: login } = await import("../../../app/api/auth/login/route");
  const proxy = { "user-agent": "Amazon CloudFront", "cloudfront-viewer-country": "CN" };
  const browserDevice = { type: "pc", system: "Mac", browser: "Chrome" };
  const register = await registerDevice(proxy, { ...browserDevice, countryCode: "CN" });
  assert.deepEqual((await settings(register.token, proxy))?.devices, [macDevice]);
  const [stored] = await readStoredSessions(register.userId);
  assert.deepEqual(stored?.device, unknown, "display metadata cannot replace the server-classified device");
  assert.deepEqual(stored?.browser_device, browserDevice, "the browser cannot provide a saved country");

  const signIn = async (browserMetadata: object, headers = proxy) => {
    const response = await login(jsonRequest("POST", origin + "/api/auth/login", {
      ...register.body, browserDevice: browserMetadata,
    }, headers));
    assert.equal(response.status, 200);
    const token = response.cookies.get(SESSION_COOKIE)?.value;
    assert.ok(token);
    return settings(token, proxy);
  };
  const mobile = { type: "mobile", system: "iPhone", browser: "Safari" };
  assert.deepEqual((await signIn(mobile))?.devices, [iphoneDevice]);
  assert.deepEqual((await signIn(mobile, { ...proxy, "user-agent": mac }))?.devices, [macDevice]);
  assert.deepEqual((await signIn({ type: "pc", system: "x".repeat(1025), browser: "arbitrary" }))?.devices, [unknown]);
});

test("the authenticated portal refresh completes only its own session and only missing device fields", async () => {
  const { GET: me, PATCH: recordDevice } = await import("../../../app/api/auth/me/route");
  const { portalRoute } = await import("../../../scripts/portal-routes");
  const { handle } = await import("../../../scripts/portal-worker");
  const { createSession, editProductData, getSettingsAccountBySessionToken } = await import("../../../services/productStore");
  const registered = await registerDevice({
    "user-agent": "Chrome/131.0", "cloudfront-viewer-country": "HK", "x-lg-login-geo-edge-token": geoProof,
  });
  const other = await createSession(registered.userId);
  const endpoint = origin + "/api/auth/me";
  const meFor = async (token: string) => {
    clearCookies();
    setCookie(SESSION_COOKIE, token);
    const direct = await me();
    const expected = await direct.json();
    // Leave another session in Next's cookie store to detect any reliance on ambient state.
    setCookie(SESSION_COOKIE, other.token);
    const headers = { host: new URL(origin).host, cookie: `${SESSION_COOKIE}=${token}` };
    const route = portalRoute("GET", "/api/auth/me", headers);
    assert.ok(route);
    const response = await handle({ id: 1, route, method: "GET", url: endpoint, headers });
    assert.equal(response.status, 200);
    assert.equal(response.status, direct.status);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.match(response.headers.get("cache-control") ?? "", /\bprivate\b/i);
    assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/i);
    assert.match(response.headers.get("vary") ?? "", /\bcookie\b/i);
    for (const name of ["x-avatar-version", "x-avatar-cleanup"]) {
      assert.equal(response.headers.get(name), direct.headers.get(name));
      assert.equal(response.headers.has(name), Boolean(expected.user));
    }
    const result = await response.json();
    assert.deepEqual(result, expected);
    return result;
  };
  const beforeGet = await readStoredSessions(registered.userId);
  const { deviceCompletion } = await meFor(registered.token);
  assert.deepEqual(await readStoredSessions(registered.userId), beforeGet, "session GET must not write device fields");
  assert.deepEqual(deviceCompletion?.labels, { type: null, system: null, browser: "Chrome" });
  const macLabels = { type: "pc", system: "Mac", browser: "Chrome" };
  const iphoneLabels = { type: "mobile", system: "iPhone", browser: "Safari" };
  const save = async (token: string, browserDevice: object, requestOrigin = origin) => {
    clearCookies();
    setCookie(SESSION_COOKIE, token);
    return recordDevice(jsonRequest("PATCH", endpoint, { proof: deviceCompletion.proof, browserDevice }, { origin: requestOrigin }));
  };
  const before = await readStoredSessions(registered.userId);
  const targetHash = hashToken(registered.token);
  const original = before.find(row => row.token_hash === targetHash);
  assert.ok(original);
  assert.equal((await save(other.token, macLabels)).status, 409);
  assert.equal((await save(registered.token, macLabels, "https://different.example.test")).status, 403);
  assert.equal((await save(registered.token, iphoneLabels)).status, 204);
  assert.equal((await meFor(registered.token)).deviceCompletion.labels.browser, "Chrome", "an inconsistent browser cannot override saved labels");
  assert.deepEqual(await readStoredSessions(registered.userId), before);
  assert.equal((await save(registered.token, { ...macLabels, countryCode: "CN" })).status, 204);
  const completed = await readStoredSessions(registered.userId);
  const updated = completed.find(row => row.token_hash === targetHash);
  assert.ok(updated);
  assert.deepEqual(updated.device, original.device, "completion must keep the trusted login metadata");
  assert.deepEqual(updated.browser_device, macLabels);
  assert.notEqual(updated.row_version, original.row_version);
  assert.deepEqual(completed.filter(row => row.token_hash !== targetHash), before.filter(row => row.token_hash !== targetHash));
  assert.equal((await save(registered.token, macLabels)).status, 204);
  assert.deepEqual(await readStoredSessions(registered.userId), completed, "a retried completion does not rewrite persistence");
  assert.equal((await meFor(registered.token)).deviceCompletion, undefined);
  assert.deepEqual((await getSettingsAccountBySessionToken(other.token))?.devices,
    [{ ...macDevice, countryCode: "HK" }, unknown]);

  await editProductData(data => {
    const own = data.sessions.find(session => session.userId === registered.userId && session.device?.countryCode === "HK");
    assert.ok(own);
    own.expiresAt = "2000-01-01T00:00:00.000Z";
  });
  assert.equal((await save(registered.token, macLabels)).status, 409);
  assert.equal((await meFor(registered.token)).user, null);
});
