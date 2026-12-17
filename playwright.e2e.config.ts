import "./scripts/register-tsconfig-paths.cjs";
import { defineConfig } from "playwright/test";

const ci = Boolean(process.env.CI);
// Local learner tests use the built app with file storage in a disposable checkout.
const localBuild = process.env.PORTAL_E2E_LOCAL_BUILD === "1";
const cloud = ci && !localBuild;
const port = cloud ? 8080 : Number(process.env.E2E_PORT || 3012);
const baseURL = `http://127.0.0.1:${port}`;
const sessionSecret = "e2e-session-secret-at-least-32-chars!!";

const localEnv = {
  APP_ENV: "DEV",
  ...(localBuild ? { KS_TUTOR_BASE_URL: `http://127.0.0.1:${port + 1}` } : {}),
  PAYMENT_MODE: "demo",
  LOCAL_SOCIAL_LOGIN: "1",
  STORAGE_BACKEND: "local",
  EMAIL_VERIFICATION_REQUIRED: "0",
  SESSION_SECRET: sessionSecret,
  PORTAL_LOGIN_GEO_EDGE_TOKEN: "test-only-location-edge-token-2026",
  APP_VERSION: "e2e",
  NEXT_PUBLIC_APP_URL: baseURL,
  // DEV treats loopback as BackOffice by default. Keep learner requests on the Portal.
  ADMIN_HOSTS: "admin.example.test",
  PORTAL_COURSE_SOURCE: "store",
  AWS_ACCESS_KEY_ID: "local-verification-only",
  AWS_SECRET_ACCESS_KEY: "local-verification-only",
  AWS_EC2_METADATA_DISABLED: "true",
  AWS_ENDPOINT_URL_S3: "http://127.0.0.1:1",
};

const ciEnv = {
  NODE_ENV: "production",
  APP_ENV: "PROD",
  PAYMENT_MODE: "stripe",
  LOCAL_SOCIAL_LOGIN: "0",
  STORAGE_BACKEND: "local",
  SESSION_SECRET: sessionSecret,
  APP_VERSION: "e2e",
  HOSTNAME: "127.0.0.1",
  PORT: String(port),
  NEXT_PUBLIC_APP_URL: "https://e2e.local.test",
};

const chromium = { use: { browserName: "chromium" as const } };

export default defineConfig({
  testDir: "./tests/e2e",
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL,
    launchOptions: {
      args: ["--mute-audio", "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1"],
    },
    browserName: "chromium",
  },
  webServer: {
    command: cloud || localBuild
      ? `npm run start -- --hostname 127.0.0.1 -p ${port}`
      : `npx next dev --hostname 127.0.0.1 -p ${port}`,
    url: cloud ? `${baseURL}/en-GB/portal` : `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 180_000,
    env: cloud ? ciEnv : localEnv,
  },
  projects: [
    {
      name: "e2e-cloud",
      ...chromium,
      testMatch: [
        "**/root-html-language.spec.ts",
        "**/E2E-B1-visitor-auth.spec.ts",
        "**/password-reset.spec.ts",
        "**/email-binding.spec.ts",
        "**/E2E-B1-negative.spec.ts",
      ],
    },
    ...(!cloud
      ? [
          {
            name: "e2e-local-demo",
            ...chromium,
            testMatch: [
              ...(!ci ? ["**/E2E-B1-purchase-learn.spec.ts"] : []),
              "**/E2E-B1-local-learner.spec.ts",
              ...(localBuild ? ["**/lesson-optional.spec.ts", "**/lesson-failure-boundaries.spec.ts"] : []),
              "**/catalogue-featured-course.spec.ts",
              "**/settings-login-devices.spec.ts",
              "**/password-roundtrip.spec.ts",
            ],
          },
        ]
      : []),
  ],
});
