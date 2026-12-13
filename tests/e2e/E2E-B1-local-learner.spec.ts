import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { expectError } from "./helpers/expect-error";

const PASSWORD = "Passw0rd!123";
const COURSE_ID = "epicureanism";
const LESSON_ID = "pleasure-and-the-good-life";
const tutorMessage = { courseId: COURSE_ID, lessonId: LESSON_ID, message: "hello" };

test.beforeEach(async ({ request, baseURL }) => {
  const { hostname } = new URL(baseURL!);
  expect(["127.0.0.1", "localhost", "[::1]"]).toContain(hostname);
  // Only create a learner against a local fixture with delivery disabled.
  const config = await request.get("/api/health/config");
  expect(config.status()).toBe(200);
  expect(await config.json()).toMatchObject({
    storage: "local", courseSource: "store", authentication: { emailVerification: "disabled" },
  });
});

test("signed-in without entitlement: malformed study 400, valid study and tutor 403", async ({ request, baseURL }) => {
  const { origin } = new URL(baseURL!);
  const email = `e2e-009-${Date.now()}@example.test`;
  const registered = await request.post("/api/auth/register", {
    data: { termsAccepted: true, email, password: PASSWORD, nickname: "E2E User", locale: "en-GB" },
  });
  expect(registered.status()).toBe(200);
  expect(await registered.json()).toMatchObject({ ok: true, data: { user: { email }, verificationRequired: false } });
  const entitlements = await request.get(`/api/entitlements/check?courseId=${COURSE_ID}`);
  expect(entitlements.status()).toBe(200);
  expect(await entitlements.json()).toMatchObject({ ok: true, entitlement: { allowed: false } });
  const malformed = await request.post("/api/study/events", {
    data: { courseId: COURSE_ID, lessonId: LESSON_ID, event: "open", seconds: 1 },
  });
  await expectError(malformed, 400, "Course, lesson, event and client event id are required.");
  const study = await request.post("/api/study/events", {
    data: {
      courseId: COURSE_ID,
      lessonId: LESSON_ID,
      event: "open",
      seconds: 1,
      clientEventId: `no-entitlement-${Date.now()}`,
    },
  });
  const tutor = await request.post("/api/ai-tutor", {
    headers: { origin },
    data: tutorMessage,
  });
  await expectError(study, 403, "Course access is required.");
  await expectError(tutor, 403, "Course access is required.");
});

for (const locale of ["en-GB", "zh-CN"] as const) {
  test(`Preview first login returns to the original course detail (${locale})`, async ({ page, request }) => {
    const email = `preview-return-${locale.toLowerCase()}-${Date.now()}@example.test`;
    const registered = await request.post("/api/auth/register", { data: { termsAccepted: true, email, password: PASSWORD, nickname: "Preview Learner", locale } });
    expect(registered.ok()).toBe(true);
    expect((await registered.json()).data.verificationRequired).not.toBe(true);
    const destination = `/${locale}/portal/courses/epicureanism`;
    let loginRequests = 0;
    page.on("request", req => { if (new URL(req.url()).pathname === "/api/auth/login") loginRequests++; });
    await page.goto(destination);
    // A fresh visitor chooses the essential cookies before proceeding to login.
    await page.getByRole("button", { name: getMessages(locale).legal.rejectOptional }).click();
    const preview = page.locator('[data-course-cta-link="start_preview"]');
    await expect(preview).toHaveAttribute("href", `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(destination)}`);
    await preview.click();
    await page.locator('.auth-entry-form input[type="email"]').fill(email);
    await page.locator(".auth-entry-form button[type=submit]").click();
    await expect(page.locator('input[autocomplete="current-password"]')).toBeVisible();
    expect(new URL(page.url()).searchParams.get("returnTo")).toBe(destination);
    await page.locator('input[autocomplete="current-password"]').fill("WrongPassword123!");
    await page.locator("button.auth-submit").click();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(new URL(page.url()).searchParams.get("step")).toBe("password");
    await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
    await page.locator("button.auth-submit").click();
    await page.waitForURL(url => url.pathname === destination && !url.search);
    await expect(page.locator(".account-menu-trigger")).toBeVisible();
    await expect(page.locator(".auth-entry-form, .auth-credential-form")).toHaveCount(0);
    expect((await (await page.request.get("/api/auth/me")).json()).user.email).toBe(email);
    expect(loginRequests).toBe(2); // One rejected attempt, then one successful login.
    await page.reload();
    await expect(page.locator(".account-menu-trigger")).toBeVisible();
    await page.goto(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(destination)}`);
    await page.waitForURL(url => url.pathname === destination && !url.search);
    await expect(page.locator(".account-menu-trigger")).toBeVisible();
  });
}
