import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, test } from "playwright/test";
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
