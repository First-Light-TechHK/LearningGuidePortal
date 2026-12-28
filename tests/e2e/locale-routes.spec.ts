import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test, type Browser, type BrowserContext, type Page } from "playwright/test";
import { expectSingleVisible } from "./helpers/expect-single-visible";
import { locales, type Locale } from "../../lib/i18n/config";
import { foreignText, renderedText } from "./locale-purity";
import { getMessages, immersive, landmarks, other, redirects, routes, switches, unavailable } from "./locale-routes";
import { COURSE_ID, createGroup, newMember, scheduleSession } from "./study-group-helpers";

type Row = {
  route: string; locale: Locale; state: string; status: "passed" | "failed" | "blocked" | "redirect";
  checks: number; reason?: string;
  landmarks?: Array<{ locale: Locale; expected: string; actual: string }>; destination?: string;
};
const support = "/account/my-learning/support/[id]";
const settings = "/account/my-learning/settings";
const pendingReview = ["/terms-of-service", "/portal/payment/checkout", "/portal/payment/success"];
const switchLabel = { "en-GB": "切换到简体中文", "zh-CN": "Switch to English" };

async function isolate(context: BrowserContext, origin: string) {
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname === "/_next/image" && /^https?:/.test(url.searchParams.get("url") ?? "")) return route.abort();
    return route.continue();
  });
}

async function profile(context: BrowserContext) {
  const response = await context.request.get("/api/me/profile");
  expect(response.status()).toBe(200);
  return (await response.json()).user;
}

async function fixtures(browser: Browser, origin: string, locale: Locale) {
  const browserLocale = other(locale);
  const guest = await browser.newContext({ baseURL: origin, locale: browserLocale });
  const member = await newMember(browser, origin, "locale", "12345", { browserLocale });
  const account = member.context;
  await Promise.all([guest, account].map(context => isolate(context, origin)));
  const group = await createGroup(member, "12345", "12345");
  const session = await scheduleSession(member, group, { title: "67890", startsInMs: 3_600_000, aiTutorEnabled: false });
  const order = (await (await account.request.get("/api/my-learning/orders")).json()).data.orders[0];
  expect(order.status).toBe("paid");
  const catalogue = (await (await guest.request.get("/api/portal/courses")).json()).courses;
  const course = (await (await account.request.get("/api/portal/courses/" + COURSE_ID)).json()).page;
  const materials: string[] = [
    ...catalogue.flatMap((item: { title: string; description: string }) => [item.title, item.description]),
    ...course.syllabus.map((lesson: { title: string }) => lesson.title),
    course.identity.track, order.name,
  ].filter(Boolean);
  const page = await account.newPage();
  const device = await page.evaluate(() => ({ agent: navigator.userAgent, platform: navigator.platform }));
  expect(device.agent).toMatch(/\b(?:HeadlessChrome|Chromium|Chrome)\//);
  const desktop = [
    { pattern: /^Mac/, name: "Mac" },
    { pattern: /^Linux/, name: "Linux" },
    { pattern: /^Win/, name: "Windows" },
  ].find(({ pattern }) => pattern.test(device.platform));
  expect(desktop, "native browser platform").toBeDefined();
  return {
    // Browser locale determines the initial region. UI language only changes its label.
    region: browserLocale === "zh-CN"
      ? { code: "CN", "en-GB": "China", "zh-CN": "中国" }
      : { code: "GB", "en-GB": "United Kingdom", "zh-CN": "英国" },
    guest: await guest.newPage(), account: page, materials, email: member.email,
    device: `${desktop!.name} · Chrome`,
    path: (route: string) => route.replace("[slug]", COURSE_ID).replace("[courseId]", COURSE_ID)
      .replace("[sessionId]", session).replace("[id]", "00000000-0000-4000-8000-000000000001"),
    // A paid orderId redirects /portal/payment/orders back to the subscription summary.
    query: (route: string) => route.startsWith("/portal/payment/") && route !== "/portal/payment/orders" ? "?orderId=" + encodeURIComponent(order.id)
      : route === "/portal/password-reset-sent" ? "?email=test@example.com" : "",
    close: () => Promise.all([guest.close(), account.close()]),
  };
}
type Fixtures = Awaited<ReturnType<typeof fixtures>>;

// Check the selected message itself. A different key in the same language
// and an unexpanded placeholder both pass an alphabet-only check.
function checkCopy(text: string[], expected: string[]) {
  for (const label of expected) expect(text, "missing page landmark: " + label).toContain(label);
  const unexpanded = /\{\{?\s*[\w.]+\s*\}?\}|\b(?:auth|account|learning|portal|settingsPage|studyGroupsPage|helpdesk)\.[a-zA-Z]+\b/;
  expect(text.filter(value => unexpanded.test(value))).toEqual([]);
}

async function verifyDevice(page: Page, locale: Locale, device: string) {
  const copy = getMessages(locale).settingsDesign.loginDevices;
  const table = page.getByRole("table", { name: getMessages(locale).settingsPage.deviceManagement, exact: true });
  const rows = table.locator("tbody tr");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole("cell")).toHaveText([copy.pc, device, copy.unknown]);
  await expect(rows.nth(1).getByRole("cell")).toHaveText([copy.mobile, copy.none]);
}

async function verifyPage(page: Page, target: string, locale: Locale, f: Fixtures, row: Row) {
  const messages = getMessages(locale);
  const expected = landmarks(locale)[target];
  const path = "/" + locale + f.path(target);
  await expect(page).toHaveURL(url => url.pathname === path);
  await expect(page.locator("html")).toHaveAttribute("lang", locale);
  await expectSingleVisible(page.locator("main:not([data-course-loading]):not([data-my-learning-loading])"));
  row.checks += 3;
  await expect.poll(async () => (await renderedText(page)).includes(expected[0]), { timeout: 7500, message: target + " landmark" }).toBe(true);
  const text = await renderedText(page);
  checkCopy(text, expected);
  row.landmarks ??= [];
  for (const label of expected) {
    const actual = text.find(value => value === label)!;
    // The account greeting contains a generated test name. Keep its template.
    row.landmarks.push({ locale, expected: label.replace("12345", "{name}"), actual: actual.replace("12345", "{name}") });
  }
  row.checks += expected.length + 1;

  if (switches.includes(target)) {
    const link = page.getByRole("link", { name: switchLabel[locale], exact: true });
    await expect(link).toBeVisible();
    expect(new URL((await link.getAttribute("href"))!, page.url()).pathname).toBe("/" + other(locale) + f.path(target));
    if (target.includes("/learn/") || target.endsWith("/public-lesson")) {
      const toolbar = page.locator("nav[data-reading-toolbar]");
      await expect(toolbar).toHaveAttribute("aria-label", messages.readingNavigation.label);
      await expect(toolbar.getByRole("link", { name: switchLabel[locale], exact: true })).toBeVisible();
      row.checks += 1;
    } else {
      const navigation = page.locator("nav.portal-nav");
      await expectSingleVisible(navigation);
      await expect(navigation).toHaveAttribute("aria-label", messages.portal.navigation.primaryLabel);
    }
    row.checks += 3;
  }
  if (immersive.includes(target)) {
    const header = page.locator("[data-learning-header]");
    await expect(header).toBeVisible();
    await expect(page.locator(".portal-language")).toHaveCount(0);
    await expect(page.locator("nav.portal-nav")).toHaveCount(0);
    await expect(page.locator(".portal-header")).toHaveCount(0);
    await expect(header.getByRole("link", { name: messages.readingNavigation.backToCourse, exact: true })).toBeVisible();
    await expect(header.getByRole("link", { name: messages.readingNavigation.myLearning, exact: true })).toBeVisible();
    row.checks += 4;
  }
  // Only learner-provided data, fixed product names and actual course material.
  const data = [f.email];
  if (target.startsWith("/portal/courses") || target === "/portal" || target.startsWith("/account/") || target.startsWith("/portal/study-groups")) data.push(...f.materials);
  if (target.includes("/learn/") || target.endsWith("/public-lesson")) {
    data.push(...await page.locator(".la-prose p").allTextContents());
  }
  if (target === settings) {
    await verifyDevice(page, locale, f.device);
    row.checks += 3;
    data.push(f.device, messages.settingsPage.english, messages.settingsPage.chinese);
  }
  if (target === "/contact") data.push("support@thedigitallearningguide.com", "info@thedigitallearningguide.com", "name@example.com");
  if (target === "/portal/password-reset-sent") data.push("test@example.com");
  if (["/portal/sign-in", "/portal/sign-up", "/portal/reset-password", "/portal/verify-email"].includes(target)) data.push("Learning Guide Portal", "you@example.com");
  if (target === "/portal/faq") data.push("LG");
  if (target === "/privacy-policy") data.push("ID", "CVC");
  const outside = foreignText(text.map(value => value.replace(/US\$\d+(?:\.\d{2})?/g, "")), locale, data);
  if (locale === "zh-CN" && pendingReview.includes(target)) {
    // Only the known mixed-language sentence may be pending review.
    const terms = target === "/terms-of-service";
    const sentence = terms ? messages.legal.termsBody[0] : messages.learning.paymentReady;
    const term = terms ? "entitlement" : "My Learning";
    const orderData = target === "/portal/payment/checkout" ? ["USD 0.00", ...f.materials] : ["LG"];
    expect(foreignText(outside.filter(value => value !== sentence), locale, [...orderData, ...data])).toEqual([]);
    expect(foreignText([sentence], locale, [term])).toEqual([]);
    if (sentence.includes(term)) {
      expect(text).toContain(sentence);
      row.reason = terms ? "Terms of Service contains entitlement. Legal copy needs review."
        : "Local demo trial is paid. The payment confirmation still contains My Learning. Payment copy needs review.";
    }
  } else expect(outside).toEqual([]);
  row.checks++;
}

async function localeResponse(request: import("playwright/test").Request) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request.response(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("No locale response or cancellation within 7.5 s")), 7500);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

async function preference(page: Page, locale: Locale) {
  const answer = await page.request.post("/api/me/locale", { data: { locale } });
  expect(answer.status()).toBe(200);
  expect((await profile(page.context())).locale).toBe(locale);
}
async function visit(f: Fixtures, row: Row) {
  const { route, locale } = row;
  const target = redirects[route] ?? route;
  const signed = route === "/portal/subscription/confirmation" || /^\/(account\/|portal\/(study-groups|payment|subscription|bind-email$|courses\/\[slug\]\/))/.test(target);
  const page = signed ? f.account : f.guest;
  const opposite = other(locale);
  row.state = unavailable[route] ? "host restriction" : route === support ? "missing enquiry (404)" : signed ? "learner" : "guest";
  if (route.startsWith("/portal/payment/")) row.state = "learner, paid demo trial";
  if (route === "/portal/bind-email") row.state = "verified account";
  if (route === "/portal/subscription/confirmation") row.state = "missing quote";
  if (route === "/portal/bind-email/verify" || route === "/portal/reset-password" || route === "/portal/verify-email") row.state = "invalid token";
  const initial = route === settings ? opposite : locale;
  if (signed && switches.includes(route)) await preference(page, initial);
  const response = await page.goto("/" + locale + f.path(route) + f.query(route), { waitUntil: "domcontentloaded" });
  expect(response?.status()).toBe(unavailable[route] || route === support ? 404 : 200);
  row.checks++;
  if (unavailable[route]) {
    expect(new URL(page.url()).pathname).toBe("/" + locale + route);
    row.checks++;
    row.status = "blocked";
    row.reason = unavailable[route];
    return;
  }
  if (redirects[route]) {
    expect(response?.request().redirectedFrom()).toBeTruthy();
    row.destination = "/" + locale + target;
    row.checks++;
  }
  await verifyPage(page, target, locale, f, row);
  if (target === "/portal/study-groups") {
    const label = getMessages(locale).studyGroupsPage.keyword;
    await expect(page.getByPlaceholder(label, { exact: true })).toHaveAttribute("aria-label", label);
    row.checks++;
  }
  if (route === settings) {
    const copy = getMessages(locale).settingsPage;
    const selected = page.locator('label[for="settings-country"]');
    await expect(selected).toContainText(f.region[locale]);
    await expect(page.locator("#settings-country")).toHaveAttribute("aria-label", copy.country);
    await expect(page.locator('label[for="settings-language"]')).toContainText(opposite === "zh-CN" ? copy.chinese : copy.english);
    expect((await profile(page.context())).country).toBeNull();
    row.checks += 4;
  }
  if (switches.includes(route)) {
    if (signed) expect((await profile(page.context())).locale).toBe(initial);
    // Lesson navigation replaces the document. Chromium can detach a keepalive
    // response even after the server has committed the preference.
    const replacesDocument = target.includes("/learn/") || target.endsWith("/public-lesson");
    const current = new URL(page.url());
    const endpoint = new URL("/api/me/locale", current).href;
    const [request] = await Promise.all([
      page.waitForRequest(r => r.url() === endpoint && r.method() === "POST",
        { timeout: 7500 }),
      page.getByRole("link", { name: switchLabel[locale], exact: true }).click(),
    ]);
    expect(request.postDataJSON()).toEqual({ locale: opposite });
    await verifyPage(page, route, opposite, f, row);
    if (replacesDocument) {
      const params = new URL(page.url()).searchParams;
      expect(params.get("resume")).toBe("1");
      expect(params.get("lessonId")).toBe(current.searchParams.get("lessonId"));
      for (const key of ["autoplay", "contentId", "modeSwitch"]) expect(params.has(key)).toBe(false);
      row.checks += 5;
    }
    const response = await localeResponse(request);
    if (response || !signed || !replacesDocument) {
      expect(response?.status()).toBe(signed ? 200 : 401);
    } else {
      expect(request.failure()?.errorText).toBe("net::ERR_ABORTED");
    }
    if (signed) {
      await expect.poll(async () => (await profile(page.context())).locale, {
        timeout: 7500, message: "the account preference must change before reloading " + route,
      }).toBe(opposite);
      row.checks++;
    }
    row.checks++;
    await page.reload({ waitUntil: "domcontentloaded" });
    await verifyPage(page, route, opposite, f, row);
    if (signed) expect((await profile(page.context())).locale).toBe(opposite);
    if (route === settings) {
      const saved = page.waitForResponse(answer => answer.url().endsWith("/api/me/profile") && answer.request().method() === "PATCH", { timeout: 7500 });
      await page.locator(".settings-save-row button").click();
      const result = await saved;
      expect(result.status()).toBe(200);
      const suggestion = result.request().postDataJSON();
      expect(suggestion.countryIfUnset).toBe(f.region.code);
      expect(suggestion).not.toHaveProperty("country");
      await expect(page.getByRole("status").filter({ hasText: getMessages(opposite).settingsPage.saved })).toBeVisible();
      expect((await profile(page.context())).country).toBe(f.region.code);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(page.locator('label[for="settings-country"]')).toContainText(f.region[opposite]);
      row.checks += 5;
    }
    row.state += ", switch and reload";
    row.checks += signed ? 3 : 1;
  }
  if (route === support) {
    row.status = "blocked";
    row.reason = "Verified localized 404 only. A real enquiry needs the connected Helpdesk.";
  } else if (row.reason) row.status = "blocked";
  else row.status = redirects[route] ? "redirect" : "passed";
}

async function feedback(page: Page, locale: Locale) {
  const copy = getMessages(locale).auth;
  await page.goto("/" + locale + "/portal/sign-in");
  const input = page.getByPlaceholder("you@example.com");
  await input.fill("invalid");
  await input.press("Enter");
  await expect.poll(() => input.evaluate(node => (node as HTMLInputElement).validationMessage)).toBe(copy.emailInvalid);
  const heading = page.getByRole("heading", { level: 1 });
  await expect(heading).toHaveText(copy.emailEntryTitle);
  for (const wrong of [copy.signUpTitle, copy.emailEntryTitle + " {name}"]) {
    await heading.evaluate((node, text) => { node.textContent = text; }, wrong);
    await expect(heading).toHaveText(wrong);
    const observed = await renderedText(page);
    expect(observed).toContain(wrong);
    if (wrong === copy.signUpTitle) {
      // The header link also says “登录”. It cannot prove the heading is correct.
      const title = await heading.innerText();
      expect(() => checkCopy([title], [copy.emailEntryTitle])).toThrow();
    } else {
      expect(() => checkCopy(observed, [wrong])).toThrow();
    }
    await heading.evaluate((node, text) => { node.textContent = text; }, copy.emailEntryTitle);
  }
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/auth/verify-email", async route => { await pending; await route.continue(); }, { times: 1 });
  const status = page.locator(".portal-form [role=status]");
  const comparisons: NonNullable<Row["landmarks"]> = [];
  try {
    await page.goto("/" + locale + "/portal/verify-email?token=invalid-locale-fixture", { waitUntil: "domcontentloaded" });
    await expect(status).toHaveText(copy.verifyPending);
    comparisons.push({ locale, expected: copy.verifyPending, actual: await status.innerText() });
  } finally { release(); }
  await expect(status).toHaveText(copy.verifyInvalid);
  comparisons.push({ locale, expected: copy.verifyInvalid, actual: await status.innerText() });
  return comparisons;
}

test("locales × page routes: verify actual language, content and persisted preference", async ({ browser, baseURL }, info) => {
  const classifications = [...Object.keys(landmarks(locales[0])), ...Object.keys(redirects), ...Object.keys(unavailable)];
  expect(classifications.sort()).toEqual(routes);
  const rows: Row[] = [];
  const failures: string[] = [];
  for (const locale of locales) {
    const f = await fixtures(browser, baseURL!, locale);
    try {
      for (const route of routes) {
        const row: Row = { route, locale, state: "direct", status: "failed", checks: 0 };
        rows.push(row);
        try {
          await visit(f, row);
        } catch (error) {
          row.status = "failed";
          row.reason = "Browser assertion failed. See Playwright output.";
          failures.push(locale + " " + route);
          console.error(locale, route, String(error).slice(0, 500));
        }
      }
      const row: Row = { route: "/portal/verify-email", locale, state: "loading, invalid token", status: "failed", checks: 0 };
      rows.push(row);
      try {
        row.landmarks = await feedback(f.guest, locale);
        row.checks = 7;
        row.status = "passed";
      } catch (error) {
        failures.push(locale + " feedback");
        console.error(locale, "feedback", String(error).slice(0, 500));
      }
    } finally { await f.close(); }
  }
  const report = process.env.PORTAL_LOCALE_REPORT || info.outputPath("portal-browser.json");
  mkdirSync(dirname(report), { recursive: true });
  const runtime = { browser: browser.browserType().name(), version: browser.version(), node: process.version };
  writeFileSync(report, JSON.stringify({ routes, locales, rows, runtime }, null, 2) + "\n");
  await info.attach("portal-browser", { path: report, contentType: "application/json" });
  expect(failures).toEqual([]);
});

test("guest auth redirects and missing courses keep their HTTP status at loading boundaries", async ({ browser, baseURL }) => {
  const origin = baseURL!;
  const context = await browser.newContext({ baseURL: origin });
  try {
    await isolate(context, origin);
    const lessonId = "pleasure-and-the-good-life";
    for (const locale of locales) {
      const destinations = [
        { path: `/${locale}/account/my-learning`, returnTo: `/${locale}/account/my-learning` },
        { path: `/${locale}/portal/courses/${COURSE_ID}/public-lesson`, returnTo: `/${locale}/portal/courses/${COURSE_ID}/public-lesson` },
        { path: `/${locale}/portal/courses/${COURSE_ID}/understanding`, returnTo: `/${locale}/portal/courses/${COURSE_ID}/understanding?lessonId=${lessonId}` },
      ];
      for (const { path, returnTo } of destinations) {
        const response = await context.request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(307);
        const location = new URL(response.headers().location, origin);
        expect(location.pathname, path).toBe(`/${locale}/portal/sign-in`);
        expect(location.searchParams.get("returnTo"), path).toBe(returnTo);
      }
      for (const suffix of ["public-lesson", "understanding"]) {
        const path = `/${locale}/portal/courses/missing-course/${suffix}`;
        const response = await context.request.get(path, { maxRedirects: 0 });
        expect(response.status(), path).toBe(404);
      }
    }
  } finally {
    await context.close();
  }
});

// These fixed strings represent previously used test devices. The live browser
// keeps its native UA, so navigation cannot substitute it for a complete
// session label saved during registration.
test("settings keeps stored Linux and Mac device names in both languages", async ({ browser, baseURL }) => {
  const origin = baseURL!;
  const cases = [
    { platform: "X11; Linux x86_64", browser: "HeadlessChrome/131.0.0.0", device: "Linux · Chrome" },
    { platform: "Macintosh; Intel Mac OS X 10_15_7", browser: "HeadlessChrome/131.0.0.0", device: "Mac · Chrome" },
    { platform: "Macintosh; Intel Mac OS X 10_15_7", browser: "Version/18.0", device: "Mac · Safari" },
  ];
  for (const item of cases) {
    const context = await browser.newContext({ baseURL: origin });
    try {
      await isolate(context, origin);
      const agent = `Mozilla/5.0 (${item.platform}) AppleWebKit/537.36 (KHTML, like Gecko) ${item.browser} Safari/537.36`;
      const response = await context.request.post("/api/auth/register", {
        headers: { "user-agent": agent },
        data: { email: `settings-device-${randomUUID()}@example.test`, password: "Passw0rd!123",
          nickname: "Device Learner", termsAccepted: true },
      });
      expect(response.status()).toBe(200);
      const page = await context.newPage();
      expect(await page.evaluate(() => navigator.userAgent)).not.toBe(agent);
      for (const locale of locales) {
        await page.goto("/" + locale + settings);
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await verifyDevice(page, locale, item.device);
      }
    } finally {
      await context.close();
    }
  }
});
