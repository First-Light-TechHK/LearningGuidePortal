import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyLoginDevice } from "../../lib/loginDeviceLabels";
import { isolate, jsonRequest, PASSWORD, SESSION_COOKIE, setCookie } from "../io/harness";

const origin = "https://devices.example.test";
const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const android = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0";

test("browser product tokens outrank Safari compatibility tokens", () => {
  const linux = (agent: string) => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ${agent} Safari/537.36`;
  for (const token of ["HeadlessChrome", "Chromium", "Chrome"]) {
    assert.deepEqual(classifyLoginDevice(linux(`${token}/131.0.0.0`)),
      { type: "pc", system: "Linux", browser: "Chrome" });
  }
  assert.deepEqual(classifyLoginDevice(mac.replace("Chrome/", "HeadlessChrome/")),
    { type: "pc", system: "Mac", browser: "Chrome" });
  assert.equal(classifyLoginDevice(linux("HeadlessChrome/131.0.0.0 Edg/131.0")).browser, "Edge");
  assert.equal(classifyLoginDevice(linux("Chromium/131.0.0.0 OPR/112.0")).browser, "Opera");
  assert.equal(classifyLoginDevice(iphone.replace("Version/18.0", "CriOS/131.0")).browser, "Chrome");
  assert.equal(classifyLoginDevice(iphone.replace("Version/18.0", "FxiOS/131.0")).browser, "Firefox");
  assert.equal(classifyLoginDevice(iphone).browser, "Safari");
  assert.equal(classifyLoginDevice(mac.replace("Chrome/131.0.0.0", "Version/18.0")).browser, "Safari");
  assert.equal(classifyLoginDevice("Amazon CloudFront").browser, null);
});

test("settings projects only active sessions from the signed-in account", async () => {
  const { restore } = await isolate("lg-login-devices-");
  try {
    process.env.NEXT_PUBLIC_APP_URL = origin;
    delete process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN;
    process.env.LOCAL_SOCIAL_LOGIN = "1";
    const store = await import("../../services/productStore");
    const { POST: register } = await import("../../app/api/auth/register/route");
    const { POST: login } = await import("../../app/api/auth/login/route");
    const { POST: logout } = await import("../../app/api/auth/logout/route");
    const { GET: google } = await import("../../app/api/auth/google/route");
    const registerAccount = async (email: string) => {
      const response = await register(jsonRequest("POST", origin + "/api/auth/register",
        { email, password: PASSWORD, nickname: "Device Learner", termsAccepted: true }, { "user-agent": mac }));
      assert.equal(response.status, 200);
      return response.cookies.get(SESSION_COOKIE)!.value;
    };
    const googleSession = async (userAgent: string) => {
      const response = await google(jsonRequest("GET", origin + "/api/auth/google", undefined, {
        "user-agent": userAgent,
        "cloudfront-viewer-country": "HK",
        "x-forwarded-for": "203.0.113.123",
      }));
      assert.equal(response.status, 307);
      return response.cookies.get(SESSION_COOKIE)!.value;
    };

    const email = "password-device@example.test";
    const registrationToken = await registerAccount(email);
    const first = await login(jsonRequest("POST", origin + "/api/auth/login",
      { email, password: PASSWORD, rememberMe: true }, { "user-agent": mac }));
    assert.equal(first.status, 200);
    const ownerToken = first.cookies.get(SESSION_COOKIE)!.value;
    assert.equal(await store.getUserBySessionToken(registrationToken), null, "password login keeps its existing replacement policy");

    const googleDesktop = await googleSession(mac);
    const googleMobile = await googleSession(iphone);
    await googleSession(windows);
    const expiredGoogleMobile = await googleSession(android);
    const googleUser = (await store.getUserBySessionToken(googleDesktop))!;
    const legacy = await store.createSession(googleUser.id);
    // A label saved before this fix has no raw UA to distinguish an old
    // headless classification from a Safari session.
    const priorLabels = { type: "pc", system: "Linux", browser: "Safari", countryCode: null } as const;
    await store.createSession(googleUser.id, { device: priorLabels });
    const unrelatedToken = await registerAccount("other-device@example.test");

    assert.equal(typeof store.getSettingsAccountBySessionToken, "function");
    await store.editProductData(data => {
      const active = data.sessions.filter(session => session.userId === googleUser.id);
      const androidSession = active.find(session => session.device?.browser === "Edge");
      assert.ok(androidSession);
      const windowsSession = active.find(session => session.device?.browser === "Firefox");
      assert.ok(windowsSession?.device);
      windowsSession.device.countryCode = "CN";
      androidSession.expiresAt = "2000-01-01T00:00:00.000Z";
    });
    const account = await store.getSettingsAccountBySessionToken(googleDesktop);
    assert.equal(account?.user.id, googleUser.id);
    assert.deepEqual(account?.devices, [
      { type: "pc", system: "Mac", browser: "Chrome", countryCode: null },
      { type: "mobile", system: "iPhone", browser: "Safari", countryCode: null },
      { type: "pc", system: "Windows", browser: "Firefox", countryCode: "CN" },
      { type: null, system: null, browser: null, countryCode: null },
      priorLabels,
    ]);
    assert.equal(await store.getSettingsAccountBySessionToken(expiredGoogleMobile), null);
    assert.equal(await store.getSettingsAccountBySessionToken(undefined), null);
    assert.equal((await store.getSettingsAccountBySessionToken(ownerToken))?.devices.length, 1);
    assert.equal((await store.getSettingsAccountBySessionToken(unrelatedToken))?.devices.length, 1);
    assert.ok(await store.getSettingsAccountBySessionToken(legacy.token));

    setCookie(SESSION_COOKIE, googleMobile);
    assert.equal((await logout(jsonRequest("POST", origin + "/api/auth/logout"))).status, 200);
    assert.equal(await store.getSettingsAccountBySessionToken(googleMobile), null);
    const after = await store.getSettingsAccountBySessionToken(googleDesktop);
    assert.deepEqual(after?.devices.map(device => device.type), ["pc", "pc", null, "pc"]);
    const persisted = JSON.stringify((await store.readProductData()).sessions);
    assert.equal(persisted.includes(iphone), false);
    assert.equal(persisted.includes("203.0.113.123"), false);
  } finally {
    await restore();
  }
});


test("the login endpoint accepts country codes only from the configured trusted edge", async () => {
  const { restore } = await isolate("lg-login-geo-");
  try {
    process.env.NEXT_PUBLIC_APP_URL = origin;
    process.env.LOCAL_SOCIAL_LOGIN = "1";
    const token = "dev-only-edge-test-token-at-least-32";
    delete process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN;
    const { POST: login } = await import("../../app/api/auth/login/route");
    const { POST: register } = await import("../../app/api/auth/register/route");
    const { GET: google } = await import("../../app/api/auth/google/route");
    const store = await import("../../services/productStore");
    const form = { email: "login-geo@example.test", password: PASSWORD };
    const signedIn = async (
      handler: typeof login | typeof register,
      path: string,
      body: object,
      headers: Record<string, string>,
    ) => {
      const response = await handler(jsonRequest("POST", origin + path, body, { "user-agent": mac, ...headers }));
      assert.equal(response.status, 200);
      const account = await store.getSettingsAccountBySessionToken(response.cookies.get(SESSION_COOKIE)!.value);
      return account?.devices[0].countryCode;
    };

    assert.equal(await signedIn(register, "/api/auth/register", { ...form, termsAccepted: true, nickname: "Geo Learner" }, {
      "cloudfront-viewer-country": "CN", "x-lg-login-geo-edge-token": token,
    }), null, "an unconfigured environment accepts no location header");

    process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN = token;
    const cases: [string, Record<string, string>, string | null][] = [
      ["country without proof", { "cloudfront-viewer-country": "CN" }, null],
      ["forged proof", { "cloudfront-viewer-country": "CN", "x-lg-login-geo-edge-token": "x".repeat(token.length) }, null],
      ["verified country", { "cloudfront-viewer-country": "HK", "x-lg-login-geo-edge-token": token }, "HK"],
      ["edge has no country", { "x-lg-login-geo-edge-token": token }, null],
      ["duplicate country", { "cloudfront-viewer-country": "CN, HK", "x-lg-login-geo-edge-token": token }, null],
      ["unassigned country", { "cloudfront-viewer-country": "ZZ", "x-lg-login-geo-edge-token": token }, null],
    ];
    for (const [label, headers, expected] of cases) {
      assert.equal(await signedIn(login, "/api/auth/login", form, headers), expected, label);
    }
    const social = await google(jsonRequest("GET", origin + "/api/auth/google", undefined, {
      "user-agent": iphone, "cloudfront-viewer-country": "GB", "x-lg-login-geo-edge-token": token,
    }));
    assert.equal(social.status, 307);
    const socialAccount = await store.getSettingsAccountBySessionToken(social.cookies.get(SESSION_COOKIE)!.value);
    assert.deepEqual(socialAccount?.devices, [{ type: "mobile", system: "iPhone", browser: "Safari", countryCode: "GB" }]);
    const persisted = JSON.stringify((await store.readProductData()).sessions);
    assert.equal(persisted.includes(token), false);
  } finally {
    await restore();
  }
});

test("trusted login and settings support the runtime region catalogue across all two-letter codes", async t => {
  const { restore } = await isolate("lg-login-region-catalogue-");
  t.after(restore);
  const { loginDeviceFromRequest, devicesForDisplay } = await import("../../services/loginDevice");
  const proof = "local-only-device-country-test-2026";
  process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN = proof;
  const names = new Intl.DisplayNames("en-GB", { type: "region", fallback: "none" });
  const excluded = new Set(["EU", "EZ", "QO", "UN", "XA", "XB", "ZZ"]);
  const unknown = { type: null, system: null, browser: null, countryCode: null };
  const saved = [unknown, unknown, { ...unknown, countryCode: "CA" }];
  const check = (code: string, expected: string | null) => {
    const request = new Request(origin, { headers: { "cloudfront-viewer-country": code } });
    assert.equal(loginDeviceFromRequest(request).countryCode, null, code);
    request.headers.set("x-lg-login-geo-edge-token", proof);
    assert.equal(loginDeviceFromRequest(request).countryCode, expected, code);
    const display = devicesForDisplay(saved, 1, request.headers);
    assert.deepEqual(display.map(device => device.countryCode), [null, expected, "CA"], code);
    assert.deepEqual(saved.map(device => device.countryCode), [null, null, "CA"], code);
  };

  for (const code of ["US", "GB", "SG", "JP", "AU", "CA", "HK", "CN", "MO", "TW"]) check(code, code);
  for (const code of ["", "us", "gb", "UK,GB", "XX", "ZZ", "USA", "U1", "01"]) check(code, null);
  // ICU can add or retire aliases. Keep the policy stable without freezing its size.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  for (const first of alphabet) {
    for (const second of alphabet) {
      const code = first + second;
      check(code, !excluded.has(code) && names.of(code) ? code : null);
    }
  }
});

test("only the current missing location may use the trusted settings request, without mutating the login facts", async t => {
  const { restore } = await isolate("lg-settings-request-region-");
  t.after(restore);
  const { currentSettingsAccount } = await import("../../services/productAuth");
  const { POST: register } = await import("../../app/api/auth/register/route");
  const proof = "local-only-device-country-test-2026";
  process.env.NEXT_PUBLIC_APP_URL = origin;
  process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN = proof;
  const response = await register(jsonRequest("POST", origin + "/api/auth/register", {
    email: "settings-region@example.test", nickname: "Region", password: PASSWORD, termsAccepted: true,
    browserDevice: { type: "pc", system: "Windows", browser: "Chrome", countryCode: "CN" },
  }));
  assert.equal(response.status, 200);
  setCookie(SESSION_COOKIE, response.cookies.get(SESSION_COOKIE)!.value);
  const settings = async (country: string, trusted = true) => {
    jsonRequest("GET", origin + "/en-GB/account/my-learning/settings", undefined, {
      "cloudfront-viewer-country": country, "x-lg-login-geo-edge-token": trusted ? proof : "untrusted",
    });
    const account = await currentSettingsAccount();
    assert.ok(account);
    assert.equal(account.devices[account.currentDeviceIndex].countryCode, null);
    return account.displayDevices[account.currentDeviceIndex].countryCode;
  };
  assert.equal(await settings("CN", false), null);
  assert.equal(await settings("ZZ"), null);
  assert.equal(await settings("HK"), "HK");
  assert.equal(await settings("JP"), "JP");
  delete process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN;
  assert.equal(await settings("HK"), null);
});

test("password sign-in keeps the other device signed in and logout removes only the current session", async () => {
  const { restore } = await isolate("lg-login-multiple-devices-");
  try {
    process.env.NEXT_PUBLIC_APP_URL = origin;
    const edgeToken = "test-only-multiple-devices-token-2026";
    process.env.PORTAL_LOGIN_GEO_EDGE_TOKEN = edgeToken;
    const { POST: register } = await import("../../app/api/auth/register/route");
    const { POST: login } = await import("../../app/api/auth/login/route");
    const { POST: logout } = await import("../../app/api/auth/logout/route");
    const { PATCH: saveProfile } = await import("../../app/api/me/profile/route");
    const store = await import("../../services/productStore");
    const form = { email: "multiple-devices@example.test", password: PASSWORD };
    const registration = await register(jsonRequest("POST", origin + "/api/auth/register",
      { ...form, nickname: "Device Learner", termsAccepted: true }, { "user-agent": mac }));
    assert.equal(registration.status, 200);
    const signIn = async (userAgent: string, country: string) => {
      const response = await login(jsonRequest("POST", origin + "/api/auth/login", form, {
        "user-agent": userAgent,
        "cloudfront-viewer-country": country,
        "x-lg-login-geo-edge-token": edgeToken,
      }));
      assert.equal(response.status, 200);
      return response.cookies.get(SESSION_COOKIE)!.value;
    };
    const patchFrom = async (token: string) => {
      setCookie(SESSION_COOKIE, token);
      const response = await saveProfile(jsonRequest("PATCH", origin + "/api/me/profile",
        { nickname: "Device Learner", locale: "en-GB" }));
      return response.status;
    };
    const desktop = await signIn(mac, "HK");
    const mobile = await signIn(iphone, "GB");
    assert.equal(await patchFrom(desktop), 200);
    assert.equal(await patchFrom(mobile), 200);
    const devices = [
      { type: "pc", system: "Mac", browser: "Chrome", countryCode: "HK" },
      { type: "mobile", system: "iPhone", browser: "Safari", countryCode: "GB" },
    ];
    assert.deepEqual((await store.getSettingsAccountBySessionToken(desktop))?.devices, devices);
    assert.deepEqual((await store.getSettingsAccountBySessionToken(mobile))?.devices, devices);

    const nextDesktop = await signIn(windows, "CN");
    assert.equal(await patchFrom(mobile), 200, "a subsequent desktop sign-in also preserves mobile");
    setCookie(SESSION_COOKIE, mobile);
    assert.equal((await logout(jsonRequest("POST", origin + "/api/auth/logout"))).status, 200);
    assert.equal(await patchFrom(mobile), 401);
    assert.equal(await patchFrom(nextDesktop), 200);
    assert.deepEqual((await store.getSettingsAccountBySessionToken(nextDesktop))?.devices,
      [{ type: "pc", system: "Windows", browser: "Firefox", countryCode: "CN" }]);
  } finally {
    await restore();
  }
});
