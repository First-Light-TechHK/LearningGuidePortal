import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);

test("local Feedback launcher injects one token and uses the configured Backoffice port", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "local-tutor-feedback-"));
  t.after(() => {
    assert.equal(path.dirname(root), tmpdir());
    return rm(root, { recursive: true, force: true });
  });
  const portal = path.join(root, "Portal");
  const backoffice = path.join(root, "Backoffice-dev", "server");
  const launcher = path.join(portal, "scripts", "local-tutor-feedback.mjs");
  for (const dir of ["scripts", ".next", "node_modules/next/dist/bin"]) await mkdir(path.join(portal, dir), { recursive: true });
  await mkdir(path.join(backoffice, "dist"), { recursive: true });
  await copyFile(new URL("../../scripts/local-tutor-feedback.mjs", import.meta.url), launcher);
  await copyFile(new URL("../../scripts/local-integration-env.mjs", import.meta.url), path.join(portal, "scripts", "local-integration-env.mjs"));

  const probes = [createServer().listen(0, "127.0.0.1"), createServer().listen(0, "127.0.0.1")];
  await Promise.all(probes.map(server => once(server, "listening")));
  const [portalPort, backofficePort] = probes.map(server => server.address().port);
  await Promise.all(probes.map(server => new Promise(resolve => server.close(resolve))));
  await writeFile(path.join(portal, ".env.local"), `STRIPE_LOCAL_PORT=${portalPort}\n`);
  await writeFile(path.join(portal, ".next", "BUILD_ID"), "fixture\n");
  await writeFile(path.join(backoffice, ".env"), `PORT=${backofficePort}\nDATABASE_URL=postgresql://localhost/fixture\n`);
  await writeFile(path.join(backoffice, "dist", "main.js"), `
    const token = process.env.TUTOR_FEEDBACK_SERVICE_TOKEN;
    require("node:http").createServer((request, response) => {
      response.statusCode = token && request.headers.authorization === "Bearer " + token ? 204 : 401;
      response.end();
    }).listen(Number(process.env.PORT), "127.0.0.1");
  `);
  const portalFixture = `
    const assert = require("node:assert/strict");
    const delay = require("node:timers/promises").setTimeout;
    (async () => {
      const { KS_TUTOR_BASE_URL, TUTOR_FEEDBACK_BACKOFFICE_URL, TUTOR_FEEDBACK_ENABLED, TUTOR_FEEDBACK_SERVICE_TOKEN } = process.env;
      assert.equal(KS_TUTOR_BASE_URL, "http://127.0.0.1:${backofficePort}");
      assert.equal(KS_TUTOR_BASE_URL, TUTOR_FEEDBACK_BACKOFFICE_URL);
      assert.equal(TUTOR_FEEDBACK_ENABLED, "true");
      const headers = { Authorization: "Bearer " + TUTOR_FEEDBACK_SERVICE_TOKEN };
      for (let attempt = 0; attempt < 40; attempt++) {
        const result = await fetch(KS_TUTOR_BASE_URL, { headers }).catch(() => null);
        if (result) { assert.equal(result.status, 204); console.log("shared token accepted"); return; }
        await delay(50);
      }
      throw new Error("Backoffice fixture did not start");
    })().catch(error => { console.error(error.message); process.exitCode = 1; });
  `;
  await writeFile(path.join(portal, "node_modules/next/dist/bin/next"), portalFixture);
  await writeFile(path.join(portal, "scripts", "local-stripe-sandbox.mjs"), `import { createRequire } from "node:module"; const require = createRequire(import.meta.url); ${portalFixture}`);
  const env = { ...process.env };
  for (const key of ["PORT", "DATABASE_URL", "STRIPE_LOCAL_PORT", "NEXT_DIST_DIR"]) delete env[key];
  for (const args of [[], ["--stripe"]]) {
    const { stdout } = await exec(process.execPath, [launcher, ...args], { env, timeout: 10000 });
    assert.match(stdout, /shared token accepted/);
  }
});
