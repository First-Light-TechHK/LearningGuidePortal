import { expect, test } from "playwright/test";

function rootLanguage(html: string) {
  return html.match(/<html\b[^>]*\blang="([^"]+)"/)?.[1] ?? null;
}

test("the first Chinese response and a no-script reload use the URL locale on html", async ({ page, request }) => {
  const response = await request.get("/zh-CN/privacy-policy");
  expect(response.ok()).toBeTruthy();
  expect(rootLanguage(await response.text())).toBe("zh-CN");

  await page.route("**/_next/**", route => route.abort());
  await page.goto("/zh-CN/privacy-policy");
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
});

test("soft language switching updates the root html language to match the destination URL", async ({ page }) => {
  await page.goto("/en-GB/privacy-policy");
  await expect(page.locator("html")).toHaveAttribute("lang", "en-GB");
  await page.getByRole("button", { name: /essential cookies only/i }).click();
  const documentStart = await page.evaluate(() => performance.timeOrigin);
  await page.getByRole("link", { name: "切换到简体中文" }).click();
  await page.waitForURL(/\/zh-CN\/privacy-policy$/, { timeout: 60_000 });
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);

  await page.getByRole("link", { name: "Switch to English (UK)" }).click();
  await page.waitForURL(/\/en-GB\/privacy-policy$/, { timeout: 60_000 });
  await expect(page.locator("html")).toHaveAttribute("lang", "en-GB");
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStart);
});
