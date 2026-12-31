import { expect, type Locator } from "playwright/test";

// A streamed page can briefly contain a hidden copy of the visible element.
// Require both counts to settle, so persistent duplicates still fail.
export async function expectSingleVisible(target: Locator) {
  await expect(target.filter({ visible: true })).toHaveCount(1);
  await expect(target).toHaveCount(1);
  await expect(target).toBeVisible();
}
