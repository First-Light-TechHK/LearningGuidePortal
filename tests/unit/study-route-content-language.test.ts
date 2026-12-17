import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { clearCookies, installNextHeadersMock, jsonRequest, SESSION_COOKIE, setCookie } from "../io/harness";
import { readProductData, writeProductData } from "./helpers/my-learning";

const repoDirectory = process.cwd();
const savedEnv = { ...process.env };
let testDirectory: string;
let store: typeof import("../../services/productStore");
let events: typeof import("../../app/api/study/events/route");
let preview: typeof import("../../app/api/study/preview/route");

before(async () => {
  installNextHeadersMock();
  testDirectory = await mkdtemp(path.join(repoDirectory, ".tmp-study-route-content-language-"));
  process.chdir(testDirectory);
  Object.assign(process.env, {
    APP_ENV: "DEV",
    STORAGE_BACKEND: "local",
    EMAIL_VERIFICATION_REQUIRED: "0",
    PAYMENT_MODE: "demo",
    LOCAL_SOCIAL_LOGIN: "0",
    SESSION_SECRET: "test-session-secret-with-at-least-32-characters",
  });
  delete process.env.DATABASE_URL;
  store = await import("../../services/productStore");
  events = await import("../../app/api/study/events/route");
  preview = await import("../../app/api/study/preview/route");
});

after(async () => {
  process.chdir(repoDirectory);
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
  clearCookies();
  if (testDirectory) await rm(testDirectory, { recursive: true, force: true });
});

test("study routes accept and persist localized final video segment ids", async () => {
  const data = await store.ensureProductData();
  const course = data.courses[0];
  assert.ok(course);
  const lesson = course.sections[0].lessons[0];
  assert.ok(lesson);
  course.defaultContentLanguage = "en-GB";
  const segments = (language: string) => [1, 2].map(index => ({
    id: `${language}-part-${index}`,
    title: `${language} part ${index}`,
    type: "video" as const,
    mode: "lecture" as const,
    url: `https://media.example.test/${language}-${index}.mp4`,
    nodes: [],
    videoSegment: { id: `${language}-segment-${index}`, index: index - 1, offsetSeconds: (index - 1) * 45, durationSeconds: 45 },
  }));
  const english = segments("en");
  const chinese = segments("zh");
  lesson.contents = english;
  lesson.mediaByLanguage = {
    "en-GB": { contents: english, durationSeconds: 90 },
    "zh-CN": { contents: chinese, durationSeconds: 90 },
  };
  await writeProductData(data);

  const user = await store.registerUser({ email: "study-route-language@example.test", password: "Passw0rd!123" });
  await store.verifyEmailToken(await store.issueEmailVerificationToken(user.id));
  const quote = await store.createQuote(user.id, "everything-pc-6");
  await store.completeDemoCheckout(user.id, quote.quote.id);
  const token = (await store.createSession(user.id)).token;
  setCookie(SESSION_COOKIE, token);

  const { PUT } = await import("../../app/api/courses/[courseId]/learning-mode/route");
  for (const [language, point] of [["zh-CN", "zh-part-1"], ["en-GB", "en-part-1"]] as const) {
    const request = new Request("http://localhost/api/courses/" + course.id + "/learning-mode", {
      method: "PUT", headers: { origin: "http://localhost", cookie: SESSION_COOKIE + "=" + token, "Content-Language": language },
      body: JSON.stringify({ mode: "video", lessonId: lesson.id, accessContext: "entitled", intent: "entry" }),
    });
    const response = await PUT(request, { params: Promise.resolve({ courseId: course.id }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.position.contentId, point);
  }

  const send = (endpoint: string, language: string, contentId: string, clientEventId: string) => {
    const payload = { courseId: course.id, lessonId: lesson.id, contentLanguage: language, contentId, learningMode: "video", event: "complete", seconds: 0, clientEventId };
    const request = jsonRequest("POST", `http://localhost${endpoint}`, payload);
    return endpoint.endsWith("/preview") ? preview.POST(request) : events.POST(request);
  };

  assert.equal((await send("/api/study/events", "en-GB", "en-part-2", "events-en")).status, 200);
  assert.equal((await send("/api/study/events", "zh-CN", "zh-part-2", "events-zh")).status, 200);
  assert.equal((await send("/api/study/preview", "en-GB", "en-part-2", "preview-en")).status, 200);
  assert.equal((await send("/api/study/preview", "zh-CN", "zh-part-2", "preview-zh")).status, 200);

  for (const route of ["/api/study/events", "/api/study/preview"]) {
    assert.equal((await send(route, "zh-CN", "en-part-2", "reject-mixed-" + route)).status, 400);
    assert.equal((await send(route, "xx", "en-part-2", "reject-invalid-" + route)).status, 400);
  }
  const saved = await readProductData();
  assert.equal(saved.studyEvents.some((event: { clientEventId: string }) => event.clientEventId.startsWith("reject-")), false);
  const accepted = saved.studyEvents.filter((event: { clientEventId: string }) => ["events-en", "events-zh", "preview-en", "preview-zh"].includes(event.clientEventId));
  assert.deepEqual(accepted.map((event: { clientEventId: string; contentLanguage?: string; contentId?: string }) => [event.clientEventId, event.contentLanguage, event.contentId]), [
    ["events-en", "en-GB", "en-part-2"],
    ["events-zh", "zh-CN", "zh-part-2"],
    ["preview-en", "en-GB", "en-part-2"],
    ["preview-zh", "zh-CN", "zh-part-2"],
  ]);
});
