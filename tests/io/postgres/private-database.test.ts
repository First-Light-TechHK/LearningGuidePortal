import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateTarget } from "./privateDatabase";

const workflow = "postgres://lg:lg@127.0.0.1:5432/study_group_io";
const ci = { GITHUB_ACTIONS: "true", DATABASE_SSL: "0" };
const cluster = "lg_io_" + "a".repeat(24);

test("the CI service and runner-owned Docker port are distinct local targets", () => {
  assert.equal(privateTarget(workflow, ci).cluster, undefined);
  assert.throws(() => privateTarget(workflow, { DATABASE_SSL: "0" }));
  for (const url of [workflow + "?host=localhost", workflow + "#extra", workflow.replace("5432", "5555"),
    workflow.replace("127.0.0.1", "db.invalid"), workflow.replace("lg:", "reader:"), workflow.replace("study_group_io", "postgres")]) {
    assert.throws(() => privateTarget(url, ci));
  }
  const docker = { DATABASE_SSL: "0", PG_IO_CLUSTER: cluster, PG_IO_DOCKER_PORT: "52123" };
  assert.equal(privateTarget(workflow.replace("5432", "52123"), docker).cluster, cluster);
  assert.throws(() => privateTarget(workflow, docker));
  assert.throws(() => privateTarget(workflow, { ...ci, PGHOSTADDR: "192.0.2.1" }));
});

test("socket proof rejects siblings, path aliases, redirects and non-socket files", t => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pg boundary ")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "lg-io-abcdefgh");
  mkdirSync(root, { mode: 0o700 });
  mkdirSync(join(root, "pg"), { mode: 0o700 });
  mkdirSync(join(root, ".s.PGSQL.5432"));
  const alias = join(base, "lg-io-12345678");
  symlinkSync(root, alias, "dir");
  const env = { DATABASE_SSL: "0", RUNNER_TEMP: base, PG_IO_PRIVATE_ROOT: root, PG_IO_CLUSTER: cluster };
  const url = (path: string) => "postgresql://lg@localhost:5432/study_group_io?host=" + encodeURIComponent(path);
  assert.throws(() => privateTarget(url(root), env), /socket/);
  for (const other of [root + "-other", root + "/../pg", alias]) {
    assert.throws(() => privateTarget(url(other), env), /socket directory/);
  }
  assert.throws(() => privateTarget(url(alias), { ...env, PG_IO_PRIVATE_ROOT: alias }), /canonical/);
  assert.throws(() => privateTarget(url(root), { ...env, RUNNER_TEMP: root }), /temporary root/);
  assert.throws(() => privateTarget(url(root) + "&host=other", env), /socket directory/);
});
