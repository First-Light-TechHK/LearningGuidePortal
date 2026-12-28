import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, test } from "playwright/test";
import { expectSingleVisible } from "./helpers/expect-single-visible";
import type { ProductData } from "../../contracts/product";
import { register } from "./study-group-helpers";

// Loaded exclusively by run-learner-regression.sh in its disposable copy.
// Use real Next production routes. No route.fulfill, external calls or checkout.
test("unrelated damaged study history cannot block preview or learning and runtime signs only media", async ({ page, context, baseURL }) => {
  expect(process.env.PORTAL_E2E_LOCAL_BUILD).toBe("1");
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1");
  expect((await (await context.request.get("/api/health/config")).json()).storage).toBe("local");
  const email = await register(context, "isolation", "Learner");
  const file = "data/knowledge_system/learning_guide/product.json";
  const before = await readFile(file, "utf8");
  const data: ProductData = JSON.parse(before);
  const student = data.users.find(user => user.email === email)!;
  const original = data.courses.find(course => course.id === "epicureanism")!;
  const now = new Date().toISOString();
  const media = "https://aitutor-data-851987565851.s3.ap-southeast-1.amazonaws.com/learning-guide/dev/documents/mvp/";
  const ids = ["a","b","c"].map(name => "isolation-" + name + "-" + randomUUID());
  for (const id of ids) {
    const course = structuredClone(original);
    course.id = course.slug = id;
    const [lesson, other] = course.sections[0].lessons;
    // Keep the existing lesson body. Only add metadata for runtime signing.
    lesson.contents = [{ id: "reading", type: "text", mode: "lecture", title: media + "title.png",
      html: "<p>" + lesson.body.split("\n")[0] + "</p>",
      nodes: [{ id: "inline", type: "text", title: "Details", triggerTime: 0, thumbnail: media + "preview.png" }] }];
    if (id === ids[1]) {
      other.mediaByLanguage = { "zh-CN": { contents: [null], durationSeconds: null } } as unknown as typeof other.mediaByLanguage;
    }
    data.courses.push(course);
    if (id === ids[2]) continue;
    data.entitlements.push({ id: randomUUID(), courseId: id, userId: student.id, scope: "course", scopeId: id,
      device: "pc", state: "active", source: "trial", validTo: "2099-01-01T00:00:00Z" });
    data.studyRecords.push({ id: randomUUID(), courseId: id, userId: student.id, accessContext: "entitled",
      startedAt: now, updatedAt: now, currentLessonId: lesson.id, currentMode: "text", totalSeconds: 0, progress: 0,
      completedAt: null, ...(id === ids[1] ? { lessonBookmarksByLanguage: { "zh-CN": { [other.id]: { video: null } } } } : {})
    } as unknown as ProductData["studyRecords"][number]);
  }
  try {
    await writeFile(file, JSON.stringify(data));
    await page.addInitScript(() => localStorage.setItem("learning-guide-cookie-preference","essential"));
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.name));
    for (const locale of ["zh-CN","en-GB"]) {
      for (const route of ["account/learn/" + ids[0], "portal/courses/" + ids[2] + "/public-lesson"]) {
        const response = await page.goto("/" + locale + "/" + route);
        expect(response?.status()).toBe(200);
        await expect(page.locator("article [data-text-row]")).toContainText("Epicurus");
        if (route.startsWith("account")) {
          const body = await response!.text();
          expect(/preview\.png\?[^"\s]+X-Amz-Signature/.test(body)).toBe(true);
          expect(body.includes("title.png?")).toBe(false);
        }
      }
      await page.goto("/" + locale + "/account/my-learning");
      await expect(page.locator("body")).toContainText(original.title);
    }
    expect(errors).toEqual([]);
  } finally {
    await page.goto("about:blank");
    await writeFile(file,before);
  }
});

test("one Start click opens the mode chooser, restores the action and saves only on confirmation", async ({ page, context, baseURL }) => {
  expect(process.env.PORTAL_E2E_LOCAL_BUILD).toBe("1");
  expect(new URL(baseURL!).hostname).toBe("127.0.0.1");
  expect(await (await context.request.get("/api/health/config")).json()).toMatchObject({ storage: "local", courseSource: "store" });
  const email = await register(context, "first-entry", "First entry");
  const file = "data/knowledge_system/learning_guide/product.json";
  const before = await readFile(file, "utf8");
  const data: ProductData = JSON.parse(before);
  const userId = data.users.find(user => user.email === email)!.id;
  const courseId = "modeling-life", lessonId = "modeling-life-lesson-1";
  data.entitlements.push({ id: randomUUID(), courseId, userId, scope: "course", scopeId: courseId,
    device: "pc", state: "active", source: "trial", validTo: "2099-01-01T00:00:00Z" });
  const detail = `/en-GB/portal/courses/${courseId}`;
  const chooser = `${detail}?lessonEntry=${lessonId}`;
  const start = page.locator(`[data-lesson-id="${lessonId}"]`).getByRole("link", { name: "Start", exact: true });
  const dialog = page.getByRole("dialog");
  const writes: string[] = [];
  let studyEvents = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (request.method() === "POST" && url.pathname === "/api/study/events") studyEvents++;
    if (request.method() === "PUT" && url.pathname === `/api/courses/${courseId}/learning-mode`) writes.push(request.postDataJSON().mode);
  });
  async function openOnce() {
    await expect(start).toHaveAttribute("href", chooser);
    await start.click();
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(chooser);
    await expect(dialog.getByRole("radio")).toHaveCount(2);
    for (const mode of ["text", "video"]) await expect(dialog.locator(`input[value="${mode}"]`)).toBeEnabled();
    await expect(dialog.locator(":focus")).toHaveCount(1);
    expect(writes).toEqual([]);
  }
  async function expectReturnPosition() {
    const top = await page.evaluate(() => Number(sessionStorage.getItem("test:lesson-entry-y")));
    expect(top).toBeGreaterThan(0);
    await expect(start).toBeInViewport();
    await expect(start).toBeFocused();
    expect(await page.evaluate(() => scrollY)).toBeCloseTo(top, 0);
  }
  try {
    await writeFile(file, JSON.stringify(data));
    await page.addInitScript(() => {
      localStorage.setItem("learning-guide-cookie-preference", "essential");
      // Each click can start at a different position, especially after closing the dialog.
      document.addEventListener("click", event => {
        if (event.target instanceof Element && event.target.closest("a[data-course-cta-link]")) {
          sessionStorage.setItem("test:lesson-entry-y", String(window.scrollY));
        }
      }, true);
    });
    await page.setViewportSize({ width: 960, height: 540 });
    await page.goto(detail);
    await expect(dialog).toBeHidden();
    await start.scrollIntoViewIfNeeded();
    await expect(start).toBeInViewport();
    await openOnce();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(detail);
    await expectReturnPosition();
    for (const refresh of [false, true]) {
      await openOnce();
      if (refresh) {
        await page.reload();
        await expect(dialog).toBeVisible();
        await expect(page).toHaveURL(chooser);
      }
      await page.goBack();
      await expect(page).toHaveURL(detail);
      await expect(dialog).toBeHidden();
      await expectReturnPosition();
    }
    await page.reload();
    await openOnce();
    await dialog.locator("label").filter({ has: page.locator('input[value="text"]') }).click();
    await expect(dialog.locator('input[value="text"]')).toBeChecked();
    expect(writes).toEqual([]);
    expect(studyEvents).toBe(0);
    const pending: ProductData = JSON.parse(await readFile(file, "utf8"));
    expect(pending.studyRecords.filter(record => record.userId === userId && record.courseId === courseId)).toHaveLength(0);
    await dialog.getByRole("button", { name: /continue/i }).click();
    await expect(page).toHaveURL(url => url.pathname === `/en-GB/account/learn/${courseId}`
      && url.searchParams.get("lessonId") === lessonId && url.searchParams.get("viewMode") === "text");
    await expect(page.locator("article [data-text-row]").first()).toBeVisible();
    expect(writes).toEqual(["text"]);
    const view = await page.request.get(`/api/portal/courses/${courseId}?locale=en-GB`);
    expect((await view.json()).page.preferredMode).toBe("text");
    await page.goto(detail);
    const resume = page.locator(`[data-lesson-id="${lessonId}"] a[data-course-cta-link]`);
    await expectSingleVisible(resume);
    await expect(resume).toHaveAttribute("href", `/en-GB/account/learn/${courseId}?lessonId=${lessonId}`);
  } finally {
    await page.goto("about:blank");
    await writeFile(file, before);
  }
});
