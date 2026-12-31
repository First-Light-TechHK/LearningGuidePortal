import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Verify uses a shallow checkout. A push may contain more than one commit.
function comparisonBase(env, event) {
  const push = env.GITHUB_EVENT_NAME === "push";
  const base = push ? event.before : event.pull_request?.base?.sha;
  if (push && base === "0".repeat(40)) return null; // first push, checked at PR time
  assert.ok(typeof base === "string" && /^[a-f0-9]{40}$/.test(base) && !/^0+$/.test(base),
    "Missing or invalid migration comparison commit");
  if (push && env.GITHUB_REF_PROTECTED !== "true" &&
      !["refs/heads/dev", "refs/heads/main"].includes(env.GITHUB_REF)) return null;
  return base;
}

function checkHistory(cwd, base) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", timeout: 30_000 });
  if (spawnSync("git", ["cat-file", "-e", base + "^{commit}"], { cwd }).status !== 0) {
    git("fetch", "--no-tags", "--depth=1", "origin", base);
  }
  const changed = git("diff", "--no-renames", "--name-status", "--diff-filter=MDT", base, "HEAD",
    "--", "db/migrations/*.sql");
  assert.equal(changed, "", "Append a new migration instead of changing published SQL:\n" + changed);
}

test("published migrations survive the complete push or pull request", () => {
  if (process.env.GITHUB_ACTIONS === "true") {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const base = comparisonBase(process.env, event);
    if (base) checkHistory(process.cwd(), base);
    return;
  }
  // A developer checkout may have no remote. Never fetch during local tests.
  const dev = spawnSync("git", ["rev-parse", "--verify", "refs/remotes/origin/dev"], { encoding: "utf8" });
  if (dev.status === 0) checkHistory(process.cwd(), dev.stdout.trim());
});

test("use the event base, including a protected branch and a PR merge checkout", () => {
  const before = "a".repeat(40), zero = "0".repeat(40);
  const push = { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/dev" };
  const feature = { ...push, GITHUB_REF: "refs/heads/feature" };
  const pr = { GITHUB_EVENT_NAME: "pull_request" };
  assert.equal(comparisonBase(push, { before }), before);
  assert.equal(comparisonBase({ ...push, GITHUB_REF: "refs/heads/main" }, { before }), before);
  assert.equal(comparisonBase(feature, { before }), null);
  assert.equal(comparisonBase({ ...feature, GITHUB_REF_PROTECTED: "true" }, { before }), before);
  assert.equal(comparisonBase(pr, { pull_request: { base: { sha: before } } }), before);
  assert.equal(comparisonBase(push, { before: zero }), null);
  assert.throws(() => comparisonBase(pr, { pull_request: { base: { sha: zero } } }), /invalid/);
  assert.throws(() => comparisonBase(push, {}), /invalid/);
  assert.throws(() => comparisonBase(push, { before: "HEAD" }), /invalid/);
});

test("append succeeds, modification, deletion and rename of published SQL fail", t => {
  const cwd = mkdtempSync(join(tmpdir(), "migration-history-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const save = () => {
    git("add", "--all");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "-qm", "migration fixture");
  };
  git("init", "-q");
  const dir = join(cwd, "db", "migrations");
  mkdirSync(dir, { recursive: true });
  const original = join(dir, "001.sql");
  writeFileSync(original, "select 1;");
  save();
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "002.sql"), "select 2;");
  save();
  checkHistory(cwd, base);
  writeFileSync(original, "select 3;");
  save();
  assert.throws(() => checkHistory(cwd, base), /M\s+db\/migrations\/001.sql/);
  writeFileSync(original, "select 1;");
  renameSync(original, join(dir, "003.sql"));
  save();
  assert.throws(() => checkHistory(cwd, base), /D\s+db\/migrations\/001.sql/);
  rmSync(join(dir, "003.sql"));
  save();
  assert.throws(() => checkHistory(cwd, base), /D\s+db\/migrations\/001.sql/);
});
