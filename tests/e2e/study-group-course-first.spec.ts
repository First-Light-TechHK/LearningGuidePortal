import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { newMember } from "./study-group-helpers";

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
      await loaded;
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
      await expect(title).not.toHaveValue("");
      await expect(about).not.toHaveValue("");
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
    } finally {
      await member.context.close();
    }
  });
}
