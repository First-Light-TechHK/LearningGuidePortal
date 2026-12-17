import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";

test("open lesson exhibits refresh or close when their current resources change", { timeout: 90000 }, async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--import", "tsx", "--require", "./scripts/register-tsconfig-paths.cjs",
    "tests/fixtures/lesson-dialog-refresh.cjs", "--fixed",
  ], { timeout: 80000, maxBuffer: 1024 * 1024 });
  const samples = stdout.trim().split("\n").map(line => JSON.parse(line) as { phase: string; stale: boolean });
  assert.equal(samples.filter(sample => sample.phase === "opened" && sample.stale).length, 4);
  assert.equal(samples.filter(sample => sample.phase !== "opened" && sample.stale).length, 0);
});
