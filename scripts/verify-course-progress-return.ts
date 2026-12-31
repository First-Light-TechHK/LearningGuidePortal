import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { chromium, type APIResponse } from "playwright";
import { getMessages } from "../lib/i18n/messages";
import { lessonForLanguage } from "../lib/adminCourseAdapter";
import { lessonEffectiveLanguage } from "../lib/effectiveLanguage";
import type { Locale, ProductLesson } from "../contracts/product";

type DriverEvent = {
  courseId: string;
  lessonId: string;
  contentId: string;
  contentLanguage: Locale;
  learningMode: "video";
  event: "open" | "complete";
  completeLesson?: true;
  seconds: number;
  clientEventId: string;
};

type DriverLesson = { id: string; contentId: string; effectiveLanguage: Locale };

type DriverResponse = Pick<APIResponse, "status" | "json" | "headers">;
type DriverRequest = {
  post(url: string, options: { data: DriverEvent }): Promise<DriverResponse>;
  get(url: string): Promise<DriverResponse>;
};

export async function verifyReviewReturn(request: DriverRequest, origin: string, locale: Locale,
  course: { id: string; slug: string }, first: DriverLesson, second: DriverLesson) {
  const studyUrl = new URL("/api/study/events", origin).href;
  const detailUrl = new URL("/api/portal/courses/" + encodeURIComponent(course.slug), origin);
  detailUrl.searchParams.set("locale", locale);

  async function study(lesson: DriverLesson, event: DriverEvent["event"]) {
    const response = await request.post(studyUrl, { data: { courseId: course.id, lessonId: lesson.id,
      contentId: lesson.contentId, contentLanguage: locale, learningMode: "video", event,
      ...(event === "complete" ? { completeLesson: true } : {}), seconds: 0, clientEventId: randomUUID() } });
    assert.equal(response.status(), 200);
    const { record } = await response.json();
    assert.equal(record?.courseId, course.id, "Study saves the position in the requested course");
    assert.equal(record.lastViewedByLanguage?.[lesson.effectiveLanguage]?.lessonId, lesson.id,
      `Study saves the position in its effective language (${lesson.effectiveLanguage})`);
    assert.equal(record.progress, 0);
  }

  await study(second, "open");
  await study(first, "open");
  const review = await request.get(detailUrl.href);
  assert.equal(review.status(), 200);
  assert.equal((await review.json()).page.actionLessonId, first.id, "the latest unfinished review becomes the return target");

  await study(first, "complete");
  const current = await request.get(detailUrl.href);
  assert.equal(current.status(), 200);
  const { page } = await current.json();
  assert.ok(page.syllabus.some((lesson: { lessonId: string; completed?: boolean }) => lesson.lessonId === first.id && lesson.completed));
  assert.equal(page.actionLessonId, second.id, "completing the reviewed Lesson advances the return target");
  assert.equal(current.headers()["cache-control"], "private, no-store");
  assert.ok(current.headers().vary.split(/,\s*/).includes("Cookie"));
}

// Real production Next history navigation; all Users/Orders/Study data are disposable.
async function main() {
  const repo = process.cwd(), environment = { ...process.env }, dist = process.env.NEXT_DIST_DIR || ".next-course-resume-check";
  await readFile(path.join(repo, dist, "BUILD_ID"));
  const probe = createServer();await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port, origin = `http://127.0.0.1:${port}`;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const temporary = await mkdtemp(path.join(tmpdir(), "lg-course-progress-"));
  const output = path.join(repo, "test-results/course-progress-return");await mkdir(output, { recursive: true });
  Object.assign(process.env, {
    STORAGE_BACKEND: "local", APP_ENV: "DEV", PAYMENT_MODE: "demo", LOCAL_SOCIAL_LOGIN: "0",
    DATABASE_URL: "", DATA_S3_BUCKET: "", KS_TUTOR_BASE_URL: "", NEXT_DIST_DIR: dist,
    NEXT_PUBLIC_APP_URL: origin, SESSION_SECRET: "course-progress-disposable-test-secret", ADMIN_HOSTS: "admin.example.test",
    AWS_ACCESS_KEY_ID: "local-verification-only", AWS_SECRET_ACCESS_KEY: "local-verification-only", AWS_EC2_METADATA_DISABLED: "true",
  });
  process.chdir(temporary);
  let server: ReturnType<typeof spawn> | undefined, browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const store = await import("../services/productStore");
    const loadedCourse = await store.getProductCourse("modeling-life");
    assert.ok(loadedCourse);
    const course = loadedCourse;
    const lessons = course.sections.flatMap(section => section.lessons), second = lessons[1];
    const users = [];
    for (const locale of ["en-GB", "zh-CN"] as const) {
      const email = `resume-${locale.toLowerCase()}@example.test`, password = "Local-password1";
      const user = await store.registerUser({ email, password, nickname: "Resume Learner" });
      await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
      const { quote } = await store.createQuote(user.id, "science-pc-6");await store.completeDemoCheckout(user.id, quote.id);
      await store.saveCourseLearningMode(user.id, course.id, "video");
      users.push({ user, locale, email, password });
    }
    let startupOutput = "", readinessStatus: number | undefined;
    server = spawn(process.execPath, [path.join(repo, "node_modules/next/dist/bin/next"), "start", repo, "-p", String(port), "--hostname", "127.0.0.1"], { cwd: temporary, env: process.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    server.stdout?.on("data", chunk => { startupOutput = (startupOutput + chunk.toString()).slice(-8000); });
    server.stderr?.on("data", chunk => { startupOutput = (startupOutput + chunk.toString()).slice(-8000); });
    let ready = false;
    for (let attempt = 0; attempt < 80; attempt++) {
      try { const response = await fetch(`${origin}/en-GB/portal/sign-in`, { signal: AbortSignal.timeout(2000) }); readinessStatus = response.status; if (response.ok) { ready = true;break; } } catch { /* Wait for the isolated server. */ }
      if (server.exitCode !== null) throw new Error("Isolated Next server stopped");
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    assert.ok(ready, `Isolated Next server did not become ready (last HTTP status ${readinessStatus}). ${startupOutput}`);browser = await chromium.launch();
    for (const { locale, email, password } of users) {
      const context = await browser.newContext(), page = await context.newPage(), copy = getMessages(locale).courseDetailDesign;
      await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      assert.equal((await context.request.post(`${origin}/api/auth/login`, { data: { email, password } })).status(), 200);
      const target = `${origin}/${locale}/portal/courses/${course.slug}`;
      const starts = page.locator('[data-syllabus] [data-course-cta-link="continue_learning"]');
      const start = page.locator(`[data-syllabus] [data-lesson-id="${second.id}"] [data-course-cta-link="continue_learning"]`);
      const expected: string = `/${locale}/account/learn/${course.id}?lessonId=${second.id}`;
      await page.goto(target);await start.waitFor();
      assert.equal(await starts.count(), lessons.length);
      assert.equal(await start.getAttribute("href"), expected);
      // Keep a first-Lesson snapshot in Next's client-router history.
      await page.locator("header .portal-brand").click();await page.waitForURL(`${origin}/${locale}/portal`);
      await page.waitForLoadState("networkidle");
      function localizedLesson(lesson: ProductLesson, effectiveLanguage = lessonEffectiveLanguage(course, lesson, locale)) {
        return lessonForLanguage(lesson, effectiveLanguage, course.defaultContentLanguage, locale);
      }
      function targetPoint(lesson: ProductLesson): DriverLesson {
        const effectiveLanguage = lessonEffectiveLanguage(course, lesson, locale);
        const point = localizedLesson(lesson, effectiveLanguage).contents?.find(content => content.type === "video" && content.active !== false);
        assert.ok(point, "The fixture needs a video in the effective language");
        return { id: lesson.id, contentId: point.id, effectiveLanguage };
      }
      await verifyReviewReturn(context.request, origin, locale, course, targetPoint(lessons[0]), targetPoint(second));
      await page.goBack();await start.waitFor();await page.waitForLoadState("networkidle");
      await page.waitForFunction(expected => document.querySelector('[data-syllabus] [data-course-primary="true"]')?.getAttribute("href") === expected, expected, { timeout: 10000 });
      assert.equal(await start.textContent(), copy.start);
      assert.equal(await page.locator('[data-syllabus] [data-course-primary="true"]').getAttribute("href"), expected);
      assert.equal(await starts.count(), lessons.length);
      for (const lesson of lessons) {
        const entry = page.locator(`[data-syllabus] [data-lesson-id="${lesson.id}"] [data-course-cta-link]`);
        assert.equal(await entry.locator("span").first().textContent(), lesson.id === lessons[0].id ? copy.review : copy.start);
        assert.equal(await entry.getAttribute('href'), `/${locale}/account/learn/${course.id}?lessonId=${lesson.id}`);
      }
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 1000 });
        await page.screenshot({ path: path.join(output, `${locale}-${width}.png`), fullPage: true });
      }
      for (const lesson of lessons) {
        await page.locator(`[data-syllabus] [data-lesson-id="${lesson.id}"] [data-course-cta-link]`).click();
        await page.waitForURL(`${origin}/${locale}/account/learn/${course.id}?lessonId=${lesson.id}`);
        await page.getByRole("heading", { name: localizedLesson(lesson).title, exact: true }).waitFor();
        await page.goto(target);await start.waitFor();
      }
      await context.close();
    }
    console.log("PASS: every entitled Lesson has its own working Start button; history restore follows the next available Lesson after completing the reviewed Lesson in both locales.");
  } finally {
    await browser?.close();
    if (server && server.exitCode === null) { const stopped = new Promise<void>(resolve => server!.once("exit", () => resolve()));server.kill();await stopped; }
    process.chdir(repo);process.env = environment;
    if (path.dirname(temporary) === tmpdir() && path.basename(temporary).startsWith("lg-course-progress-")) await rm(temporary, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error);process.exitCode = 1; });
}
