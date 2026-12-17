import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { register } from "./study-group-helpers";

const course = "quintus-horatius-flaccus";
const scenarios = [
  { name: "visitor", plan: "", entitled: false },
  { name: "unrelated category", plan: "science-pc-6", entitled: false },
  { name: "featured category", plan: "european-humanities-pc-6", entitled: true },
  { name: "all courses", plan: "everything-pc-6", entitled: true },
];

for (const { name, plan, entitled } of scenarios) {
  test(`the featured course opens with the right access for ${name}`, async ({ page, baseURL }) => {
    test.slow();
    await page.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
    if (plan) {
      await register(page.context(), plan, "Course learner");
      const quote = await page.request.post("/api/purchase/quote", { data: { planId: plan, kind: "purchase" } });
      expect(quote.ok()).toBe(true);
      const checkout = await page.request.post("/api/purchase/checkout", {
        headers: { origin: new URL(baseURL!).origin },
        data: { quoteId: (await quote.json()).quote.id, locale: "en-GB", consents: { renewal: true, terms: true, refund: true } },
      });
      expect(checkout.ok()).toBe(true);
      const confirmation = await page.request.post("/api/purchase/demo/confirm", {
        data: { orderId: (await checkout.json()).order.id, action: "complete" },
      });
      expect(confirmation.ok()).toBe(true);
    }
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const copy = getMessages(locale);
      await page.goto(`/${locale}/portal/courses`);
      const bannerLink = page.locator(".courses-design-hero").getByRole("link");
      await expect(bannerLink).toHaveText(locale === "en-GB" ? "Take a look" : entitled ? copy.portal.featuredLearningCta : copy.portal.startPreview);
      await expect(bannerLink).toHaveAttribute("href", entitled ? `/${locale}/account/learn/${course}` : `/${locale}/portal/courses/${course}/public-lesson`);
      await bannerLink.click();
      if (!plan) {
        await page.waitForURL(new RegExp(`/${locale}/portal/sign-in\\?`));
        expect(new URL(page.url()).searchParams.get("returnTo")).toContain(`/${locale}/portal/courses/${course}/public-lesson`);
        continue;
      }
      const lesson = page.locator(`[data-course-id="${course}"][data-lesson-id]`);
      const mode = page.getByRole("dialog").filter({ has: page.getByRole("radio") });
      await expect(lesson.or(mode)).toBeVisible();
      if (await mode.isVisible()) {
        await mode.getByRole("radio", { name: copy.courseLearningMode.text }).check();
        await mode.getByRole("button", { name: copy.courseLearningMode.continueText }).click();
      }
      const title = lesson.locator("article > header").getByRole("heading", { level: 1 });
      await expect(title).toHaveCount(1);
      await expect(title).toBeVisible();
      await expect(title).toHaveText(/\S/);
      const accessOffer = lesson.getByRole("button", { name: copy.previewAccess.choosePlan });
      if (entitled) {
        await expect(page).toHaveURL(new RegExp(`/${locale}/account/learn/${course}`));
        await expect(accessOffer).toHaveCount(0);
        // A returning learner can land in video mode. Open the full text so its own
        // H1 is present when we check the lesson title in both languages.
        const textLesson = lesson.locator("[data-reading-outline]").getByRole("link", { name: /Odes Appreciation/ });
        if (await textLesson.getAttribute("aria-current") !== "page") await textLesson.click();
        const body = lesson.locator("[data-text-reader]");
        await expect(body.getByRole("heading", { level: 1, name: "Introduction", exact: true })).toBeVisible();
        await expect(title).toHaveText("Odes Appreciation");
        await expect(title).toBeVisible();
      } else {
        await expect(page).toHaveURL(new RegExp(`/${locale}/portal/courses/${course}/public-lesson`));
        await expect(accessOffer).toBeVisible();
      }
    }
  });
}
