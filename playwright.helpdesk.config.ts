// Run via npm run test:e2e:helpdesk to use the current build and a disposable file store.
// The production Next server still runs the isolated DEV/demo and stub Admin profile.
import "./scripts/register-tsconfig-paths.cjs";
import { defineConfig } from "playwright/test";
import { HELPDESK_E2E, helpdeskAdminStubUrl, helpdeskArtifactDirs, helpdeskE2eServerEnv, helpdeskPortalPort } from "./tests/e2e/helpdesk-e2e-env";

const port = helpdeskPortalPort();
const baseURL = `http://127.0.0.1:${port}`;

const env = {
  APP_ENV: "DEV",
  PAYMENT_MODE: "demo",
  LOCAL_SOCIAL_LOGIN: "1",
  STORAGE_BACKEND: "local",
  EMAIL_VERIFICATION_REQUIRED: "0",
  SESSION_SECRET: "e2e-session-secret-at-least-32-chars!!",
  APP_VERSION: "e2e",
  // Checkout validates the origin of this run, including its selected port.
  NEXT_PUBLIC_APP_URL: baseURL,
  // In DEV, localhost / 127.0.0.1 count as BackOffice hosts unless ADMIN_HOSTS
  // says otherwise; learner pages need the learner site (as playwright.studygroup.config.ts).
  ADMIN_HOSTS: "admin.ilovelearningguide.com,admin.sit.ilovelearningguide.com",
  ...helpdeskE2eServerEnv(),
};

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: ["**/helpdesk-support.spec.ts", "**/helpdesk-i18n-1104.spec.ts"],
  outputDir: helpdeskArtifactDirs().results,
  workers: 1,
  timeout: 60_000,
  retries: 0,
  expect: { timeout: 20_000 },
  use: {
    baseURL,
    browserName: "chromium",
    screenshot: "only-on-failure",
    launchOptions: {
      args: ["--mute-audio", "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"],
    },
  },
  webServer: [
    {
      command: `npm run start -- --hostname 127.0.0.1 -p ${port}`,
      url: `${baseURL}/api/health`,
      reuseExistingServer: false,
      timeout: 180_000,
      env,
    },
    {
      // Stand-in for the BackOffice Helpdesk integration API (Common Questions, suggestions).
      command: `node tests/e2e/helpdesk-admin-stub.mjs ${HELPDESK_E2E.adminPort} ${HELPDESK_E2E.adminToken}`,
      url: `${helpdeskAdminStubUrl()}/__health`,
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
