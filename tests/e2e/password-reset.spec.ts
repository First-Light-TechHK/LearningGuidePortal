import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";

for (const locale of ["en-GB", "zh-CN"] as const) {
  test(`password reset request and success preserve the source in ${locale}`, async ({ page }) => {
    const returnTo = `/${locale}/subscription?term=12#plans`;
    await page.route("**/api/auth/password-reset/request", async route => {
      expect(route.request().postDataJSON()).toMatchObject({ email: "reset@example.test", returnTo, locale });
      await route.fulfill({ json: { ok: true, retryAfter: 60, resetUrl: null } });
    });
    await page.goto(`/${locale}/portal/sign-in?step=password&email=reset%40example.test&returnTo=${encodeURIComponent(returnTo)}`);
    await page.waitForLoadState("networkidle");
    await page.locator('.auth-options a').click();
    await page.waitForLoadState("networkidle");
    await expect(page.locator('input[type="email"]')).toHaveValue("reset@example.test");
    await page.locator("form button").click();
    await page.waitForURL("**/portal/password-reset-sent?**");
    await expect(page.locator("form button")).toBeDisabled();
    expect(new URL(page.url()).searchParams.get("returnTo")).toBe(returnTo);
    const submitted: string[] = [];
    await page.route("**/api/auth/password-reset/confirm", route => {
      submitted.push(route.request().postDataJSON().newPassword);
      return route.fulfill({ json: { ok: true } });
    });
    await page.goto(`/${locale}/portal/reset-password?token=fake-ui-token&returnTo=${encodeURIComponent(returnTo)}`);
    await page.waitForLoadState("networkidle");
    const inputs = page.locator('input[type="password"]');
    const copy = getMessages(locale).auth;
    for (const [value, message] of [['1234567', copy.passwordTooShort], ['a'.repeat(73), copy.passwordTooLong.replace('{max}', '72')]]) {
      await inputs.first().fill(value);
      await inputs.last().fill(value);
      await page.locator('form button').click();
      await expect(inputs.first()).toHaveValue(value);
      await expect(inputs.first()).toHaveJSProperty('validationMessage', message);
      expect(submitted).toHaveLength(0);
    }
    const next = ' ' + '中'.repeat(70) + ' ';
    await inputs.first().fill(next);
    await page.locator('input[type="password"]').nth(1).fill("Mismatch-password");
    await page.locator("form button").click();
    await expect(page.locator("form [role=alert]")).toBeVisible();
    expect(submitted).toHaveLength(0);
    await inputs.last().fill(next);
    await page.locator("form button").click();
    await expect(inputs).toHaveCount(0);
    expect(submitted).toEqual([next]);
    await expect(page.locator("section.portal-form [role=status]")).toBeVisible();
    expect(new URL(page.url()).searchParams.has("token")).toBe(false);
    await page.locator("section.portal-form a").click();
    await page.waitForURL("**/portal/sign-in?**");
    expect(new URL(page.url()).searchParams.get("returnTo")).toBe(returnTo);
  });
}
