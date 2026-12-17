import { randomUUID } from "node:crypto";
import { expect, test, type Browser } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { helpdeskAdminStubUrl } from "./helpdesk-e2e-env";
import { expectOneLanguage } from "./locale-purity";

// The learner's Helpdesk pages show one language, the page's, whatever the
// browser's own language is. Articles and answers come from the stub Admin.

type Locale = "en-GB" | "zh-CN";
const NICKNAME: Record<Locale, string> = { "en-GB": "Hana Learner", "zh-CN": "小花" };

async function learner(browser: Browser, locale: Locale, browserLocale: string) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 1024 }, locale: browserLocale });
  const email = `helpdesk-i18n-${Date.now()}-${randomUUID().slice(0, 8)}@example.test`;
  const registered = await context.request.post("/api/auth/register", { data: { termsAccepted: true, email, password: "Passw0rd!123", nickname: NICKNAME[locale], locale } });
  expect(registered.status()).toBe(200);
  return { context, page: await context.newPage(), email };
}

// Run on each locale's first visit, before the shared release cache is warm.
// The local Admin holds the actual server request. A visible SSR input alone
// would not prove that the learner can use the React form before it returns.
for (const [locale, outcome] of [["zh-CN", "late release"], ["en-GB", "timeout"]] as const) {
  test(`Contact Support ${locale}: use the form during an assistant ${outcome}`, async ({ browser, request, baseURL }) => {
    expect(new URL(baseURL!).hostname).toBe("127.0.0.1");
    expect(await (await request.get("/api/health/config")).json()).toMatchObject({ storage: "local" });
    const { context, page, email } = await learner(browser, locale, locale);
    const text = getMessages(locale).helpdesk;
    const gate = `${helpdeskAdminStubUrl()}/__release-gate?locale=${locale}`;
    const state = async () => (await (await request.get(gate)).json()).state;
    const topic = page.getByRole("combobox", { name: text.enquiryType });
    const subject = page.getByRole("textbox", { name: text.subject, exact: true });
    const message = page.getByRole("textbox", { name: text.message, exact: true });
    const submit = page.getByRole("button", { name: text.submit });
    const chat = page.getByRole("region", { name: text.chat.title });
    const draft = locale === "zh-CN" ? "阅读时字号太小" : "The text is too small";
    const file = page.getByRole("list", { name: text.attachments });
    const posts: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path.startsWith("/api/helpdesk/")) posts.push(path);
    });
    try {
      if (outcome === "late release") {
        const cdp = await context.newCDPSession(page);
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 100, downloadThroughput: -1, uploadThroughput: -1 });
      }
      await context.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
      await request.post(gate);
      await page.goto(`/${locale}/account/my-learning/support`, { waitUntil: "commit" });
      await expect.poll(async () => {
        await topic.press("ArrowDown");
        return topic.getAttribute("aria-expanded");
      }).toBe("true");
      await page.getByRole("option", { name: text.categories.other }).click();
      await subject.fill(draft);
      await submit.click();
      await expect(message).toHaveAttribute("aria-invalid", "true");
      await page.locator(".helpdesk-dropzone input[type=file]").setInputFiles({ name: "details.txt", mimeType: "text/plain", buffer: Buffer.from(draft) });
      await expect(file).toContainText("details.txt");
      await message.fill(draft);
      await expect(page.getByRole("textbox", { name: text.email, exact: true })).toHaveValue(email);
      await expect.poll(state).not.toBe("armed");
      expect(await state(), "The form must be interactive before Admin returns or times out").toBe("pending");
      await expect(chat).toHaveCount(0);

      if (outcome === "late release") {
        await request.delete(gate);
      } else {
        // Submit while the FAQ release is still pending. The existing
        // submit-time suggestion check is independent of the chat session.
        const created = page.waitForResponse((r) => r.url().endsWith("/api/helpdesk/tickets") && r.request().method() === "POST");
        await submit.click();
        const response = await created;
        expect(response.status()).toBe(201);
        expect(await state()).toBe("pending");
        expect(await response.json()).toMatchObject({
          subject: draft, category: "other", contactEmail: email, messages: [{ body: draft, attachments: [{ fileName: "details.txt" }] }]
        });
        await expect.poll(state).toBe("aborted");
      }
      await expect(chat.getByRole("button", { name: locale === "zh-CN" ? "如何重置密码？" : "How do I reset my password?" })).toBeVisible();
      if (outcome === "late release") {
        await expect(topic).toHaveText(text.categories.other);
        await expect(subject).toHaveValue(draft);
        await expect(message).toHaveValue(draft);
        await expect(message).toBeFocused();
        await expect(file).toContainText("details.txt");
        expect(posts).toEqual([]);
        await expect(submit).toBeEnabled();
      } else {
        const list = await (await page.request.get("/api/helpdesk/tickets")).json();
        expect(list.tickets.map((ticket: { subject: string }) => ticket.subject)).toEqual([draft]);
        await expect(page.getByRole("heading", { name: text.success.title })).toBeVisible();
        expect(posts).toEqual(["/api/helpdesk/suggestions", "/api/helpdesk/tickets"]);
      }
    } finally {
      await request.delete(gate);
      await context.close();
    }
  });
}

for (const [locale, browserLocale] of [["zh-CN", "en-US"], ["en-GB", "zh-CN"]] as const) {
  test(`I18N-H ${locale}: Contact Support, My enquiries and the Help Centre are one language`, async ({ browser }) => {
    test.setTimeout(180_000);
    const { context, page, email } = await learner(browser, locale, browserLocale);
    const data = [NICKNAME[locale], email];
    try {
      for (const path of ["account/my-learning/support", "account/my-learning/support/enquiries", "help"]) {
        await page.goto(`/${locale}/${path}`, { timeout: 120_000 });
        await expect(page.locator("main").first()).toBeVisible();
        await expect.poll(() => page.evaluate(() => document.documentElement.lang)).toBe(locale);
        await expectOneLanguage(page, locale, data);
      }
    } finally {
      await context.close();
    }
  });
}

for (const [locale, browserLocale, missingCopy, linkText] of [
  ["en-GB", "zh-CN", "This enquiry could not be found.", "My enquiries"],
  ["zh-CN", "en-US", "找不到这个工单。", "我的工单"],
] as const) {
  test(`missing learner enquiries keep HTTP 404 with ${locale} content`, async ({ browser }) => {
    const { context, page } = await learner(browser, locale, browserLocale);
    try {
      const base = `/${locale}/account/my-learning/support`;
      for (const missingId of [randomUUID(), "malformed-id"]) {
        const response = await page.goto(`${base}/${missingId}`);
        expect(response?.status()).toBe(404);
        await expect(page.locator("html")).toHaveAttribute("lang", locale);
        await expect(page.getByRole("heading", { name: missingCopy })).toBeVisible();
        await expect(page.getByRole("link", { name: linkText })).toHaveAttribute("href", `${base}/enquiries`);
      }
    } finally {
      await context.close();
    }
    const guest = await browser.newContext();
    try {
      const page = await guest.newPage();
      const missingPath = `/${locale}/account/my-learning/support/${randomUUID()}`;
      await page.goto(missingPath);
      expect(new URL(page.url()).pathname).toBe(`/${locale}/portal/sign-in`);
      expect(new URL(page.url()).searchParams.get("returnTo")).toBe(missingPath);
    } finally {
      await guest.close();
    }
  });
}
