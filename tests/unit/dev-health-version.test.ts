import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GET } from "../../app/api/health/route";

test("DEV health reports the actual build or a digest-matched release, never an old runtime SHA", async () => {
  const dir = mkdtempSync(join(tmpdir(), "health-version-"));
  const save = { ...process.env };
  const sha = "a".repeat(40), stale = "b".repeat(40), digest = "d".repeat(64);
  try {
    Object.assign(process.env, { APP_ENV: "DEV", APP_VERSION: stale, NEXT_DIST_DIR: dir, DEV_SOURCE_SHA256: "e".repeat(64) });
    delete process.env.DATABASE_URL;
    const read = async () => (await GET()).json();
    const write = (buildCommit: string | null) => writeFileSync(join(dir, "build-identity.json"), JSON.stringify({ buildCommit, sourceDigest: "f".repeat(64), managedSourceDigest: digest, buildId: "actual-build" }));
    write(sha);
    const health = await read();
    assert.equal(health.version, sha);
    assert.equal(health.buildCommit, sha);
    assert.equal(health.sourceDigest, digest);
    assert.equal(health.archiveDigest, "f".repeat(64));
    write(null);
    assert.equal((await read()).version, "unknown");
    Object.assign(process.env, { APP_VERSION: sha, DEV_SOURCE_SHA256: digest });
    assert.equal((await read()).version, sha);
    assert.equal((await read()).buildCommit, null);
    process.env.DEV_PREVIOUS_BUILD_ID = "actual-build";
    assert.equal((await read()).version, "unknown");
    process.env.DEV_PREVIOUS_BUILD_ID = "another-build";
    assert.equal((await read()).version, sha);
    writeFileSync(join(dir, "build-identity.json"), JSON.stringify({ buildId: "actual-build", sourceDigest: digest }));
    assert.equal((await read()).version, "unknown");
    writeFileSync(join(dir, "build-identity.json"), "not json");
    assert.equal((await read()).version, "unknown");
    process.env.APP_ENV = "SANDBOX";
    assert.equal((await read()).version, sha);
    assert.equal((await read()).buildCommit, null);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in save)) delete process.env[k];
    Object.assign(process.env, save);
    rmSync(dir, { recursive: true, force: true });
  }
});
