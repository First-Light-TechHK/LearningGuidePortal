import { randomUUID } from "node:crypto";
import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { COURSE_ID, createGroup, groupPath, newMember, registerAndEntitle } from "./study-group-helpers";

const copy = getMessages("en-GB").studyGroupsPage;
const ok = (data: unknown) => ({ json: { ok: true, code: "ok", message: "", data } });

test("a phone deep link opens before delayed lists and keeps its position until the learner scrolls", async ({ browser, baseURL }) => {
  const host = await newMember(browser, baseURL!, "mobile-async-host", "Phone Link Host");
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const discovery = Promise.withResolvers<void>();
  const reminders = Promise.withResolvers<void>();
  const mine = Promise.withResolvers<void>();
  try {
    const title = "Phone link " + Date.now().toString(36);
    const groupId = await createGroup(host, title);
    await context.addInitScript(() => {
      localStorage.setItem("learning-guide-cookie-preference", "essential");
      // Keep the intercepted list reads pending, and verify positioning in
      // engines where native scroll anchoring does not help.
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      AbortSignal.timeout = (duration) => timeout(Math.max(duration, 60_000));
      window.addEventListener("DOMContentLoaded", () => {
        document.documentElement.style.setProperty("overflow-anchor", "none");
      }, { once: true });
    });
    await registerAndEntitle(context, "mobile-async-member", "Phone Link Learner", baseURL!);
    const page = await context.newPage();
    const requested = new Set<string>();
    const discoveryCards = Array.from({ length: 12 }, (_, index) => ({
      id: randomUUID(), title: "Delayed group " + (index + 1), about: "",
      courseId: COURSE_ID, courseTitle: "Epicureanism", role: null, memberCount: 1, live: false
    }));
    await context.route(/\/api\/study-groups\?view=(mine|discover|reminders)/, async (route) => {
      const view = new URL(route.request().url()).searchParams.get("view")!;
      requested.add(view);
      if (view === "mine") {
        await mine.promise;
        await route.continue();
      } else if (view === "discover") {
        await discovery.promise;
        await route.fulfill(ok(discoveryCards));
      } else {
        await reminders.promise;
        await route.fulfill(ok([{ body: "Delayed mobile reminder", createdAt: new Date().toISOString() }]));
      }
    });

    await page.goto(groupPath(groupId));
    await expect.poll(() => requested.size).toBe(3);
    const heading = page.getByRole("heading", { name: title, level: 2 });
    const join = page.getByRole("button", { name: copy.joinGroup, exact: true });
    await expect(heading).toBeInViewport();
    await expect(join).toBeInViewport();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const startY = (await heading.boundingBox())!.y;
    const firstCard = page.getByRole("heading", { name: "Delayed group 1", exact: true });
    await expect(firstCard).toHaveCount(0);

    discovery.resolve();
    await expect(firstCard).toBeVisible();
    await expect.poll(async () => Math.abs((await heading.boundingBox())!.y - startY)).toBeLessThan(3);
    await expect(join).toBeInViewport();

    await page.keyboard.press("Home");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(5);
    await expect(heading).not.toBeInViewport();
    reminders.resolve();
    await expect(page.getByText("Delayed mobile reminder")).toBeInViewport();
    await expect(heading).not.toBeInViewport();
    expect(await page.evaluate(() => window.scrollY)).toBeLessThan(5);
    mine.resolve();
  } finally {
    mine.resolve();
    discovery.resolve();
    reminders.resolve();
    await context.unrouteAll({ behavior: "wait" });
    await Promise.all([context.close(), host.context.close()]);
  }
});
