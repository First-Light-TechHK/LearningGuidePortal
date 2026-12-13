import { expect, test } from "playwright/test";
import "../integration/helpers/preload-native-modules";
import { getMessages } from "../../lib/i18n/messages";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

const PASSWORD = "Passw0rd!123";

test("header sign-in returns to the source page including query and hash", async ({ page }) => {
  const source = "/en-GB/portal/courses?category=science&sort=title#courses";
  await page.route("**/api/auth/check-email", route => route.fulfill({ json: { ok: true, data: { exists: true, pending: false } } }));
  await page.route("**/api/auth/login", route => route.fulfill({ json: { ok: true } }));
  await page.goto(source);
  const login = page.locator(".portal-header-link").first();
  await expect(login).toHaveAttribute("href", `/en-GB/portal/sign-in?returnTo=${encodeURIComponent(source)}`);
  await login.click();
  await expect(page.locator(".portal-header-link").first()).toHaveAttribute("href", `/en-GB/portal/sign-in?returnTo=${encodeURIComponent(source)}`);
  await page.locator('input[type="email"]').fill("return-test@example.test");
  await page.locator(".auth-entry-form button[type=submit]").click();
  await page.waitForURL(url => url.searchParams.get("step") === "password");
  await page.waitForLoadState("networkidle");
  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  expect(new URL(page.url()).searchParams.get("returnTo")).toBe(source);
  await page.locator("button.auth-submit").click();
  await page.waitForURL(url => url.pathname + url.search + url.hash === source);
});

test("Remember password restores credentials after logout and clears on opt-out", async ({ page }) => {
  const email = "remember-test@example.test";
  await page.route("**/api/auth/login", route => route.fulfill({ json: { ok: true } }));
  await page.goto("/en-GB/portal/sign-in?step=password&returnTo=/en-GB/portal");
  await expect(page.locator(".portal-header-link").first()).toHaveAttribute("href", "/en-GB/portal/sign-in?returnTo=%2Fen-GB%2Fportal");
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[autocomplete="current-password"]').fill(PASSWORD);
  await page.getByRole("checkbox", { name: "Keep me signed in" }).check();
  await page.locator('button[type="submit"], button.auth-submit').click();
  await page.waitForURL("**/en-GB/portal");
  await page.request.post("/api/auth/logout");
  await page.goto("/en-GB/portal/sign-in?step=password");
  await expect(page.locator('input[type="email"]')).toHaveValue(email);
  // The password is never kept in browser storage (plain-text password, 2026-11-03).
  await expect(page.locator('input[autocomplete="current-password"]')).toHaveValue("");
  expect(await page.evaluate(() => window.localStorage.getItem("learning-guide.remembered-credentials"))).not.toContain(PASSWORD);
  await expect(page.getByRole("checkbox", { name: "Keep me signed in" })).toBeChecked();
  await page.getByRole("checkbox", { name: "Keep me signed in" }).uncheck();
  await page.reload();
  await expect(page.locator('input[type="email"]')).toHaveValue("");
  await expect(page.locator('input[autocomplete="current-password"]')).toHaveValue("");
  await expect(page.getByRole("checkbox", { name: "Keep me signed in" })).not.toBeChecked();
});

test("a remembered row from before the fix that still holds a password is removed", async ({ page }) => {
  await page.goto("/en-GB/portal/sign-in?step=password");
  await page.evaluate((password) => window.localStorage.setItem("learning-guide.remembered-credentials", JSON.stringify({
    email: "legacy-remember@example.test",
    password,
    expiresAt: Date.now() + 60_000
  })), PASSWORD);
  await page.reload();
  await expect(page.locator('input[autocomplete="current-password"]')).toHaveValue("");
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("learning-guide.remembered-credentials"))).toBeNull();
});

test("the remembered email expires after 30 minutes", async ({ page }) => {
  await page.goto("/en-GB/portal/sign-in?step=password");
  await page.evaluate(() => window.localStorage.setItem("learning-guide.remembered-credentials", JSON.stringify({
    email: "expired-remember@example.test",
    expiresAt: Date.now() - 1
  })));
  await page.reload();
  await expect(page.locator('input[type="email"]')).toHaveValue("");
  await expect(page.locator('input[autocomplete="current-password"]')).toHaveValue("");
  await expect(page.getByRole("checkbox", { name: "Keep me signed in" })).not.toBeChecked();
  await expect.poll(() => page.evaluate(() => window.localStorage.getItem("learning-guide.remembered-credentials"))).toBeNull();
});

test("check-email redirects to the activation success page after the address is verified", async ({ page }) => {
  const email = "activated@example.test";
  await page.route("**/api/auth/check-email", route => route.fulfill({ json: { ok: true, data: { exists: true, pending: false } } }));
  await page.goto(`/en-GB/portal/check-email?email=${encodeURIComponent(email)}`);
  await page.waitForURL(url => url.pathname === "/en-GB/portal/verify-email"
    && url.searchParams.get("email") === email && url.searchParams.get("returnTo") === "/en-GB/portal");
});

test("an unverified sign-in and copied legacy resend URL do not send email automatically", async ({ page }) => {
  const email = "pending@example.test";
  let resendRequests = 0;
  await page.route("**/api/auth/check-email", route => route.fulfill({ json: { ok: true, data: { exists: true, pending: true } } }));
  await page.route("**/api/auth/resend-verification", route => { resendRequests += 1; return route.fulfill({ json: { ok: true, data: { accepted: true, retryAfter: 60 } } }); });
  await page.goto("/en-GB/portal/sign-in");
  await page.locator('input[type="email"]').fill(email);
  await page.locator(".auth-entry-form button[type=submit]").click();
  await page.waitForURL(url => url.pathname === "/en-GB/portal/check-email" && url.searchParams.get("email") === email && !url.searchParams.has("resend"));
  await page.goto(`/en-GB/portal/check-email?email=${encodeURIComponent(email)}&resend=1`);
  await page.waitForTimeout(250);
  expect(resendRequests).toBe(0);
});

const publicPaths = [
  "/en-GB/portal",
  "/zh-CN/portal",
  "/en-GB/portal/courses",
  "/zh-CN/portal/courses",
  "/en-GB/portal/courses/epicureanism",
  "/en-GB/portal/courses/epicureanism/public-lesson",
];

test.describe("E2E-B1-001", () => {
  test("public pages return 200; unauthenticated study/events does not grant access", async ({ request }) => {
    for (const route of publicPaths) {
      expect((await request.get(route)).status(), route).toBe(200);
    }
    const write = await request.post("/api/study/events", {
      data: {
        courseId: "epicureanism",
        lessonId: "pleasure-and-the-good-life",
        event: "complete",
        seconds: 60,
        clientEventId: `visitor-${Date.now()}`,
      },
    });
    expect(write.status(), "unauthenticated study/events must not open access").not.toBe(200);
  });

  test("a visitor can open course details from a course card", async ({ page }) => {
    await page.goto("/en-GB/portal/courses");
    await page.locator('.portal-course-card:has(a.portal-course-link[href="/en-GB/portal/courses/epicureanism"])').click({ position: { x: 40, y: 40 } });
    await expect(page).toHaveURL(/\/en-GB\/portal\/courses\/epicureanism$/);
    await expect(page.locator('[data-course-title="Epicureanism"]')).toBeVisible();
    await page.goto("/en-GB/portal");
    const homeCard = page.locator('.home-course-card').first();
    const homeCourseHref = await homeCard.locator('a.home-course-link').getAttribute('href');
    expect(homeCourseHref).toBeTruthy();
    const expectedHomeCourseUrl = new URL(homeCourseHref!, page.url()).toString();
    await homeCard.click({ position: { x: 40, y: 40 } });
    await expect(page).toHaveURL(expectedHomeCourseUrl);
  });

  test("pricing selects the category of the source course", async ({ page }) => {
    await page.goto("/en-GB/subscription?courseId=quintus-horatius-flaccus");
    await expect(page.locator('.pricing-design-card').last().locator('.pricing-category-switch button', { hasText: 'European Humanities' })).toHaveAttribute('aria-pressed', 'true');
  });
});

test.describe("E2E-B1-002", () => {
  test("verification success does not create a session", async () => {
    const originalCwd = process.cwd();
    const originalFlag = process.env.EMAIL_VERIFICATION_REQUIRED;
    const isolatedCwd = await mkdtemp(path.join(tmpdir(), "learning-guide-e2e-002-"));
    process.env.EMAIL_VERIFICATION_REQUIRED = "1";
    process.chdir(isolatedCwd);
    try {
      const store = await import("../../services/productStore");
      const user = await store.registerUser({
        email: `e2e-002-${Date.now()}@example.test`,
        password: PASSWORD,
        nickname: "E2E Learner",
        locale: "en-GB",
      });
      expect(user.status).toBe("pending");
      const token = await store.issueEmailVerificationToken(user.id);
      const activated = await store.verifyEmailToken(token);
      expect(activated.status).toBe("active");
      expect(activated.emailVerifiedAt).toBeTruthy();
      const data = await store.ensureProductData();
      expect(data.sessions.filter((session) => session.userId === user.id)).toEqual([]);
      expect(await store.getUserBySessionToken(undefined)).toBeNull();
    } finally {
      process.chdir(originalCwd);
      if (originalFlag === undefined) delete process.env.EMAIL_VERIFICATION_REQUIRED;
      else process.env.EMAIL_VERIFICATION_REQUIRED = originalFlag;
      await rm(isolatedCwd, { recursive: true, force: true });
    }
  });
});

test.describe("E2E-B1-003", () => {
  test("verify-email succeeds without a session; token replay returns 400", async () => {
    const originalCwd = process.cwd();
    const originalFlag = process.env.EMAIL_VERIFICATION_REQUIRED;
    const isolatedCwd = await mkdtemp(path.join(tmpdir(), "learning-guide-e2e-003-"));
    process.env.EMAIL_VERIFICATION_REQUIRED = "1";
    process.chdir(isolatedCwd);
    try {
      const store = await import("../../services/productStore");
      const { POST: verifyEmail } = await import("../../app/api/auth/verify-email/route");
      const user = await store.registerUser({
        email: `e2e-003-${Date.now()}@example.test`,
        password: PASSWORD,
        nickname: "E2E Learner",
        locale: "en-GB",
      });
      const token = await store.issueEmailVerificationToken(user.id);
      const first = await verifyEmail(new Request("http://127.0.0.1/api/auth/verify-email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }));
      expect(first.status).toBe(200);
      expect(first.headers.get("set-cookie") || "").not.toContain("learning_guide_session");
      const data = await store.ensureProductData();
      expect(data.sessions.filter((session) => session.userId === user.id)).toEqual([]);

      const replay = await verifyEmail(new Request("http://127.0.0.1/api/auth/verify-email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      }));
      expect(replay.status).toBe(400);
      expect((await replay.json()).code).toBe("VERIFICATION_TOKEN_INVALID");
      await expect(store.verifyEmailToken(token)).rejects.toThrow(/invalid or has expired/i);
    } finally {
      process.chdir(originalCwd);
      if (originalFlag === undefined) delete process.env.EMAIL_VERIFICATION_REQUIRED;
      else process.env.EMAIL_VERIFICATION_REQUIRED = originalFlag;
      await rm(isolatedCwd, { recursive: true, force: true });
    }
  });
});


for (const locale of ["en-GB", "zh-CN"] as const) {
  test(`Preview first login returns to the original course detail (${locale})`, async ({ page, request }) => {
    test.skip(Boolean(process.env.CI), "Uses the local verified-account fixture without sending email.");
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
