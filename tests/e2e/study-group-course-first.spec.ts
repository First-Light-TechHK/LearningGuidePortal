import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { COURSE_ID, entitle, newMember } from "./study-group-helpers";

for (const locale of ["en-GB", "zh-CN"] as const) {
  test(`a learner keeps a custom group title when changing courses and can save with no About text in ${locale}`, async ({ browser, baseURL }) => {
    const copy = getMessages(locale).studyGroupsPage;
    const member = await newMember(browser, baseURL!, "course-first", "Study host", {
      entitle: false,
      initScript: () => localStorage.setItem("learning-guide-cookie-preference", "essential"),
    });
    try {
      await entitle(member.context, baseURL!, "everything-pc-6");
      const page = await member.context.newPage();
      const loaded = page.waitForResponse(response => response.url().includes("study-groups?view=courses") && response.ok());
      await page.goto(`/${locale}/portal/study-groups`);
      const { data: courseOptions } = await (await loaded).json() as { data: { id: string; title: string; shortDescription?: string }[] };
      const courseOption = courseOptions.find(item => item.id === COURSE_ID);
      if (!courseOption) throw new Error("Expected the Study Group test course");
      const otherCourse = courseOptions.find(item => item.id !== COURSE_ID && item.title !== courseOption.title && item.shortDescription);
      if (!otherCourse) throw new Error("Expected a second entitled course with a description");
      await page.getByRole("button", { name: `+ ${copy.create}` }).click();
      const form = page.getByRole("dialog");
      const course = form.getByRole("combobox");
      const title = form.getByRole("textbox", { name: copy.groupTitle });
      const about = form.getByRole("textbox", { name: copy.about });
      await course.focus();
      await page.keyboard.press("Tab");
      await expect(title).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(about).toBeFocused();
      const selectCourse = async (label: string) => {
        await course.click();
        // Ant Design exposes virtual ARIA options separately from the visible menu.
        const menu = form.locator(".lg-ant-select-dropdown");
        await menu.locator(".lg-ant-select-item-option").filter({ has: page.getByText(label, { exact: true }) }).click();
        await expect(menu).toBeHidden();
      };
      await selectCourse(courseOption.title);
      await expect(title).toHaveValue(`${courseOption.title} (${member.nickname})`);
      await expect(about).toHaveValue(courseOption.shortDescription ?? "");
      await selectCourse(otherCourse.title);
      await expect(title).not.toHaveValue(`${courseOption.title} (${member.nickname})`);
      await expect(title).toHaveValue(new RegExp(` \\(${member.nickname}\\)$`));
      await title.fill("First custom draft");
      await selectCourse(courseOption.title);
      await expect(title).toHaveValue("First custom draft");
      await title.clear();
      await selectCourse(otherCourse.title);
      await selectCourse(courseOption.title);
      await expect(title).toHaveValue(`${courseOption.title} (${member.nickname})`);
      const name = `Course discussion ${Date.now()}`;
      await title.fill(name);
      await about.fill("Replace this draft when the course changes");
      await selectCourse(otherCourse.title);
      await expect(title).toHaveValue(name);
      await expect(about).toHaveValue(otherCourse.shortDescription!.slice(0, 200));
      await about.fill("");
      const created = page.waitForResponse(response => response.url().endsWith("/api/study-groups") && response.request().method() === "POST");
      await form.getByRole("button", { name: copy.create, exact: true }).click();
      expect(await (await created).json()).toMatchObject({ ok: true, data: { title: name, courseId: otherCourse.id } });
      await page.getByRole("button", { name: copy.openGroup, exact: true }).click();
      await expect(page.getByRole("heading", { name, level: 2 })).toBeVisible();
      await page.getByRole("button", { name: copy.editGroup }).click();
      await expect(about).toHaveValue("");
      await title.fill(name + " updated");
      await form.getByRole("button", { name: copy.save }).click();
      await expect(page.getByRole("heading", { name: name + " updated", level: 2 })).toBeVisible();
      await page.reload();
      await expect(page.getByRole("heading", { name: name + " updated", level: 2 })).toBeVisible();

      const excerpt = "A longer Study Group description. ".repeat(5).trim();
      await page.getByRole("button", { name: copy.editGroup }).click();
      await about.fill(excerpt);
      await form.getByRole("button", { name: copy.save }).click();
      const card = page.getByRole("complementary", { name: copy.title }).getByRole("button").filter({ hasText: name + " updated" });
      const summary = card.getByText(excerpt, { exact: true });
      await expect(summary).toHaveCSS("white-space", "nowrap");
      await expect(summary).toHaveCSS("text-overflow", "ellipsis");
      await expect(card.getByRole("heading")).toHaveCSS("font-weight", "700");
      expect(await summary.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);

      await page.getByRole("button", { name: `+ ${copy.create}` }).click();
      await selectCourse(otherCourse.title);
      await title.fill("Second title for the same course");
      await form.getByRole("button", { name: copy.create, exact: true }).click();
      await expect(form.getByRole("heading", { name: copy.errors.group_already_exists })).toBeVisible();
      await form.getByRole("button", { name: copy.confirmDuplicateGroup }).click();
      await expect(form).toHaveCount(0);
      await expect(page).not.toHaveURL(/\?group=/);
      await expect(card).toBeVisible();
      await expect(page.getByText("Second title for the same course", { exact: true })).toHaveCount(0);
    } finally {
      await member.context.close();
    }
  });
}
