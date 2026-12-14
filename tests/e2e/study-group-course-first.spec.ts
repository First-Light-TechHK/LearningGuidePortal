import { expect, test, type Page } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { antSelect, COURSE_ID, entitle, register } from "./study-group-helpers";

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
    copy, form, courseOption, otherCourse,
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
