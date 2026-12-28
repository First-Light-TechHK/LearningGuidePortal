import { expect, test, type Request } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { expectError } from "./helpers/expect-error";

const PASSWORD = "Passw0rd!123";
const COURSE_ID = "epicureanism";
const LESSON_ID = "pleasure-and-the-good-life";
const tutorMessage = { courseId: COURSE_ID, lessonId: LESSON_ID, message: "hello" };

function isLoginPost(request: Request) {
  return request.method() === "POST" && new URL(request.url()).pathname === "/api/auth/login";
}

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
  test(`Sign-in cannot accept input before the form is interactive (${locale})`, async ({ page }) => {
    for (const { query, field } of [
      { query: "", field: '.auth-entry-form input[type="email"]' },
      { query: "?step=password", field: '.auth-credential-form input[autocomplete="current-password"]' },
    ]) {
      // Deliver the real server HTML first, then release the browser scripts explicitly.
      let release!: () => void;
      const scripts = new Promise<void>(resolve => { release = resolve; });
      const pattern = "**/_next/static/**";
      await page.route(pattern, async route => {
        if (route.request().resourceType() === "script") await scripts;
        await route.continue();
      });
      const input = page.locator(field);
      const submit = page.locator(".portal-form button[type=submit]");
      try {
        await page.goto(`/${locale}/portal/sign-in${query}`, { waitUntil: "commit" });
        await expect(input).toBeVisible();
        await expect(input).toBeDisabled();
        await expect(submit).toBeDisabled();
      } finally {
        release();
        await page.waitForLoadState("load");
        await page.unroute(pattern);
      }
      await expect(input).toBeEditable();
      await expect(submit).toBeEnabled();
    }
  });

  test(`Preview first login returns to the original course detail (${locale})`, async ({ page, request }) => {
    const email = `preview-return-${locale.toLowerCase()}-${Date.now()}@example.test`;
    const registered = await request.post("/api/auth/register", { data: { termsAccepted: true, email, password: PASSWORD, nickname: "Preview Learner", locale } });
    expect(registered.ok()).toBe(true);
    expect((await registered.json()).data.verificationRequired).not.toBe(true);
    const destination = `/${locale}/portal/courses/epicureanism`;
    let loginRequests = 0;
    page.on("request", req => { if (isLoginPost(req)) loginRequests++; });
    await page.goto(destination);
    // A fresh visitor chooses the essential cookies before proceeding to login.
    await page.getByRole("button", { name: getMessages(locale).legal.rejectOptional }).click();
    const preview = page.locator('[data-course-cta-link="start_preview"]');
    // The streamed response can leave a hidden suspense segment in the DOM
    // until React finishes the handoff. Require one visible action and wait
    // for the temporary duplicate to disappear before the strict link check.
    await expect(preview.filter({ visible: true })).toHaveCount(1);
    await expect(preview).toHaveCount(1);
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("href", `/${locale}/portal/sign-in?returnTo=${encodeURIComponent(destination)}`);
    await preview.click();
    await page.locator('.auth-entry-form input[type="email"]').fill(email);
    await page.locator(".auth-entry-form button[type=submit]").click();
    const form = page.locator(".auth-credential-form");
    const password = form.locator('input[autocomplete="current-password"]');
    const submit = form.locator("button.auth-submit");
    await expect(password).toBeVisible();
    expect(new URL(page.url()).searchParams.get("returnTo")).toBe(destination);
    const submitPassword = async (value: string) => {
      await password.fill(value);
      const [response] = await Promise.all([
        page.waitForResponse(response => isLoginPost(response.request())),
        submit.click(),
      ]);
      return response;
    };
    const rejected = await submitPassword("WrongPassword123!");
    expect(rejected.status()).toBe(401);
    expect(await rejected.json()).toMatchObject({ ok: false, code: "AUTHENTICATION_FAILED" });
    expect(loginRequests).toBe(1);
    const error = form.getByRole("alert");
    await expect(error).toBeVisible();
    await expect(error).toHaveText(getMessages(locale).auth.authenticationFailed);
    expect(new URL(page.url()).searchParams.get("step")).toBe("password");
    const expectLearnerMenu = async () => {
      // React can retain a hidden, streamed copy briefly on return and reload.
      const menu = page.locator(".account-menu-trigger");
      await expect(menu.filter({ visible: true })).toHaveCount(1);
      await expect(menu).toHaveCount(1);
      await expect(menu).toBeVisible();
      await expect(menu).toHaveAccessibleName(getMessages(locale).portal.accountMenu.replace("{name}", "Preview Learner"));
    };
    const accepted = await submitPassword(PASSWORD);
    expect(accepted.status()).toBe(200);
    await page.waitForURL(url => url.pathname === destination && !url.search);
    await expectLearnerMenu();
    await expect(page.locator(".auth-entry-form, .auth-credential-form")).toHaveCount(0);
    expect((await (await page.request.get("/api/auth/me")).json()).user.email).toBe(email);
    expect(loginRequests).toBe(2); // One rejected attempt, then one successful login.
    await page.reload();
    await expectLearnerMenu();
    await page.goto(`/${locale}/portal/sign-in?returnTo=${encodeURIComponent(destination)}`);
    await page.waitForURL(url => url.pathname === destination && !url.search);
    await expectLearnerMenu();
    expect(loginRequests).toBe(2);
  });
}
