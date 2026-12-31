import { expect, test, type Page } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { antSelect, COURSE_ID, createGroup, entitle, newMember, register, scheduleSession } from "./study-group-helpers";

const nickname = "Study host";
type Locale = "en-GB" | "zh-CN";
type Course = { id: string; title: string; shortDescription?: string };

async function openCreateForm(page: Page, locale: Locale) {
  const copy = getMessages(locale).studyGroupsPage;
  const loaded = page.waitForResponse(response => response.url().includes("study-groups?view=courses") && response.ok());
  await page.goto(`/${locale}/portal/study-groups`);
  const { data: courseOptions } = await (await loaded).json() as { data: Course[] };
  const courseOption = courseOptions.find(item => item.id === COURSE_ID);
  if (!courseOption) throw new Error("Expected the Study Group test course");
  const otherCourse = courseOptions.find(item => item.id !== COURSE_ID && item.title !== courseOption.title && item.title.length <= 30 && item.shortDescription);
  if (!otherCourse) throw new Error("Expected a second entitled course with a description");
  await page.getByRole("button", { name: `+ ${copy.create}` }).click();
  const form = page.getByRole("dialog");
  return {
    copy, form, courseOptions, courseOption, otherCourse,
    course: form.getByRole("combobox"),
    title: form.getByRole("textbox", { name: copy.groupTitle }),
    about: form.getByRole("textbox", { name: copy.about }),
    selectCourse: (label: string) => antSelect(form, "courseId", label),
  };
}

for (const locale of ["en-GB", "zh-CN"] as const) {
  test.describe(locale, () => {
    test.beforeEach(async ({ context, baseURL }) => {
      await context.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
      await register(context, "course-first", nickname);
      await entitle(context, baseURL!, "everything-pc-6");
    });

    test("automatically fills the group title when the course changes and after a draft is cleared", async ({ page }) => {
      const { course, title, about, selectCourse, courseOption, otherCourse } = await openCreateForm(page, locale);
      await course.focus();
      await page.keyboard.press("Tab");
      await expect(title).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(about).toBeFocused();

      await selectCourse(courseOption.title);
      await expect(title).toHaveValue(`${courseOption.title} (${nickname})`);
      await expect(about).toHaveValue(courseOption.shortDescription ?? "");
      await selectCourse(otherCourse.title);
      await expect(title).toHaveValue(`${otherCourse.title} (${nickname})`);

      await title.fill("First custom draft");
      await title.clear();
      await selectCourse(courseOption.title);
      await expect(title).toHaveValue(`${courseOption.title} (${nickname})`);
      await expect(about).toHaveValue(courseOption.shortDescription ?? "");
    });

    test("reopening the course picker after Escape keeps the selected course until a new choice is confirmed", async ({ page }) => {
      const { form, courseOptions, course, title, about, selectCourse } = await openCreateForm(page, locale);
      const selected = courseOptions[1];
      const next = courseOptions[2] ?? courseOptions[0];
      await selectCourse(selected.title);
      await title.fill("My own Study Group");
      await about.fill("Keep the description");

      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "true");
      await expect(form.getByRole("option", { name: selected.title, exact: true })).toHaveAttribute("aria-selected", "true");
      await course.press("ArrowDown");
      await course.press("Escape");
      await expect(course).toHaveAttribute("aria-expanded", "false");

      // The highlighted option was never confirmed. Reopening starts on the saved choice.
      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "true");
      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "false");
      await expect(about).toHaveValue("Keep the description");

      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "true");
      await course.press("ArrowDown");
      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "false");
      await expect(form.getByTitle(next.title, { exact: true }).filter({ visible: true })).toHaveCount(1);
      await expect(about).toHaveValue((next.shortDescription ?? "").slice(0, 200));
      await expect(title).toHaveValue("My own Study Group");
    });

    test("preserves a custom group title across course changes and saves with blank About", async ({ page, browser }) => {
      const { copy, form, course, title, about, selectCourse, courseOption, otherCourse } = await openCreateForm(page, locale);
      await selectCourse(courseOption.title);
      const name = "My own Study Group";
      await title.fill(name);
      await about.fill("My own introduction");
      await selectCourse(otherCourse.title);
      await expect(title, "changing to a different course preserves the custom title").toHaveValue(name);
      await expect(about).toHaveValue(otherCourse.shortDescription!.slice(0, 200));
      const updatedDraft = locale === "en-GB" ? "My updated Study Group" : "我更新的学习小组";
      const savedTitle = (locale === "en-GB" ? "My updated Study Group " : "我再次更新的学习小组 ") + Date.now().toString(36);
      await title.fill(updatedDraft);
      await about.fill("Keep this introduction when the course is unchanged");
      await selectCourse(otherCourse.title);
      await expect(title).toHaveValue(updatedDraft);
      await expect(about).toHaveValue("Keep this introduction when the course is unchanged");
      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "true");
      await course.press("Enter");
      await expect(course).toHaveAttribute("aria-expanded", "false");
      await expect(title).toHaveValue(updatedDraft);
      await expect(about).toHaveValue("Keep this introduction when the course is unchanged");

      await selectCourse(courseOption.title);
      await expect(title).toHaveValue(updatedDraft);
      await expect(about).toHaveValue(courseOption.shortDescription ?? "");
      await selectCourse(otherCourse.title);
      await expect(title).toHaveValue(updatedDraft);
      await about.fill("");
      const created = page.waitForResponse(response => response.url().endsWith("/api/study-groups") && response.request().method() === "POST");
      await form.getByRole("button", { name: copy.create, exact: true }).click();
      expect(await (await created).json()).toMatchObject({ ok: true, data: { title: updatedDraft, about: "", courseId: otherCourse.id } });
      await page.getByRole("button", { name: copy.openGroup, exact: true }).click();
      await expect(page.getByRole("heading", { name: updatedDraft, level: 2 })).toBeVisible();
      await page.getByRole("button", { name: copy.editGroup }).click();
      await expect(about).toHaveValue("");
      await title.fill(savedTitle);
      await form.getByRole("button", { name: copy.save }).click();
      await expect(page.getByRole("heading", { name: savedTitle, level: 2 })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: savedTitle, level: 2 })).toBeVisible();

      const excerpt = "A longer Study Group description. ".repeat(5).trim();
      await page.getByRole("button", { name: copy.editGroup }).click();
      await about.fill(excerpt);
      await form.getByRole("button", { name: copy.save }).click();
      async function expectAboutCard(view: Page) {
        const sidebar = view.getByRole("complementary", { name: copy.title });
        const card = sidebar.getByRole("button").filter({ hasText: savedTitle });
        const summary = card.getByText(excerpt, { exact: true });
        await expect(card.getByRole("heading")).toHaveCSS("font-weight", "700");
        await expect(summary).toHaveCSS("white-space", "nowrap");
        await expect(summary).toHaveCSS("overflow", "hidden");
        await expect(summary).toHaveCSS("text-overflow", "ellipsis");
        expect(await summary.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
        return card;
      }
      const card = await expectAboutCard(page);

      // BUG-0440: a fresh visitor sees this same summary in Discover, without a My list.
      const visitor = await browser.newPage();
      try {
        await visitor.goto(`/${locale}/portal/study-groups`);
        await expect(visitor.getByRole("heading", { name: copy.discover })).toBeVisible();
        await expect(visitor.getByRole("heading", { name: copy.myGroups })).toHaveCount(0);
        await expectAboutCard(visitor);
      } finally {
        await visitor.close();
      }

      // Start without a selection so retaining the previous group cannot pass.
      await page.goto(`/${locale}/portal/study-groups`);
      await expect(card).toHaveAttribute("aria-current", "false");
      await page.getByRole("button", { name: `+ ${copy.create}` }).click();
      await selectCourse(otherCourse.title);
      await title.fill("Second title for the same course");
      await form.getByRole("button", { name: copy.create, exact: true }).click();
      await expect(form.getByRole("heading", { name: copy.errors.group_already_exists })).toBeVisible();
      await form.getByRole("button", { name: copy.confirmDuplicateGroup }).click();
      await expect(form).toHaveCount(0);
      await expect(card).toHaveAttribute("aria-current", "true");
      await expect(page.getByRole("heading", { name: savedTitle, level: 2 })).toBeVisible();
      await expect(page).toHaveURL(/\?group=/);
      await expect(page.getByText("Second title for the same course", { exact: true })).toHaveCount(0);
    });
  });
}

// The Create/Join regressions use the same local store and real API as the
// course-first tests above. Only the delivery of selected responses is delayed.
test("BUG-0459: a slow detail finishes, and a later slow poll cannot hold or undo a group switch", async ({ page, browser, baseURL }) => {
  const locale = "en-GB";
  const other = await newMember(browser, baseURL!, "0459-other", "Other Host");
  let releaseLate = () => undefined as void;
  let releaseTimeout = () => undefined as void;
  const late = new Promise<void>((resolve) => { releaseLate = resolve; });
  const timedOut = new Promise<void>((resolve) => { releaseTimeout = resolve; });
  try {
    const suffix = Date.now().toString(36);
    const otherTitle = `Open while first group refreshes ${suffix}`;
    const otherId = await createGroup(other, otherTitle, "Another host's group");
    await page.context().addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
    await register(page.context(), "0459-host", nickname);
    await entitle(page.context(), baseURL!, "everything-pc-6");
    const { copy, form, title, courseOption, selectCourse } = await openCreateForm(page, locale);
    const groupTitle = `Open my new Study Group ${suffix}`;
    await selectCourse(courseOption.title);
    await title.fill(groupTitle);
    const creation = page.waitForResponse(response => response.url().endsWith("/api/study-groups") && response.request().method() === "POST");
    await form.getByRole("button", { name: copy.create, exact: true }).click();
    const { data: { id } } = await (await creation).json() as { data: { id: string } };

    let reads = 0;
    let inFlight = 0;
    let peak = 0;
    let held = false;
    let stallDetails = false;
    let stalledReads = 0;
    await page.route(`**/api/study-groups/${id}?view=content`, async (route) => {
      const order = ++reads;
      if (stallDetails) {
        stalledReads++;
        await timedOut;
        await route.abort("failed").catch(() => undefined);
        return;
      }
      peak = Math.max(peak, ++inFlight);
      try {
        const response = await route.fetch();
        if (order === 1) await new Promise(resolve => setTimeout(resolve, 4_200));
        if (order === 2) {
          held = true;
          await late;
        }
        await route.fulfill({ response });
      } finally {
        inFlight--;
      }
    });

    await page.getByRole("button", { name: copy.openGroup, exact: true }).click();
    await expect(page.getByText(copy.loading, { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: groupTitle, level: 2 })).toBeVisible();
    await expect(page.getByText(copy.hostingNote)).toBeVisible();
    expect(peak).toBe(1);
    await expect.poll(() => held).toBe(true);
    const sidebar = page.getByRole("complementary", { name: copy.title });
    const otherCard = sidebar.getByRole("button").filter({ has: page.getByRole("heading", { name: otherTitle, exact: true }) });
    await otherCard.click();
    await expect(page.getByRole("heading", { name: otherTitle, level: 2 })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`group=${otherId}$`));
    releaseLate();
    await expect.poll(() => inFlight).toBe(0);
    await expect(otherCard).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("heading", { name: otherTitle, level: 2 })).toBeVisible();

    // Cover the timeout fallback in browsers that lack AbortSignal.timeout.
    await page.evaluate(() => Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true }));
    stallDetails = true;
    await sidebar.getByRole("button").filter({ has: page.getByRole("heading", { name: groupTitle, exact: true }) }).click();
    await expect(page.getByText(copy.errors.network)).toBeVisible({ timeout: 18_000 });
    await expect(page.getByText(copy.loading, { exact: true })).toHaveCount(0);
    // Keep the next automatic refresh pending until the viewer's retry succeeds.
    await expect.poll(() => stalledReads).toBe(2);
    const retry = page.getByRole("button", { name: copy.retry });
    await expect(retry).toBeVisible();
    stallDetails = false;
    await retry.click();
    await expect(page.getByRole("heading", { name: groupTitle, level: 2 })).toBeVisible();
    releaseTimeout();
  } finally {
    releaseLate();
    releaseTimeout();
    await page.unrouteAll({ behavior: "wait" });
    await other.context.close();
  }
});

test("BUG-0460: membership changes immediately by group ID, even with old detail and list responses", async ({ browser, page, baseURL }) => {
  const locale = "en-GB";
  const copy = getMessages(locale).studyGroupsPage;
  const [firstHost, secondHost] = await Promise.all([
    newMember(browser, baseURL!, "0460-first", "First Host"),
    newMember(browser, baseURL!, "0460-second", "Second Host")
  ]);
  let releaseOld = () => undefined as void;
  let releaseFresh = () => undefined as void;
  let releaseMine = () => undefined as void;
  const oldResponse = new Promise<void>((resolve) => { releaseOld = resolve; });
  const freshResponse = new Promise<void>((resolve) => { releaseFresh = resolve; });
  const mineResponse = new Promise<void>((resolve) => { releaseMine = resolve; });
  try {
    const suffix = Date.now().toString(36);
    const groupTitle = `Two groups share this title ${suffix}`;
    const firstAbout = `First group identity ${suffix}`;
    const secondAbout = `Second group identity ${suffix}`;
    const firstId = await createGroup(firstHost, groupTitle, firstAbout);
    const secondId = await createGroup(secondHost, groupTitle, secondAbout);
    await scheduleSession(firstHost, firstId, { title: "Member-only session", startsInMs: 3 * 60 * 60 * 1000, aiTutorEnabled: false });
    await page.context().addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
    await register(page.context(), "0460-learner", "Study Guest");
    await entitle(page.context(), baseURL!);

    const endpoint = `**/api/study-groups/${firstId}`;
    const staleDiscover = await page.request.get("/api/study-groups?view=discover");
    let writes = 0;
    let detailReads = 0;
    let oldReady = false;
    let oldDelivered = false;
    let freshReady = false;
    await page.route(endpoint + "?view=content", async (route) => {
      const order = ++detailReads;
      const response = await route.fetch();
      if (order === 2) {
        oldReady = true;
        await oldResponse;
      }
      if (order === 3) {
        freshReady = true;
        await freshResponse;
      }
      await route.fulfill({ response });
      if (order === 2) oldDelivered = true;
    });
    await page.route(endpoint + "/join", async (route) => {
      if (++writes === 1) {
        await route.fulfill({ status: 403, json: { ok: false, code: "course_access_required", message: "Course access required.", data: null } });
        return;
      }
      const response = await route.fetch();
      await route.fulfill({ response });
    });
    await page.route("**/api/study-groups?view=mine", async (route) => {
      if (writes >= 2) await mineResponse;
      await route.continue();
    });
    await page.route(/\/api\/study-groups\?view=discover/, async (route) => {
      await route.fulfill({ response: staleDiscover });
    });

    await page.goto(`/${locale}/portal/study-groups?group=${firstId}`);
    const sidebar = page.getByRole("complementary", { name: copy.title });
    const firstCard = sidebar.getByRole("button").filter({ hasText: firstAbout });
    const secondCard = sidebar.getByRole("button").filter({ hasText: secondAbout });
    const members = page.getByRole("complementary", { name: copy.members });
    const join = page.getByRole("button", { name: copy.joinGroup });
    const leave = page.getByRole("button", { name: copy.leaveGroup });
    await expect(firstCard).toHaveAttribute("aria-current", "true");
    await expect(secondCard).toBeVisible();
    await join.click();
    await expect(page.getByText(copy.errors.course_access_required, { exact: true })).toBeVisible();
    await expect(leave).toHaveCount(0);
    await expect(firstCard).toContainText("1 learner");

    await expect.poll(() => oldReady).toBe(true);
    const joined = page.waitForResponse(response => response.url().endsWith(`/${firstId}/join`) && response.ok());
    await join.click();
    expect(await (await joined).json()).toMatchObject({ ok: true, data: { id: firstId, role: "member", memberCount: 2 } });
    await expect(leave).toBeVisible();
    await expect(join).toHaveCount(0);
    await expect(firstCard).toHaveCount(1);
    await expect(firstCard).toContainText("2 learners");
    await expect(members.getByRole("heading")).toHaveText("Members 2");
    await expect(members.getByText("First Host", { exact: true })).toBeVisible();
    await expect(page.getByText(copy.noSessions, { exact: true })).toHaveCount(0);
    await expect.poll(() => freshReady).toBe(true);
    releaseOld();
    await expect.poll(() => oldDelivered).toBe(true);
    await expect(join).toHaveCount(0);
    const mineSynced = page.waitForResponse(response => response.url().includes("view=mine") && response.ok());
    releaseFresh();
    releaseMine();
    await mineSynced;
    await expect(page.getByRole("heading", { name: "Member-only session" })).toBeVisible();
    await expect(firstCard).toHaveCount(1);

    await secondCard.click();
    await expect(page).toHaveURL(new RegExp(`group=${secondId}$`));
    await expect(join).toBeVisible();
    await expect(leave).toHaveCount(0);
    await expect(firstCard).toContainText("2 learners");
    await expect(secondCard).toContainText("1 learner");
  } finally {
    releaseOld();
    releaseFresh();
    releaseMine();
    await page.unrouteAll({ behavior: "wait" });
    await Promise.all([firstHost.context.close(), secondHost.context.close()]);
  }
});
