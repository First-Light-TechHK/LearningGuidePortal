import { expect, test } from "playwright/test";
import { expectSingleVisible } from "./helpers/expect-single-visible";
import "../integration/helpers/preload-native-modules";
import { useLocalStore } from "./helpers/local-store";
import { getMessages } from "../../lib/i18n/messages";
import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

useLocalStore();

const PASSWORD = "Passw0rd!123";

for (const [locale, heading, createAccount] of [["en-GB", "Sign in", "Create an account"], ["zh-CN", "登录", "创建账号"]] as const) {
  test(`About opens the home Why Us section in the current language (${locale})`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
    const home = `/${locale}/portal`;
    for (const [route, width] of [["/sign-in", 1440], ["/faq", 320], ["", 390]] as const) {
      await page.setViewportSize({width, height: 844});
      await page.goto(home + route);
      const about = page.locator("header .portal-nav").getByRole("link", { name: locale === "en-GB" ? "About" : "关于我们", exact: true });
      await expect(about).toHaveText(locale === "en-GB" ? "About" : "关于我们");
      await expect(about).toHaveAttribute("href", home + "#why-us");
      await about.click();
      await expect(page).toHaveURL(home + "#why-us");
      await expect.poll(() => page.locator("#why-us").evaluate(el => Math.abs(el.getBoundingClientRect().top))).toBeLessThan(2);
      await page.screenshot({path: test.info().outputPath(`about-${locale}-${width}.png`)});
    }
  });

  test(`sign-in shows the Portal logo and links to registration (${locale})`, async ({ page }) => {
    const messages = getMessages(locale);
    const source = `/${locale}/portal/courses?category=science#courses`;
    const returnTo = encodeURIComponent(source);
    const signIn = `/${locale}/portal/sign-in?returnTo=${returnTo}`;
    const signUp = `/${locale}/portal/sign-up?returnTo=${returnTo}`;
    await page.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      for (const entry of [signIn, `${signIn}&step=password`]) {
        await page.goto(entry);
        const logo = page.locator("header .portal-brand-mark img");
        await expect(logo).toBeVisible();
        await expect.poll(() => logo.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
        await expect(page.locator("header .portal-brand")).toHaveAttribute("href", `/${locale}/portal`);

        const card = page.locator(".portal-auth-card");
        await expect(card.getByRole("heading", { level: 1 })).toHaveText(heading);
        await expect(card.locator(".auth-entry-brand, img[src*='figma-signin-cap']")).toHaveCount(0);
        await expect(card.getByText(messages.brand, { exact: true })).toHaveCount(0);
        await page.screenshot({ path: test.info().outputPath(`${locale}-${width}-${entry === signIn ? "email" : "password"}.png`), fullPage: true });
        await expect(card.getByText(messages.auth.backToPortal, { exact: true })).toHaveCount(0);
        const registration = card.getByRole("link", { name: createAccount, exact: true });
        await expect(registration).toHaveAttribute("href", signUp);
        await registration.click();
        await expect(page).toHaveURL(url => url.pathname === `/${locale}/portal/sign-up` && url.searchParams.get("returnTo") === source);
        await expect(page.getByRole("heading", { name: messages.auth.signUpTitle, exact: true })).toBeVisible();
      }
    }
  });
}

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

for (const [locale, keepSignedIn] of [["en-GB", false], ["zh-CN", true]] as const) {
  test(`remembered account survives sign-out with Keep me signed in ${keepSignedIn ? "on" : "off"} (${locale})`, async ({ page, request }) => {
    test.skip(Boolean(process.env.CI) && process.env.PORTAL_E2E_LOCAL_BUILD !== "1", "Requires a disposable local account");

    const copy = getMessages(locale);
    const email = `remember-${locale.toLowerCase()}-${Date.now()}@example.test`;
    const nickname = "Remembered Learner";
    const home = `/${locale}/portal`;
    const signIn = `${home}/sign-in`;
    const registered = await request.post("/api/auth/register", {
      data: { email, password: PASSWORD, nickname, locale, termsAccepted: true },
    });
    expect(registered.ok()).toBe(true);

    const emailInput = page.locator('input[type="email"]');
    const passwordInput = page.locator('input[autocomplete="current-password"]');
    const remember = page.getByRole("checkbox", { name: copy.auth.keepSignedIn });
    const continueToPassword = page.locator(".auth-entry-form button[type=submit]");
    await page.goto(signIn);
    await emailInput.fill(email);
    await continueToPassword.click();
    await passwordInput.fill(PASSWORD);
    await remember.setChecked(keepSignedIn);
    await page.locator("button.auth-submit").click();
    await page.waitForURL(url => url.pathname === home);
    const session = (await page.context().cookies()).find(cookie => cookie.name === "learning_guide_session");
    expect(session).toBeDefined();
    expect(session!.expires > 0).toBe(keepSignedIn);

    await page.getByRole("button", { name: copy.portal.accountMenu.replace("{name}", nickname) }).click();
    const loggedOut = page.waitForResponse(response => response.url().endsWith("/api/auth/logout")
      && response.request().method() === "POST");
    await page.getByRole("menuitem", { name: copy.learning.signOut, exact: true }).click();
    expect((await loggedOut).ok()).toBe(true);
    await page.clock.setFixedTime(new Date(Date.now() + 31 * 24 * 60 * 60 * 1000));
    await page.locator(".portal-header-link").first().click();
    await expect(page).toHaveURL(url => url.pathname === signIn && !url.searchParams.has("step"));
    expect((await (await page.request.get("/api/auth/me")).json()).user).toBeNull();
    await expect(emailInput).toHaveValue(email);
    await expect(passwordInput).toHaveCount(0);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("learning-guide.remembered-credentials") ?? "null"));
    expect(saved).toEqual({ email });

    await continueToPassword.click();
    await expect(emailInput).toHaveValue(email);
    await expect(passwordInput).toHaveValue("");
    await expect(remember).not.toBeChecked();
    await remember.check();
    await remember.uncheck();

    const otherEmail = "another-learner@example.test";
    await page.goto(`${signIn}?step=password&email=${encodeURIComponent(otherEmail)}`);
    await expect(emailInput).toHaveValue(otherEmail);
    await expect(passwordInput).toHaveValue("");
    await page.goto(signIn);
    await expect(emailInput).toHaveValue(email);
  });
}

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

test("an email saved with the previous expiry still prefills the sign-in form", async ({ page }) => {
  const email = "legacy-email@example.test";
  await page.goto("/en-GB/portal/sign-in");
  await page.evaluate(email => window.localStorage.setItem("learning-guide.remembered-credentials", JSON.stringify({
    email,
    expiresAt: Date.now() - 1
  })), email);
  await page.reload();
  await expect(page.locator('input[type="email"]')).toHaveValue(email);
  await page.goto("/en-GB/portal/sign-in?step=password");
  await expect(page.locator('input[type="email"]')).toHaveValue(email);
  await expect(page.locator('input[autocomplete="current-password"]')).toHaveValue("");
  await expect(page.getByRole("checkbox", { name: "Keep me signed in" })).not.toBeChecked();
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
    await expectSingleVisible(page.locator('[data-course-title="Epicureanism"]'));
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
