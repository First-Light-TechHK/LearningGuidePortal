import "./scripts/register-tsconfig-paths.cjs";
import { defineConfig } from "playwright/test";

const port = 3027;
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: ["study-group-course-first.spec.ts", "study-group-async.spec.ts", "study-group-mobile-async.spec.ts"],
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: { baseURL, browserName: "chromium", launchOptions: { args: ["--mute-audio"] }, trace: "retain-on-failure" },
  webServer: {
    command: `node tests/e2e/study-group-create-server.mjs ${port}`,
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
    timeout: 900_000,
    env: {
      APP_ENV: "DEV",
      PAYMENT_MODE: "demo",
      STORAGE_BACKEND: "local",
      EMAIL_VERIFICATION_REQUIRED: "0",
      SESSION_SECRET: "e2e-session-secret-at-least-32-chars!!",
      NEXT_PUBLIC_APP_URL: baseURL,
      ADMIN_HOSTS: "admin.example.test",
      PORTAL_COURSE_SOURCE: "store",
      NEXT_DIST_DIR: ".next",
    },
  },
});
