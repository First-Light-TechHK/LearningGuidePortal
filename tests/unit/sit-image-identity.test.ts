import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { GET } from "../../app/api/health/route";

const sha = "37".repeat(20);
test("SIT image label, tag, Docker build input and health share the clean checkout identity", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "sit archive "));
  const previous = process.env;
  t.after(() => { process.env = previous; rmSync(cwd, { recursive: true, force: true }); });
  const script = resolve("scripts/publish-sit-image.mjs");
  const stub = join(cwd, "stub.cjs");
  const calls = join(cwd, "calls.jsonl");
  const offline: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: cwd, HOME: cwd, TMPDIR: cwd };
  // No executable is reachable through PATH. Intercept the CLI before the ESM import.
  writeFileSync(stub, `
    const { appendFileSync } = require("node:fs");
    require("node:child_process").execFileSync = (program, args) => {
      appendFileSync("calls.jsonl", JSON.stringify([program, ...args]) + "\\n");
      if (program === "git" && args[0] === "rev-parse") return process.env.FIXTURE_HEAD;
      if (program === "git" && args[0] === "status") return process.env.DIRTY || "";
      if (program === "docker" && ["build", "login", "push"].includes(args[0])) return "";
      if (program === "aws" && args[1] === "get-login-password") return "test";
      if (program === "aws" && args[1] === "describe-images")
        return JSON.stringify({imageDetails: [{imageDigest: "sha256:" + "a".repeat(64)}]});
      throw new Error("unexpected command");
    };
    require("node:module").syncBuiltinESMExports();
  `);
  function exercise(head: string, trigger: string, dirty = "") {
    writeFileSync(calls, "");
    const result = spawnSync(process.execPath, ["--require", stub, script], {
      cwd, encoding: "utf8", env: { ...offline, FIXTURE_HEAD: head, GITHUB_SHA: trigger, DIRTY: dirty },
    });
    const commands: string[][] = readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line));
    return { result, commands };
  }
  for (const [head, trigger, dirty] of [["1234567", "1234567"], ["x".repeat(40), sha], [sha, "b".repeat(40)], [sha, sha, " M file"]]) {
    const { result, commands } = exercise(head, trigger, dirty);
    assert.notEqual(result.status, 0);
    assert.ok(commands.length > 0 && commands.every(([name]) => name === "git"));
  }
  const { result, commands } = exercise(sha, sha);
  assert.equal(result.status, 0, result.stderr);
  const build = commands.find(([name, action]) => name === "docker" && action === "build")!;
  assert.equal(build[build.indexOf("--label") + 1], "org.opencontainers.image.revision=" + sha);
  assert.ok(build[build.indexOf("-t") + 1].endsWith(":sit-" + sha));
  const arg = build[build.indexOf("--build-arg") + 1];
  assert.equal(arg, "BUILD_COMMIT=" + sha);
  assert.match(readFileSync("Dockerfile", "utf8"), /ARG BUILD_COMMIT\s+RUN BUILD_COMMIT="\$BUILD_COMMIT" npm run build/);
  assert.match(readFileSync("Dockerfile", "utf8"), /COPY --from=builder \/app\/\.next \.\/\.next/);
  assert.equal(existsSync(join(cwd, ".git")), false);
  const writer = resolve("scripts/write-build-identity.mjs");
  const generate = (value: string) => spawnSync(process.execPath, [writer], {
    cwd, env: { ...offline, BUILD_COMMIT: value }, encoding: "utf8",
  });
  assert.notEqual(generate("short").status, 0);
  assert.equal(existsSync(join(cwd, ".next/build-identity.json")), false);
  const written = generate(arg.split("=")[1]);
  assert.equal(written.status, 0, written.stderr);
  process.env = { ...offline, APP_ENV: "SIT", APP_VERSION: sha, NEXT_DIST_DIR: join(cwd, ".next") };
  const health = await (await GET()).json();
  assert.equal(health.buildCommit, sha);
  assert.equal(health.version, sha);
  process.env.APP_VERSION = "c".repeat(40);
  assert.equal((await (await GET()).json()).buildCommit, sha);
});
