import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const source = fileURLToPath(new URL("../../", import.meta.url));
const runner = "tests/e2e/run-learner-regression.sh";
const excluded = "docs/phase1/s3-documents.md";

test("learner staging and Git archive omit exactly one historical document", t => {
  const root = mkdtempSync(join(tmpdir(), "learner-packaging-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "synthetic");
  const bin = join(root, "bin");
  const env = {
    PATH: bin + ":" + process.env.PATH, HOME: root, TMPDIR: root, CI: "1",
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const options = { cwd: repo, env, encoding: "utf8" };
  mkdirSync(repo);
  mkdirSync(bin);
  const git = (...args) => execFileSync("git", args, options);
  git("init", "--quiet");
  // All file contents here are synthetic except the two packaging rules.
  const fixtures = [excluded, excluded + ".notes", "nested/" + excluded, "docs/phase1/s3-documents-new.md",
    "docs/phase1/a b.md", "docs/phase1/line\nbreak.md", "app/[slug]/page.tsx", "tests/sample.test.ts"];
  for (const path of [runner, ".gitattributes", ...fixtures]) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    if (fixtures.includes(path)) writeFileSync(join(repo, path), "synthetic\n");
    else copyFileSync(join(source, path), join(repo, path));
  }
  git("add", "--all");
  const tree = git("write-tree").trim();
  const tracked = git("ls-files", "-z").split("\0").filter(Boolean);
  assert.deepEqual(tracked.sort(), [runner, ".gitattributes", ...fixtures].sort());
  const expected = tracked.filter(path => path !== excluded);
  const archive = join(root, "archive");
  mkdirSync(archive);
  const bytes = execFileSync("git", ["archive", "--format=tar", tree], { cwd: repo, env });
  execFileSync("tar", ["-xf", "-", "-C", archive], { ...options, input: bytes });
  const exported = readdirSync(archive, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name).slice(archive.length + 1));
  assert.deepEqual(exported.sort(), expected);

  // Exercise the real copy and teardown, stopping only at the npm boundary.
  writeFileSync(join(bin, "npm"), [
    "#!/bin/bash", "set -eu", 'if [[ "$*" == "run build" ]]; then exit 0; fi',
    '[[ "$*" == "run test:e2e" ]]', "find . -type f -print0", "",
  ].join("\n"), { mode: 0o700 });
  const copy = () => execFileSync("bash", [runner], options).split("\0").filter(Boolean)
    .map(name => name.slice(2)).sort();
  assert.deepEqual(copy(), expected, "complete checkout");
  git("update-index", "--skip-worktree", "--", excluded);
  unlinkSync(join(repo, excluded));
  assert.deepEqual(copy(), expected, "sparse checkout");
  unlinkSync(join(repo, excluded + ".notes"));
  const failed = spawnSync("bash", [runner], options);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /s3-documents\.md\.notes/);
  assert.equal(failed.stdout, "", "do not start a suite with another input missing");
});
