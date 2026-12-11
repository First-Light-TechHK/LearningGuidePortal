import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { COURSE_ID, newMember } from "./study-group-helpers";

for (const locale of ["en-GB", "zh-CN"] as const) {
  test(`a learner can create and edit a group with no About text in ${locale}`, async ({ browser, baseURL }) => {
    const copy = getMessages(locale).studyGroupsPage;
    const member = await newMember(browser, baseURL!, "course-first", "Study host", {
      initScript: () => localStorage.setItem("learning-guide-cookie-preference", "essential"),
    });
    try {
      const page = await member.context.newPage();
      const loaded = page.waitForResponse(response => response.url().includes("study-groups?view=courses") && response.ok());
      await page.goto(`/${locale}/portal/study-groups`);
      const { data: courseOptions } = await (await loaded).json();
      const courseOption = courseOptions.find((item: { id: string }) => item.id === COURSE_ID);
      expect(courseOption).toBeTruthy();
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
      await course.click();
      await page.keyboard.press("Enter");
      await expect(title).toHaveValue(`${courseOption.title} (${member.nickname})`);
      await expect(about).toHaveValue(courseOption.shortDescription ?? "");
      const name = `Course discussion ${Date.now()}`;
      await title.fill(name);
      await about.fill("");
      await form.getByRole("button", { name: copy.create, exact: true }).click();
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
      await course.click();
      await page.keyboard.press("Enter");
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
