import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import type { EducationalBackground } from "../../contracts/profile";
import { build } from "esbuild";
import { chromium, type Locator } from "playwright";
import { getMessages } from "../../lib/i18n/messages";

/** Personal settings edits profile fields and offers no password change. */
test("personal settings edits profile fields and offers no password change", async () => {
  const bundle = await build({ stdin: { contents: `import React from 'react';import {createRoot} from 'react-dom/client';import {SettingsForm} from './components/portal/SettingsForm';import {getMessages} from './lib/i18n/messages';const root=createRoot(document.getElementById('root'));window.mountSettings=(locale, country, background)=>root.render(<SettingsForm key={locale} uiLocale={locale} initialLocale={locale} initialCountry={country} initialEducationalBackground={background} initialNickname="Learner" initialEmail="learner@example.test" hasAvatar={false} copy={getMessages(locale).settingsPage}/>);window.mountSettings('en-GB','China');`, resolveDir: process.cwd(), loader: "tsx" }, bundle: true, write: false, outfile: 'settings.js', loader: { '.css': 'local-css' }, platform: 'browser', jsx: "automatic", plugins: [{ name: "cropper", setup(b) { b.onResolve({ filter: /AvatarCropper$/ }, () => ({ path: "cropper", namespace: "stub" })); b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const AvatarCropper=()=>null" })); } }] });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "en-GB" });
    const requests: Array<Record<string, unknown>> = [];
    await page.route("http://settings.test/**", (route) => route.fulfill({ body: '<div id="root"></div>', contentType: "text/html" }));
    let user: Record<string, unknown> = { nickname: "Learner", country: "China", locale: "en-GB", ageRange: null, education: null, educationalBackground: null };
    let hold: Promise<void> | undefined;
    await page.route("**/api/me/profile", async route => {
      if (route.request().method() === "PATCH") {
        const update = route.request().postDataJSON() as Record<string, unknown>;
        requests.push(update);
        Object.assign(user, update);
        await hold;
      }
      return route.fulfill({ status: 200, json: { ok: true, user } });
    });
    await page.goto("http://settings.test/");
    await page.addStyleTag({ content: await readFile("app/portal-design.css", "utf8") });
    await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css"))!.text });
    await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js"))!.text });

    const name = page.locator('input[autocomplete="name"]');
    await name.waitFor();

    assert.equal(await page.locator("input[type='password']").count(), 0);
    assert.equal(await page.locator(".settings-password").count(), 0);
    assert.equal(await page.getByRole("heading", { name: getMessages("en-GB").settingsPage.newPassword as string, exact: true }).count(), 0);

    const country = page.locator("label").filter({ has: page.locator("#settings-country") });
    const countrySelect = country.locator(".lg-ant-select");
    const save = async (method = "PATCH") => {
      const [response] = await Promise.all([
        page.waitForResponse(reply => reply.url().endsWith("/api/me/profile") && reply.request().method() === method),
        page.locator(".settings-save-row button").click(),
      ]);
      assert.equal(response.status(), 200);
      await page.getByRole("status").waitFor();
    };
    await country.getByText("China", { exact: true }).waitFor();
    await save("GET");
    assert.equal(requests.length, 0);
    await country.getByText("China", { exact: true }).waitFor();

    await countrySelect.click();
    const countryInput = country.getByRole("combobox", { name: "Country/Region", exact: true });
    assert.equal(await countryInput.isEditable(), true);
    assert.equal(await countrySelect.evaluate(element => getComputedStyle(element).boxShadow), "none");
    await countryInput.fill("日本");
    await page.locator(".lg-ant-select-item-option").filter({ hasText: /^Japan$/ }).click();

    const background = page.getByRole("group", { name: "Educational background", exact: true });
    const category = background.getByRole("combobox", { name: "Educational background", exact: true });
    const field = background.getByRole("combobox", { name: "Educational field", exact: true });
    const openOptions = async (select: Locator) => {
      await select.click();
      await select.and(page.locator('[aria-expanded="true"]')).waitFor();
      const listboxId = await select.getAttribute("aria-controls");
      assert.ok(listboxId);
      const listbox = page.locator(`[id="${listboxId}"]`);
      await listbox.getByRole("option").first().waitFor();
      return listbox;
    };
    await background.getByText("Select your educational background", { exact: true }).waitFor();
    assert.equal(await field.count(), 0);

    const startingWidth = (await background.boundingBox())!.width;
    const categoryOptions = await openOptions(category);
    assert.equal(await category.isEditable(), false);
    assert.equal(await background.locator(".lg-ant-select").evaluate(element => getComputedStyle(element).boxShadow), "none");
    assert.deepEqual(await categoryOptions.getByRole("option").allTextContents(), ["Science", "Humanities"]);
    await categoryOptions.getByRole("option", { name: "Science", exact: true }).click();
    await field.waitFor();
    await background.getByText("Please select", { exact: true }).waitFor();
    assert.equal((await background.boundingBox())!.width, startingWidth);

    const scienceOptions = await openOptions(field);
    assert.deepEqual(await scienceOptions.getByRole("option").allTextContents(),
      ["Mathematics", "Physics", "Chemistry", "Engineering", "Economics", "ComputerScience", "Business", "Other"]);
    await scienceOptions.getByRole("option", { name: "ComputerScience", exact: true }).click();
    await background.getByTitle("ComputerScience", { exact: true }).waitFor();

    const categoryOptionsAgain = await openOptions(category);
    await categoryOptionsAgain.getByRole("option", { name: "Humanities", exact: true }).click();
    assert.equal(await background.getByTitle("ComputerScience", { exact: true }).count(), 0);
    const savesBeforeValidation = requests.length;
    await page.locator(".settings-save-row button").click();
    await page.getByRole("alert").filter({ hasText: "Please select a field for your educational background." }).waitFor();
    assert.equal(requests.length, savesBeforeValidation);

    const humanitiesOptions = await openOptions(field);
    assert.deepEqual(await humanitiesOptions.getByRole("option").allTextContents(), ["Philosophy", "History", "Sociology", "Literature", "Other"]);
    await humanitiesOptions.getByRole("option", { name: "History", exact: true }).click();
    await name.fill("test001");
    await save();
    assert.equal(requests.at(-1)?.nickname, "test001");
    assert.equal(requests.at(-1)?.country, "JP");
    assert.deepEqual(requests.at(-1)?.educationalBackground, { category: "humanities", field: "history" });
    assert.equal("areasOfInterest" in (requests.at(-1) ?? {}), false);
    assert.equal("currentPassword" in (requests.at(-1) ?? {}), false);
    assert.equal("newPassword" in (requests.at(-1) ?? {}), false);

    // A different tab changed the rest of the profile after this page was opened.
    Object.assign(user, { country: "FR", locale: "zh-CN", ageRange: "35–44", education: "Doctorate",
      educationalBackground: { category: "science", field: "physics" } });
    await name.fill(" Reader ");
    await save();
    assert.deepEqual(requests.at(-1), { nickname: "Reader" });
    assert.equal(await name.inputValue(), "Reader");
    await country.getByText("France", { exact: true }).waitFor();
    await background.getByTitle("Physics", { exact: true }).waitFor();
    await page.locator('label[for="settings-language"]').getByText(getMessages("en-GB").settingsPage.chinese, { exact: true }).waitFor();
    for (const id of ["settings-age", "settings-education"]) {
      const select = page.locator(`label[for="${id}"] .lg-ant-select`);
      await select.hover();
      await select.locator(".lg-ant-select-clear").click();
    }
    await save();
    assert.deepEqual(requests.at(-1), { ageRange: null, education: null });
    assert.equal(page.url(), "http://settings.test/");

    let release!: () => void;
    hold = new Promise<void>(resolve => { release = resolve; });
    await name.fill("First");
    const sent = page.waitForRequest(request => request.url().endsWith("/api/me/profile"));
    await page.locator(".settings-save-row button").click();
    await sent;
    await name.fill("Second");
    release();
    await page.locator(".settings-save-row button:enabled").waitFor();
    assert.equal(await name.inputValue(), "Second");
    assert.equal(await page.getByRole("status").count(), 0);
    await save();
    assert.deepEqual(requests.at(-1), { nickname: "Second" });

    user = { ...user, nickname: "Learner", locale: "zh-CN", country: "Hong Kong SAR",
      educationalBackground: { category: "humanities", field: "history" } };
    await page.evaluate(() => {
      const mountSettings = (window as Window & { mountSettings?: (locale: string, country: string, background: EducationalBackground) => void }).mountSettings;
      if (!mountSettings) throw new Error("Settings test entry point is missing");
      mountSettings("zh-CN", "Hong Kong SAR", { category: "humanities", field: "history" });
    });
    await country.getByText("中国香港特别行政区", { exact: true }).waitFor();
    const chineseInput = country.getByRole("combobox", { name: "国家/地区", exact: true });
    await chineseInput.click();
    await chineseInput.fill("Brazil");
    await page.locator(".lg-ant-select-item-option").filter({ hasText: /^巴西$/ }).click();
    await save();
    assert.equal(requests.at(-1)?.country, "BR");
    assert.equal("educationalBackground" in (requests.at(-1) ?? {}), false);

    const chineseBackground = page.getByRole("group", { name: "专业背景", exact: true });
    await chineseBackground.getByTitle("人文", { exact: true }).waitFor();
    await chineseBackground.getByTitle("历史学", { exact: true }).waitFor();
    await page.setViewportSize({ width: 360, height: 800 });
    const selects = chineseBackground.locator(".lg-ant-select");
    const firstBox = (await selects.nth(0).boundingBox())!;
    const secondBox = (await selects.nth(1).boundingBox())!;
    const groupBox = (await chineseBackground.boundingBox())!;
    assert.equal(firstBox.y, secondBox.y);
    assert.ok(secondBox.x + secondBox.width <= groupBox.x + groupBox.width + 1);
    await selects.nth(0).hover();
    await selects.nth(0).locator(".lg-ant-select-clear").click();
    await chineseBackground.getByText("请选择", { exact: true }).waitFor();
    assert.equal(await chineseBackground.getByRole("combobox", { name: "专业方向", exact: true }).count(), 0);
    await save();
    assert.equal(requests.at(-1)?.educationalBackground, null);

    // An untouched suggestion must yield to another tab. Selecting the
    // suggestion explicitly is a user choice, even if the value is unchanged.
    user = { ...user, locale: "en-GB", country: "JP", educationalBackground: null };
    await page.evaluate(() => {
      const { mountSettings } = window as Window & { mountSettings?: (locale: string, country: null) => void };
      if (!mountSettings) throw new Error("Settings test entry point is missing");
      mountSettings("en-GB", null);
    });
    await country.getByText("United Kingdom", { exact: true }).waitFor();
    await countryInput.click();
    await countryInput.fill("United Kingdom");
    await page.locator(".lg-ant-select-item-option").filter({ hasText: /^United Kingdom$/ }).click();
    await save();
    assert.deepEqual(requests.at(-1), { country: "GB" });
    await country.getByText("United Kingdom", { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});
