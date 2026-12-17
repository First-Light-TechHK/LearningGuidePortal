// The learner and Helpdesk suites must keep independent servers and host routing.
// In DEV, an unset ADMIN_HOSTS sends 127.0.0.1 to the BackOffice sign-in page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import e2eConfig from "../../playwright.e2e.config";
import helpdeskConfig from "../../playwright.helpdesk.config";
import { HELPDESK_E2E, helpdeskArtifactDirs, helpdeskE2eServerEnv } from "../e2e/helpdesk-e2e-env";

type Server = { command: string; url: string; env?: Record<string, string>; reuseExistingServer?: boolean };
const servers = (value: unknown): Server[] => (Array.isArray(value) ? value : value ? [value] : []) as Server[];

test("playwright.e2e.config.ts keeps learner routing separate from the Helpdesk stub", () => {
  const list = servers(e2eConfig.webServer);
  assert.equal(list.length, 1, "one web server, as before");
  const env = list[0].env ?? {};
  if (env.APP_ENV === "DEV") {
    assert.equal(env.ADMIN_HOSTS, "admin.example.test");
    assert.notEqual(env.ADMIN_HOSTS, servers(helpdeskConfig.webServer)[0].env?.ADMIN_HOSTS);
  } else {
    assert.equal(env.APP_ENV, "PROD");
    assert.equal("ADMIN_HOSTS" in env, false);
  }
  for (const key of Object.keys(helpdeskE2eServerEnv())) assert.equal(key in env, false, key);
  const projects = (e2eConfig.projects ?? []).map((project) => project.name);
  assert.equal(projects.includes("e2e-helpdesk"), false);
  for (const project of e2eConfig.projects ?? []) {
    for (const match of ([] as unknown[]).concat(project.testMatch ?? [])) assert.doesNotMatch(String(match), /helpdesk/);
  }
});

test("the Helpdesk e2e config runs only the Helpdesk specs, on its own port, with the stub Admin and local-only env", () => {
  assert.deepEqual(([] as unknown[]).concat(helpdeskConfig.testMatch ?? []), ["**/helpdesk-support.spec.ts", "**/helpdesk-i18n-1104.spec.ts"]);
  const [portal, stub, ...rest] = servers(helpdeskConfig.webServer);
  assert.equal(rest.length, 0);
  assert.match(portal.command, /npm run start -- --hostname 127\.0\.0\.1 -p 3014\b/);
  assert.equal(portal.reuseExistingServer, false);
  assert.equal(stub.reuseExistingServer, false);
  assert.equal(helpdeskConfig.retries, 0);
  assert.equal(helpdeskConfig.use?.baseURL, "http://127.0.0.1:3014");
  const env = portal.env ?? {};
  assert.equal(env.APP_ENV, "DEV");
  assert.equal(env.STORAGE_BACKEND, "local");
  assert.equal(env.ADMIN_HOSTS, "admin.ilovelearningguide.com,admin.sit.ilovelearningguide.com");
  for (const [key, value] of Object.entries(helpdeskE2eServerEnv())) assert.equal(env[key], value, key);
  assert.match(stub.command, new RegExp(`helpdesk-admin-stub\\.mjs ${HELPDESK_E2E.adminPort} ${HELPDESK_E2E.adminToken}$`));
});

test("package.json runs the Helpdesk browser check through its own script", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["test:e2e:helpdesk"], /bash tests\/e2e\/run-helpdesk-regression\.sh$/);
});

test("Helpdesk keeps CI artifact paths and isolates custom ports unless overridden", () => {
  const root = resolve("test-output-root");
  assert.deepEqual(helpdeskArtifactDirs({ HELPDESK_ARTIFACT_ROOT: root }), {
    results: resolve(root, "test-results/helpdesk"),
    screenshots: resolve(root, "test-results/helpdesk-shots")
  });
  for (const port of ["3407", "3408"]) {
    assert.deepEqual(helpdeskArtifactDirs({ HELPDESK_ARTIFACT_ROOT: root, E2E_HELPDESK_PORT: port }), {
      results: resolve(root, `test-results/helpdesk-${port}`),
      screenshots: resolve(root, `test-results/helpdesk-shots-${port}`)
    });
  }
  assert.deepEqual(helpdeskArtifactDirs({
    HELPDESK_ARTIFACT_ROOT: root,
    E2E_HELPDESK_PORT: "3408",
    HELPDESK_RESULTS_DIR: "custom-results",
    HELPDESK_SHOTS_DIR: resolve("custom-shots")
  }), {
    results: resolve(root, "custom-results"),
    screenshots: resolve("custom-shots")
  });
});
