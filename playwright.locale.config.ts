import { defineConfig } from "playwright/test";
import local from "./playwright.studygroup-create.config";

if (!local.webServer || Array.isArray(local.webServer)) throw new Error("Expected isolated local Portal server");

// The catalogue signs media URLs locally. Never consult AWS profiles or metadata,
// nor allow this suite to send any S3 requests to a real endpoint.
export default defineConfig({
  ...local,
  testMatch: "locale-routes.spec.ts",
  timeout: 300_000,
  use: { ...local.use, trace: "off" },
  webServer: {
    ...local.webServer,
    env: {
      ...local.webServer.env,
      AWS_ACCESS_KEY_ID: "offline-local-signing",
      AWS_SECRET_ACCESS_KEY: "invalid-for-offline-tests",
      AWS_REGION: "ap-southeast-1",
      AWS_PROFILE: "",
      AWS_DEFAULT_PROFILE: "",
      AWS_SESSION_TOKEN: "",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
      AWS_EC2_METADATA_DISABLED: "true",
      AWS_ENDPOINT_URL: "http://127.0.0.1:9",
      AWS_ENDPOINT_URL_S3: "http://127.0.0.1:9",
    },
  },
});
