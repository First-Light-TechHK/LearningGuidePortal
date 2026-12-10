import assert from "node:assert/strict";
import { test } from "node:test";
import { isolate, jsonRequest, PASSWORD, SESSION_COOKIE, setCookie } from "../io/harness";

const origin = "https://devices.example.test";
const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const windows = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0";
const iphone = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const android = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 EdgA/131.0";

test("settings projects only active sessions from the signed-in account", async () => {
  const { restore } = await isolate("lg-login-devices-");
  try {
    process.env.NEXT_PUBLIC_APP_URL = origin;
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
    assert.deepEqual(after?.devices.map(device => device.type), ["pc", "pc", null]);
    const persisted = JSON.stringify((await store.readProductData()).sessions);
    assert.equal(persisted.includes(iphone), false);
    assert.equal(persisted.includes("203.0.113.123"), false);
  } finally {
    await restore();
  }
});
