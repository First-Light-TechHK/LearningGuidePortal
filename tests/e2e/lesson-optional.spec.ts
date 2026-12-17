import { createServer, type ServerResponse } from "node:http";
import { expect, test } from "playwright/test";
import { getMessages } from "../../lib/i18n/messages";
import { register, entitle } from "./study-group-helpers";

// Hold real upstream responses until the learner has interacted. The app's
// own deadlines close these connections on timeout. No browser route mocks.
const calls: { tutor: ServerResponse[]; courseware: ServerResponse[] } = { tutor: [], courseware: [] };
const upstream = createServer((req, res) => {
  const path = new URL(req.url!, "http://localhost").pathname;
  if (path === "/api/user/ai-tutors") calls.tutor.push(res);
  else if (path.startsWith("/api/portal/v1/courseware/")) calls.courseware.push(res);
  else res.writeHead(404).end();
});
const alive = (res: ServerResponse) => !res.destroyed && !res.writableEnded;
function resolveTutor() {
  for (const res of calls.tutor.filter(alive)) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [
      { externalId: "epicureanism", available: true, courseRef: { source: "legacy", key: "epicureanism" } },
    ] }));
  }
}

test.beforeAll(async ({ baseURL }) => {
  const url = new URL(baseURL!);
  expect(url.hostname).toBe("127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    upstream.once("error", reject);
    upstream.listen(Number(url.port) + 1, url.hostname, resolve);
  });
});
test.afterAll(() => {
  upstream.closeAllConnections();
  upstream.close();
});
test.beforeEach(async ({ context, request }) => {
  calls.tutor.length = calls.courseware.length = 0;
  expect(await (await request.get("/api/health/config")).json()).toMatchObject({
    storage: "local", courseSource: "store", authentication: { emailVerification: "disabled" },
  });
  await context.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference", "essential"));
  await register(context, "lesson", "Reader");
});

test("the preview upgrade dialog works while Tutor is stalled and stays usable after timeout", async ({ page }) => {
  const copy = getMessages("zh-CN").previewAccess;
  await page.goto("/zh-CN/portal/courses/epicureanism/public-lesson", { waitUntil: "commit" });
  await expect(page.locator("[data-reading-tools][data-reading-sticky]")).toBeVisible();
  await page.locator("article > header").getByRole("button", { name: copy.choosePlan }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("link", { name: copy.cta })).toHaveAttribute("href", "/zh-CN/subscription?courseId=epicureanism");
  expect(calls.tutor).toHaveLength(1);
  expect(calls.tutor.filter(alive), "Tutor must still be pending after the dialog opens").toHaveLength(1);
  await expect.poll(() => calls.tutor.filter(alive).length).toBe(0);
  expect(calls.courseware).toHaveLength(0);
  await dialog.getByRole("button", { name: copy.close }).click();
  await expect(dialog).toBeHidden();
});

test("subscribed lesson is interactive before Tutor and courseware, and each can settle independently", async ({ page, context, baseURL }) => {
  await entitle(context, new URL(baseURL!).origin);
  const copy = getMessages("en-GB").previewVideoDesign;
  await page.goto("/en-GB/account/learn/epicureanism", { waitUntil: "commit" });
  const surface = page.locator("article [data-text-row]");
  await expect(surface).toContainText("Epicurus");
  const original = await surface.elementHandle();
  await expect(page.locator("[data-reading-tools][data-reading-sticky]")).toBeVisible();
  await page.getByRole("button", { name: copy.explore, exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(calls.tutor).toHaveLength(1);
  expect(calls.courseware).toHaveLength(1);
  expect(calls.tutor.filter(alive)).toHaveLength(1);
  expect(calls.courseware.filter(alive)).toHaveLength(1);
  resolveTutor();
  await expect(page.locator('[data-reading-tools] button[aria-expanded]')).toHaveText(copy.tutor);
  expect(calls.courseware.filter(alive), "Tutor must not wait for courseware").toHaveLength(1);
  await expect.poll(() => calls.courseware.filter(alive).length).toBe(0);
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toBeHidden();
  expect(await original!.evaluate(element => element.isConnected)).toBe(true);
});

test("a slow lesson reload can be read while both helpers time out", async ({ page, context, baseURL }) => {
  await entitle(context, new URL(baseURL!).origin);
  const url = "/zh-CN/account/learn/epicureanism";
  await page.goto(url);
  await expect(page.locator("[data-reading-tools][data-reading-sticky]")).toBeVisible();
  const cdp = await context.newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false, latency: 150, downloadThroughput: 240_000, uploadThroughput: 60_000, connectionType: "cellular3g",
  });
  await page.reload({ waitUntil: "commit" });
  await expect(page.locator("[data-reading-tools][data-reading-sticky]")).toBeVisible();
  const copy = getMessages("zh-CN").previewVideoDesign;
  await page.getByRole("button", { name: copy.explore, exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  expect(calls.tutor.filter(alive)).toHaveLength(1);
  expect(calls.courseware.filter(alive)).toHaveLength(1);
  await expect.poll(() => [...calls.tutor, ...calls.courseware].filter(alive).length).toBe(0);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(page.locator("article [data-text-row]").first()).toBeVisible();
  expect([calls.tutor.length, calls.courseware.length]).toEqual([2, 2]);
});
