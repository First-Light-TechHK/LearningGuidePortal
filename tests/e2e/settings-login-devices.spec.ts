import { expect, test, type Page } from "playwright/test";

const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

test.use({ userAgent: mac });

test("Personal Settings lists the signed-in device and an empty Mobile row in both languages", async ({ page }) => {
  const registration = await page.request.post("/api/auth/register", {
    data: { email: `settings-device-${Date.now()}@example.test`, password: "Passw0rd!123",
      nickname: "Device Learner", termsAccepted: true },
  });
  expect(registration.status()).toBe(200);
  await page.goto("/en-GB/account/my-learning/settings", { waitUntil: "domcontentloaded" });
  await expect(page.getByRole("heading", { name: "Personal settings", exact: true })).toBeVisible();
  const devices = page.getByRole("table", { name: "Device management" });
  await expect(devices).toBeVisible();
  await expect(devices.locator("tbody tr")).toHaveCount(2);
  await expect(devices.getByRole("cell")).toHaveText(["PC", "Mac · Chrome", "Unknown", "Mobile", "None"]);
  await expect(devices.getByRole("cell", { name: "None", exact: true })).toHaveAttribute("colspan", "2");

  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/zh-CN/account/my-learning/settings");
  const chinese = page.getByRole("table", { name: "设备管理" });
  await expect(chinese.locator("tbody tr")).toHaveCount(2);
  await expect(chinese.getByRole("cell")).toHaveText(["电脑", "Mac · Chrome", "未知", "移动设备", "无"]);
  await expect(chinese.getByRole("cell", { name: "无", exact: true })).toHaveAttribute("colspan", "2");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);

  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
  await page.goto("/en-GB/account/my-learning/settings", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/portal\/sign-in/);
});

test("device rows reflect independent phone and desktop logins, refresh and logout", async ({ page, browser, baseURL }) => {
  const phone = await browser.newContext({ baseURL, viewport: { width: 375, height: 810 }, isMobile: true,
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1" });
  const mobile = await phone.newPage();
  const credentials = { email: `device-pair-${Date.now()}@example.test`, password: "Passw0rd!123" };
  const path = "/account/my-learning/settings";
  const login = async (tab: Page, region: string) => {
    await tab.route("**/api/auth/login", route => route.continue({ headers: {
      ...route.request().headers(), "cloudfront-viewer-country": region,
      "x-lg-login-geo-edge-token": "test-only-location-edge-token-2026",
    } }));
    const destination = "/en-GB" + path;
    const query = new URLSearchParams({ step: "password", email: credentials.email, returnTo: destination });
    await tab.goto("/en-GB/portal/sign-in?" + query);
    await tab.locator('input[autocomplete="current-password"]').fill(credentials.password);
    await tab.locator('form.auth-credential-form button[type="submit"]').click();
    await tab.waitForURL(url => url.pathname === destination);
  };
  const verify = async (tab: Page, both: boolean) => {
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const en = locale === "en-GB";
      const target = "/" + locale + path;
      if (new URL(tab.url()).pathname === target) await tab.reload();
      else await tab.goto(target);
      const table = tab.getByRole("table", { name: en ? "Device management" : "设备管理" });
      const pc = en ? "PC" : "电脑";
      const desktop = both ? [pc, "Mac · Chrome", en ? "United States" : "美国"] : [pc, en ? "None" : "无"];
      const handset = [en ? "Mobile" : "移动设备", "iPhone · Safari", en ? "Japan" : "日本"];
      await expect(table.locator("tbody tr")).toHaveCount(2);
      await expect(table.getByRole("cell")).toHaveText([...desktop, ...handset]);
    }
  };
  try {
    const enrolled = await page.request.post("/api/auth/register", {
      data: { ...credentials, nickname: "Device Pair", termsAccepted: true },
    });
    expect(enrolled.ok()).toBe(true);
    expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
    await login(mobile, "JP");
    await verify(mobile, false);
    await login(page, "US");
    await expect(page.getByRole("table", { name: "Device management" }).getByRole("cell")).toHaveText([
      "PC", "Mac · Chrome", "United States", "Mobile", "iPhone · Safari", "Japan",
    ]);
    const country = page.getByRole("combobox", { name: "Country/Region", exact: true });
    await country.click();
    await country.fill("Singapore");
    await page.locator(".lg-ant-select-item-option").filter({ hasText: /^Singapore$/ }).click();
    const [save] = await Promise.all([
      page.waitForResponse(reply => reply.url().endsWith("/api/me/profile") && reply.request().method() === "PATCH"),
      page.locator(".settings-save-row button").click(),
    ]);
    expect(save.status()).toBe(200);
    expect((await (await page.request.get("/api/me/profile")).json()).user.country).toBe("SG");
    await verify(page, true);
    await expect(page.locator("label").filter({ has: page.locator("#settings-country") }).getByText("新加坡", { exact: true })).toBeVisible();
    await verify(mobile, true);
    expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
    await mobile.reload();
    await verify(mobile, false);
  } finally {
    await phone.close();
  }
});

test("a live unclassified device remains visible after empty PC and Mobile rows", async ({ browser, baseURL }) => {
  const unknown = await browser.newContext({ baseURL, userAgent: "Amazon CloudFront" });
  try {
    const response = await unknown.request.post("/api/auth/register", {
      data: { email: `device-unknown-${Date.now()}@example.test`, password: "Passw0rd!123",
        nickname: "Unknown Device", termsAccepted: true },
    });
    expect(response.ok()).toBe(true);
    const page = await unknown.newPage();
    for (const [locale, heading, pc, mobile, none, label] of [
      ["en-GB", "Device management", "PC", "Mobile", "None", "Unknown"],
      ["zh-CN", "设备管理", "电脑", "移动设备", "无", "未知"],
    ]) {
      await page.goto("/" + locale + "/account/my-learning/settings");
      const table = page.getByRole("table", { name: heading });
      await expect(table.locator("tbody tr")).toHaveCount(3);
      await expect(table.getByRole("cell")).toHaveText([pc, none, mobile, none, label, label, label]);
    }
  } finally {
    await unknown.close();
  }
});


test("IP-based country is displayed with browser location permission denied", async ({ page, context, baseURL }) => {
  const url = new URL(baseURL!);
  await page.goto("/api/health");
  const cdp = await context.newCDPSession(page);
  const { targetInfo } = await cdp.send("Target.getTargetInfo");
  await cdp.send("Browser.setPermission", {
    permission: { name: "geolocation" },
    setting: "denied",
    origin: url.origin,
    browserContextId: targetInfo.browserContextId,
  });
  const permission = await page.evaluate(async () => (await navigator.permissions.query({ name: "geolocation" })).state);
  expect(permission).toBe("denied");

  const form = { email: `settings-geo-${Date.now()}@example.test`, password: "Passw0rd!123" };
  const sourceIp = "203.0.113.123";
  const register = await page.request.post("/api/auth/register", {
    data: { ...form, nickname: "Geo Learner", termsAccepted: true },
    headers: { "x-forwarded-for": sourceIp, "cloudfront-viewer-country": "CN",
      "x-lg-login-geo-edge-token": "test-only-location-edge-token-2026" },
  });
  expect(register.ok()).toBe(true);
  const path = "/en-GB/account/my-learning/settings";
  const settings = await page.goto(path);
  await expect(page.getByRole("table", { name: "Device management" })).toContainText("China");
  expect(await settings?.text()).not.toContain(sourceIp);
  await page.goto("/zh-CN/account/my-learning/settings");
  await expect(page.getByRole("table", { name: "设备管理" })).toContainText("中国");

  const forged = await page.request.post("/api/auth/login", {
    data: form,
    headers: { "x-forwarded-for": sourceIp, "cloudfront-viewer-country": "CN",
      "x-lg-login-geo-edge-token": "untrusted-origin-header" },
  });
  expect(forged.ok()).toBe(true);
  await page.goto(path);
  await expect(page.getByRole("table", { name: "Device management" })).toContainText("Unknown");
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
});

test("a missing login region follows verified settings requests without replacing an existing region", async ({ page, baseURL }) => {
  const path = "/en-GB/account/my-learning/settings";
  const account = { email: `settings-refresh-${Date.now()}@example.test`, password: "Passw0rd!123" };
  const signup = await page.request.post("/api/auth/register", {
    data: { ...account, nickname: "Settings Refresh", termsAccepted: true },
  });
  expect(signup.ok()).toBe(true);
  const row = page.getByRole("row").filter({ hasText: "Mac · Chrome" });
  await page.goto(path);
  await expect(row).toContainText("Unknown");

  const verified = { "x-lg-login-geo-edge-token": "test-only-location-edge-token-2026" };
  const checkRsc = async (region: string) => {
    const response = await page.request.get(path, { headers: { ...verified, "cloudfront-viewer-country": region, rsc: "1" } });
    expect(response.ok()).toBe(true);
    expect(response.headers()["content-type"]).toContain("text/x-component");
    expect(response.headers()["cache-control"]).toContain("no-store");
    const payload = await response.text();
    expect(payload.includes(`"countryCode":"${region}"`)).toBe(true);
    const marker = verified["x-lg-login-geo-edge-token"];
    if (process.env.PORTAL_E2E_LOCAL_BUILD === "1") {
      expect(payload.includes(marker)).toBe(false);
    } else {
      // Next dev traces the resolved headers() iterable in React's server debug data.
      // Only its exact standalone header tuple may contain this local test marker.
      const traceEntry = JSON.stringify(["x-lg-login-geo-edge-token", marker]);
      const matches = payload.split("\n").filter(line => line.includes(marker));
      expect(matches.every(line => line.replace(/^[a-f0-9]+:/, "") === traceEntry)).toBe(true);
    }
  };
  await Promise.all([checkRsc("HK"), checkRsc("JP")]);
  let country = "CN";
  await page.route(url => url.origin === baseURL && url.pathname.endsWith("/account/my-learning/settings"), async route => {
    const headers = route.request().headers();
    if (country) Object.assign(headers, verified, { "cloudfront-viewer-country": country });
    await route.continue({ headers });
  });
  await page.reload();
  await expect(row).toContainText("China");
  await page.goto("/zh-CN/account/my-learning/settings");
  await expect(row).toContainText("中国");
  country = "JP";
  await page.reload();
  await expect(row).toContainText("日本");
  country = "";
  await page.reload();
  await expect(row).toContainText("未知");

  const login = await page.request.post("/api/auth/login", {
    data: account, headers: { ...verified, "cloudfront-viewer-country": "CN" },
  });
  expect(login.ok()).toBe(true);
  country = "JP";
  await page.goto(path);
  await expect(row).toContainText("China");
  await page.goto("/zh-CN/account/my-learning/settings");
  await expect(row).toContainText("中国");
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
  country = "";
  const other = await page.request.post("/api/auth/register", {
    data: { ...account, email: `other-${account.email}`, nickname: "Other Learner", termsAccepted: true },
  });
  expect(other.ok()).toBe(true);
  await page.reload();
  await expect(row).toContainText("未知");
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
});

test("Personal Settings recovers the current browser when the edge strips User-Agent", async ({ page, baseURL }) => {
  const headers = { "user-agent": "Amazon CloudFront", "cloudfront-viewer-country": "CN" };
  await page.route(url => url.origin === baseURL, async route => {
    await route.continue({ headers: { ...route.request().headers(), ...headers } });
  });
  const path = "/en-GB/account/my-learning/settings";
  const credentials = { email: `settings-proxy-${Date.now()}@example.test`, password: "Passw0rd!123" };
  const registration = await page.request.post("/api/auth/register", {
    data: { ...credentials, nickname: "Proxy Learner", termsAccepted: true }, headers,
  });
  expect(registration.ok()).toBe(true);
  await page.goto(path);
  const devices = page.getByRole("table", { name: "Device management" });
  await expect(devices.getByRole("row").filter({ hasText: "Mac · Chrome" })).toContainText("Unknown");
  expect(await page.evaluate(() => navigator.userAgent)).toBe(mac);
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);

  const login = `/en-GB/portal/sign-in?${new URLSearchParams({ step: "password", email: credentials.email, returnTo: path })}`;
  await page.goto(login);
  await page.locator('input[autocomplete="current-password"]').fill(credentials.password);
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(path + "$"));
  const persistedLogin = await page.request.get(path, { headers });
  expect(await persistedLogin.text()).toContain("Mac · Chrome");
  await expect(devices.getByRole("row").filter({ hasText: "Mac · Chrome" })).toContainText("Unknown");
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);

  await page.goto(`/en-GB/portal/sign-up?${new URLSearchParams({ returnTo: path })}`);
  await page.locator('input[autocomplete="name"]').fill("Proxy Register");
  await page.locator('input[autocomplete="email"]').fill(`settings-signup-proxy-${Date.now()}@example.test`);
  await page.locator('input[autocomplete="new-password"]').fill(credentials.password);
  await page.locator('input[name="termsAccepted"]').check();
  await page.locator('button[type="submit"]').click();
  await expect(page).toHaveURL(new RegExp(path + "$"));
  const persistedSignup = await page.request.get(path, { headers });
  expect(await persistedSignup.text()).toContain("Mac · Chrome");
  await expect(devices.getByRole("row").filter({ hasText: "Mac · Chrome" })).toContainText("Unknown");
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
});

test("Google OAuth landing completes a proxied device before opening Personal Settings", async ({ page, browser, baseURL }) => {
  const proxy = { "user-agent": "Amazon CloudFront", "cloudfront-viewer-country": "CN" };
  await page.route(url => url.origin === baseURL, async route => {
    await route.continue({ headers: { ...route.request().headers(), ...proxy } });
  });
  const completion = page.waitForResponse(response =>
    response.url().endsWith("/api/auth/me") && response.request().method() === "PATCH" && response.status() === 204);
  await page.goto("/api/auth/google?locale=en-GB&returnTo=%2Fen-GB%2Fportal%2Fstudy-groups", { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/en-GB\/portal\/study-groups$/);
  await completion;

  const second = await browser.newContext({ baseURL, userAgent: "Mozilla/5.0 (iPhone) Version/18.0 Mobile/15E148 Safari/604.1" });
  try {
    const login = await second.request.get("/api/auth/google?locale=en-GB", { maxRedirects: 0 });
    expect(login.status()).toBe(307);
    const settings = await second.request.get("/en-GB/account/my-learning/settings");
    expect(await settings.text()).toContain("Mac · Chrome");
    expect(await settings.text()).toContain("iPhone · Safari");
    const third = await browser.newContext({ baseURL, userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0" });
    try {
      expect((await third.request.get("/api/auth/google?locale=en-GB", { maxRedirects: 0 })).status()).toBe(307);
      const tab = await third.newPage();
      await tab.goto("/en-GB/account/my-learning/settings");
      const rows = tab.getByRole("table", { name: "Device management" }).locator("tbody tr");
      await expect(rows).toHaveCount(3);
      await expect(rows.getByRole("cell")).toHaveText([
        "PC", "Mac · Chrome", "Unknown", "PC", "Windows · Chrome", "Unknown", "Mobile", "iPhone · Safari", "Unknown",
      ]);
      expect((await third.request.post("/api/auth/logout")).ok()).toBe(true);
    } finally {
      await third.close();
    }
    expect((await second.request.post("/api/auth/logout")).ok()).toBe(true);
  } finally {
    await second.close();
  }
  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
});
