// The Helpdesk learner browser specs (tests/e2e/helpdesk-support.spec.ts) run in
// CI: npm run test:ci → test:integration → test:e2e:helpdesk, and the Verify
// workflow runs test:ci after installing Chromium and building the app.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

test("test:ci runs the Helpdesk learner e2e, and CI runs test:ci after installing Chromium", () => {
  const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  assert.match(scripts["test:ci"], /npm run test:integration/);
  assert.match(scripts["test:integration"], /npm run test:e2e:helpdesk/);
  const runner = read("tests/e2e/run-helpdesk-regression.sh");
  assert.match(runner, /playwright test --config=playwright\.helpdesk\.config\.ts "\$@"/);
  const workflow = read(".github/workflows/ci.yml");
  const install = workflow.indexOf("npx playwright install --with-deps chromium");
  const build = workflow.indexOf("run: npm run build");
  const check = workflow.indexOf("run: npm run test:ci");
  assert.ok(install > 0 && build > 0 && check > Math.max(install, build));
});

test("CI runs the PII scrubber corpus shared with Admin inside the unit tests (v5 Part G5)", () => {
  // forge-check denies edits to ci.yml, so the corpus has no job of its own: test:ci runs test:unit,
  // whose tests/unit/*.test.ts glob picks up both corpus files, and Verify runs test:ci.
  const { scripts } = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  assert.match(scripts["test:ci"], /npm run test:unit/);
  assert.match(scripts["test:unit"], /tests\/unit\/\*\.test\.ts/);
  for (const file of ["tests/unit/helpdesk-pii-corpus-fixture.test.ts", "tests/unit/helpdesk-pii-scrubber.test.ts"]) {
    assert.ok(read(file).length > 0, `${file} missing`);
  }
  assert.match(read(".github/workflows/ci.yml"), /run: npm run test:ci/);
});
