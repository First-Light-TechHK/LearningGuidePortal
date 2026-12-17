import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";

async function openForm(page: Page, path: string, rejectOptional: string) {
  await page.goto(path, { waitUntil: "networkidle" });
  const essential = page.getByRole("button", { name: rejectOptional });
  if (await essential.isVisible()) await essential.click();
}

async function submit(page: Page, action: "register" | "login", size: number) {
  const [response] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === "/api/auth/" + action && r.request().method() === "POST"),
    page.locator("form.auth-credential-form button[type=submit]").click()
  ]);
  expect(response.request().postDataJSON().password.length).toBe(size);
  expect(response.status()).toBe(200);
  await page.waitForURL(url => !url.pathname.endsWith(action === "register" ? "/sign-up" : "/sign-in"));
  const me = await page.request.get("/api/auth/me");
  expect(me.ok()).toBe(true);
  return (await me.json()).user.id;
}

// Only the local demo project supplies a disposable account store with mail disabled.
for (const size of [8, 18, 30, 31, 38, 72]) {
  const locale = [8, 31, 72].includes(size) ? "zh-CN" : "en-GB";
  test(`A01 register and sign in from another browser context with ${size} units (${locale})`, async ({ page, browser, baseURL }) => {
    const email = "roundtrip-" + randomUUID() + "@example.test";
    const password = locale === "zh-CN" ? " " + "中".repeat(size - 4) + "🌱 " : "A1!" + "b".repeat(size - 3);
    const copy = getMessages(locale);
    const portal = "/" + locale + "/portal/";
    await openForm(page, portal + "sign-up", copy.legal.rejectOptional);
    const form = page.locator("form.auth-sign-up");
    await form.locator('input[autocomplete="name"]').fill("Orbit Reader");
    await form.locator('input[type="email"]').fill(email);
    await form.locator('input[autocomplete="new-password"]').fill(password);
    await form.locator('input[name="termsAccepted"]').check();
    const userId = await submit(page, "register", size);
    expect(userId).toBeTruthy();

    const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    try {
      const returning = await context.newPage();
      await openForm(returning, portal + "sign-in", copy.legal.rejectOptional);
      await returning.locator('input[type="email"]').fill(email);
      await returning.locator(".auth-entry-form button[type=submit]").click();
      await returning.waitForURL(url => url.searchParams.get("step") === "password", { waitUntil: "networkidle" });
      const field = returning.locator('input[autocomplete="current-password"]');
      if (locale === "en-GB") await field.pressSequentially(password);
      else await field.fill(password);
      expect((await field.inputValue()).length).toBe(size);
      expect(await submit(returning, "login", size)).toBe(userId);
    } finally {
      await context.close();
    }
  });
}
