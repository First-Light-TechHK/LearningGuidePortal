import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBuildCommit } from "../../scripts/write-build-identity.mjs";

const sha = "a".repeat(40), old = "b".repeat(40);
const digest = "f".repeat(64);

test("clean Git builds identify their own commit, never a dirty checkout or an invalid SHA", () => {
  assert.equal(resolveBuildCommit({ gitHead: sha, dirty: false }), sha);
  assert.equal(resolveBuildCommit({ gitHead: sha, dirty: true }), null);
  assert.equal(resolveBuildCommit({ gitHead: "not-git", dirty: false }), null);
});

test("source archive identity tracks executable inputs and excludes runtime labelling and generated files", () => {
  const dir = mkdtempSync(join(tmpdir(), "lg-dev-id-"));
  try {
    const script = fileURLToPath(new URL("../../scripts/write-build-identity.mjs", import.meta.url));
    const run = () => {
      execFileSync(process.execPath, [script], { cwd: dir, env: { ...process.env, NEXT_DIST_DIR: ".test-dist", BUILD_COMMIT: "", APP_VERSION: old } });
      return JSON.parse(readFileSync(join(dir, ".test-dist/build-identity.json"), "utf8"));
    };
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app/page.ts"), "v1");
    const initial = run();
    assert.equal(initial.buildCommit, null);
    assert.match(initial.sourceDigest, /^[0-9a-f]{64}$/);
    writeFileSync(join(dir, ".env"), "APP_VERSION=dev");
    writeFileSync(join(dir, ".test-dist/output"), "generated");
    assert.deepEqual(run(), initial);
    writeFileSync(join(dir, "app/page.ts"), "v2");
    const rebuilt = run();
    assert.notEqual(rebuilt.sourceDigest, initial.sourceDigest);
    writeFileSync(join(dir, "package-lock.json"), "{}");
    assert.notEqual(run().sourceDigest, rebuilt.sourceDigest);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("DEV checks the actual build before stamping and rejects a stale label, branch or foreign service", async () => {
  const { verifyDevBuild, devVersionUpdate } = await import("../../scripts/release/dev-identity.mjs");
  const service = { service: "learning-guide", environment: "DEV", ready: true, buildCommit: null, sourceDigest: digest, buildId: "next-build", version: sha };
  const target = { sha, digest };
  assert.doesNotThrow(() => verifyDevBuild(service, target));
  for (const change of [{ ready: false }, { service: "other" }, { environment: "SIT" }, { sourceDigest: null }, { sourceDigest: "0".repeat(64) }, { buildCommit: old }, { version: old }]) {
    assert.throws(() => verifyDevBuild({ ...service, ...change }, target));
  }
  const source = { CodeRepository: {
    RepositoryUrl: "https://github.com/First-Light-TechHK/LearningGuidePortal", SourceDirectory: "/",
    SourceCodeVersion: { Type: "BRANCH", Value: "dev" },
    CodeConfiguration: { ConfigurationSource: "API", CodeConfigurationValues: {
      RuntimeEnvironmentVariables: { APP_VERSION: old, OTHER: "keep" },
      RuntimeEnvironmentSecrets: { PRIVATE: "ref" }, Runtime: "NODEJS_22", BuildCommand: "npm run build", StartCommand: "npm run start -- -p 8080"
    } }
  } };
  const before = structuredClone(source);
  const update = devVersionUpdate(source, target);
  const values = update.sourceConfiguration.CodeRepository.CodeConfiguration.CodeConfigurationValues;
  assert.deepEqual(source, before);
  assert.deepEqual(values.RuntimeEnvironmentSecrets, { PRIVATE: "ref" });
  assert.deepEqual(values.RuntimeEnvironmentVariables, { APP_VERSION: sha, OTHER: "keep", DEV_SOURCE_SHA256: digest });
  const guarded = devVersionUpdate(source, { ...target, previousBuildId: "old-build" });
  assert.equal(guarded.sourceConfiguration.CodeRepository.CodeConfiguration.CodeConfigurationValues.RuntimeEnvironmentVariables.DEV_PREVIOUS_BUILD_ID, "old-build");
  assert.equal(values.BuildCommand, "npm run build");
  assert.equal(devVersionUpdate(update.sourceConfiguration, target).changed, false);
  for (const invalid of [{ BuildCommand: "npm ci --prefix=elsewhere && npm run build" }, { Runtime: "PYTHON_3" }, { BuildCommand: "docker build ." }, { BuildCommand: "npm run build && docker build ." }, { StartCommand: "docker run app" }]) {
    const bad = structuredClone(source);
    Object.assign(bad.CodeRepository.CodeConfiguration.CodeConfigurationValues, invalid);
    assert.throws(() => devVersionUpdate(bad, target));
  }
  for (const invalid of [{ RepositoryUrl: "https://github.com/other/repo" }, { SourceDirectory: "subproject" }]) {
    const bad = structuredClone(source);
    Object.assign(bad.CodeRepository, invalid);
    assert.throws(() => devVersionUpdate(bad, target));
  }
  source.CodeRepository.SourceCodeVersion.Value = "sit";
  assert.throws(() => devVersionUpdate(source, target));
});

test("the DEV gate never relabels a different build and always checks after the update", async () => {
  const { attestDevRelease, previousDevVersion } = await import("../../scripts/release/dev-identity.mjs");
  const target = { sha, digest };
  const ready = { service: "learning-guide", environment: "DEV", ready: true, version: sha, sourceDigest: digest, buildCommit: null, buildId: "next-build" };
  const unstamped = { ...ready, version: "unknown" };
  assert.equal(previousDevVersion({ ...ready, version: old, sourceDigest: null }), "");
  assert.equal(previousDevVersion({ ...ready, buildCommit: old }), "");
  assert.equal(previousDevVersion(ready), sha);
  let writes = 0;
  const run = (before, after, checkHead = () => {}) => {
    const reads = [before, after];
    return attestDevRelease({ target, readHealth: () => reads.shift(), checkHead, stamp: () => { writes++; } });
  };
  await assert.rejects(run({ ...unstamped, sourceDigest: null }, ready));
  await assert.rejects(run({ ...unstamped, buildCommit: old }, ready));
  await assert.rejects(run(unstamped, ready, () => { throw new Error("dev moved"); }));
  assert.equal(writes, 0);
  await assert.rejects(run(unstamped, { ...ready, version: old }));
  await assert.rejects(run(unstamped, { ...ready, sourceDigest: "0".repeat(64) }));
  assert.equal(writes, 2);
  await run(unstamped, ready);
  assert.equal(writes, 3);
});

test("DEV rollback waits for readiness and never stamps before proving the restored source", async () => {
  const { readDevIdentity, attestDevRollback } = await import("../../scripts/release/dev-identity.mjs");
  const target = { sha, digest };
  const ready = { service: "learning-guide", environment: "DEV", ready: true, version: sha, sourceDigest: digest, buildCommit: null, buildId: "next-build" };
  let retries = 0;
  const health = await readDevIdentity(target, { requireReady: true, attempts: 2, wait: async () => {},
    request: async () => ++retries === 1 ? Response.json({ ...ready, ready: false }, { status: 503 }) : Response.json(ready) });
  assert.equal(health.ready, true);
  assert.equal(retries, 2);
  const calls = [];
  const deps = {
    target, checkHead: () => {}, deploy: async () => { calls.push("deploy"); return "operation"; },
    readHealth: async (_, opts) => {
      assert.equal(opts.requireReady, true);
      calls.push(opts.beforeStamp ? "before" : "after");
      return opts.beforeStamp ? { ...ready, version: "unknown" } : ready;
    },
    stamp: async () => { calls.push("stamp"); }
  };
  assert.equal(await attestDevRollback(deps), "operation");
  assert.deepEqual(calls, ["deploy", "before", "stamp", "after"]);
  calls.length = 0;
  await assert.rejects(attestDevRollback({ ...deps, readHealth: async () => ({ ...ready, sourceDigest: null }) }));
  assert.deepEqual(calls, ["deploy"]);
  calls.length = 0;
  await assert.rejects(attestDevRollback({ ...deps, checkHead: () => { throw new Error("new dev"); } }));
  assert.deepEqual(calls, []);
});

test("DEV refuses a newer head arriving after the first successful source check", async () => {
  const { attestDevRelease } = await import("../../scripts/release/dev-identity.mjs");
  let n = 0, stamps = 0;
  await assert.rejects(attestDevRelease({
    target: { sha, digest },
    checkHead: () => { if (++n === 2) throw new Error("dev moved"); },
    readHealth: async () => ({ service: "learning-guide", environment: "DEV", ready: true, sourceDigest: digest, buildCommit: null, buildId: "next-build" }),
    stamp: async () => { stamps++; },
  }), /dev moved/);
  assert.equal(stamps, 0);
});

test("an archive with the same source and a different release label needs a distinct build", async () => {
  const { attestDevRelease } = await import("../../scripts/release/dev-identity.mjs");
  const prior = { service: "learning-guide", environment: "DEV", ready: true, version: old, sourceDigest: digest, buildCommit: null, buildId: "previous-build" };
  let writes = 0;
  const run = (buildId, previousBuildId) => attestDevRelease({
    target: { sha, digest }, previousBuildId, checkHead() {}, stamp() { writes++; },
    readHealth: (_, options) => ({ ...prior, buildId, version: options?.beforeStamp ? old : sha })
  });
  await assert.rejects(run(prior.buildId, prior.buildId));
  await assert.rejects(run("fresh-build", ""));
  await assert.rejects(run(null, prior.buildId));
  assert.equal(writes, 0);
  await assert.rejects(attestDevRelease({
    target: { sha, digest }, previousBuildId: prior.buildId, checkHead() {}, stamp() {},
    readHealth: (_, opts) => opts?.beforeStamp ? { ...prior, buildId: "new-build" } : { ...prior, version: sha }
  }));
  await run("fresh-build", prior.buildId);
  assert.equal(writes, 1);
});

test("the pre-deployment check preserves an unready build id but never its rollback SHA", async () => {
  const { readDevBaseline, previousDevVersion, attestDevRelease } = await import("../../scripts/release/dev-identity.mjs");
  const unready = { service: "learning-guide", environment: "DEV", ready: false, version: "unknown", sourceDigest: digest, buildId: "not-ready", buildCommit: null };
  const read = (value, status = 503) => readDevBaseline({ request: async () => Response.json(value, { status }), attempts: 1 });
  const result = await read(unready);
  assert.equal(result.buildId, unready.buildId);
  assert.equal(previousDevVersion(result), "");
  await assert.rejects(attestDevRelease({ target: { sha, digest }, previousBuildId: result.buildId,
    checkHead() {}, readHealth: async () => unready, stamp() { assert.fail("must not stamp"); } }), /build id/);
  for (const change of [{ buildId: null }, { environment: "SIT" }, { service: "other" }, { ready: true }])
    await assert.rejects(read({ ...unready, ...change }));
  await assert.rejects(read(unready, 502));
  const legacy = { service: "learning-guide", environment: "DEV", ready: true, version: old, buildCommit: null };
  assert.equal(previousDevVersion(await read(legacy, 200)), "");
  await assert.rejects(readDevBaseline({ request: async () => { throw new Error("offline"); }, attempts: 1 }), /offline/);
});

test("record the source entering Next, even if the compiler rewrites its config", async () => {
  const { sourceDigest, buildWithIdentity, sourceSnapshot, changedInputs } = await import("../../scripts/write-build-identity.mjs");
  const dir = mkdtempSync(join(tmpdir(), "lg-compiler-"));
  try {
    writeFileSync(join(dir, "tsconfig.json"), "original");
    mkdirSync(join(dir, "app"));
    writeFileSync(join(dir, "app/page.ts"), "v1");
    const expected = sourceDigest(dir);
    buildWithIdentity(dir, {}, () => {
      mkdirSync(join(dir, ".next"));
      writeFileSync(join(dir, ".next/BUILD_ID"), "next-123");
      writeFileSync(join(dir, "tsconfig.json"), "generated");
    });
    const built = JSON.parse(readFileSync(join(dir, ".next/build-identity.json"), "utf8"));
    assert.equal(built.sourceDigest, expected);
    assert.equal(built.buildId, "next-123");
    assert.notEqual(built.sourceDigest, sourceDigest(dir));
    assert.deepEqual(changedInputs(built.sourceParts, sourceSnapshot(dir).sourceParts), ["tsconfig.json"]);
    writeFileSync(join(dir, "app/page.ts"), "v2");
    assert.deepEqual(changedInputs(built.sourceParts, sourceSnapshot(dir).sourceParts), ["tsconfig.json", "app"]);
    assert.throws(() => buildWithIdentity(dir, {}, () => { throw new Error("compile failed"); }), /compile failed/);
    assert.equal(JSON.parse(readFileSync(join(dir, ".next/build-identity.json"), "utf8")).sourceDigest, expected);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("managed Node inputs differ from Docker builds only for the root Dockerfile", async () => {
  const { sourceSnapshot } = await import("../../scripts/write-build-identity.mjs");
  const dir = mkdtempSync(join(tmpdir(), "lg-managed-source-"));
  try {
    mkdirSync(join(dir, "app"));
    for (const name of ["Dockerfile", "app/Dockerfile", ".dockerignore", "app/page.ts", "package-lock.json", "tsconfig.json"])
      writeFileSync(join(dir, name), "initial");
    const before = sourceSnapshot(dir);
    assert.match(before.managedSourceDigest, /^[a-f0-9]{64}$/);
    writeFileSync(join(dir, "Dockerfile"), "managed build recipe");
    const managed = sourceSnapshot(dir);
    assert.notEqual(managed.sourceDigest, before.sourceDigest);
    assert.equal(managed.managedSourceDigest, before.managedSourceDigest);
    for (const name of ["app/Dockerfile", ".dockerignore", "app/page.ts", "package-lock.json", "tsconfig.json"]) {
      writeFileSync(join(dir, name), "changed");
      assert.notEqual(sourceSnapshot(dir).managedSourceDigest, managed.managedSourceDigest, name);
      writeFileSync(join(dir, name), "initial");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
