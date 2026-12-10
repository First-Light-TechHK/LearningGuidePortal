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
