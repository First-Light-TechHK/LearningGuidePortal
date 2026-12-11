import { expect, test } from "playwright/test";

const mac = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

test.use({ userAgent: mac });

test("Personal Settings lists the signed-in device in both languages", async ({ page }) => {
  const registration = await page.request.post("/api/auth/register", {
    data: { email: `settings-device-${Date.now()}@example.test`, password: "Passw0rd!123",
      nickname: "Device Learner", termsAccepted: true },
  });
  expect(registration.status()).toBe(200);
  await page.goto("/en-GB/account/my-learning/settings");
  await expect(page.getByRole("heading", { name: "Personal settings", exact: true })).toBeVisible();
  const devices = page.getByRole("table", { name: "Device management" });
  await expect(devices).toBeVisible();
  await expect(devices.getByRole("row").filter({ hasText: "Mac · Chrome" })).toContainText("Unknown");
  await expect(devices.getByRole("row").filter({ hasText: "Mobile" })).toContainText("None");

  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/zh-CN/account/my-learning/settings");
  const chinese = page.getByRole("table", { name: "设备管理" });
  await expect(chinese.getByRole("row").filter({ hasText: "Mac · Chrome" })).toContainText("未知");
  await expect(chinese.getByRole("row").filter({ hasText: "移动设备" })).toContainText("无");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(321);

  expect((await page.request.post("/api/auth/logout")).ok()).toBe(true);
  await page.goto("/en-GB/account/my-learning/settings");
  await expect(page).toHaveURL(/\/portal\/sign-in/);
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
