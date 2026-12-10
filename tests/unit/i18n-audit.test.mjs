import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import audit from "../../scripts/i18n-audit.cjs";

const { compareCatalogues, inspectSource, newFindings } = audit;

function auditBase() {
  if (process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_EVENT_PATH) {
    const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const base = event.pull_request?.base?.sha ?? event.before;
    // Actions checks out one commit by default. Fetch the comparison commit
    // from the same repository using the existing checkout credentials.
    const ref = /^[0-9a-f]{40}$/.test(base ?? "") && !/^0+$/.test(base)
      ? base
      : "refs/heads/dev";
    execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", ref], { timeout: 30_000 });
    return execFileSync("git", ["rev-parse", "FETCH_HEAD"], { encoding: "utf8" }).trim();
  }
  const base = spawnSync("git", ["rev-parse", "--verify", "origin/dev"], { encoding: "utf8" });
  return base.status === 0 ? base.stdout.trim() : undefined;
}

test("Portal catalogues and changed source pass the localisation audit", () => {
  const base = auditBase();
  const args = ["scripts/i18n-audit.cjs", ...(base ? ["--base", base] : [])];
  const result = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test('catalogue audit detects missing, added, duplicate, mistyped, blank and interpolated messages', () => {
  const english = '{"scope":{"missing":"Value","duplicate":"a","duplicate":"b","array":["x",true],"blank":"Hello","tell":"From {name} to {date}"}}';
  const chinese = '{"scope":{"extra":"多","duplicate":"乙","array":["例","不同类型"],"blank":"","tell":"由 {name} 发出"}}';
  const result = compareCatalogues(english, chinese);
  assert.deepEqual(result.counts, [6, 6]);
  assert.deepEqual(result.issues.map(({ kind, path }) => [kind, path]), [
    ['duplicate key', 'scope.duplicate'],
    ['missing key', 'scope.missing'],
    ['type mismatch', 'scope.array.1'],
    ['blank message', 'scope.blank'],
    ['placeholder mismatch', 'scope.tell'],
    ['missing key', 'scope.extra'],
  ]);
  assert.deepEqual(compareCatalogues('{"say":"{title} by {name}"}', '{"say":"{name}：{title}"}').issues, []);
  assert.equal(compareCatalogues(undefined, '{"hello":"你好"}').issues[0].kind, 'missing key');
});

test('the source audit follows JSX text, accessibility, and current-language formatting sinks', () => {
  const file = 'components/Example.tsx';
  const input = `
    export const Panel = () => <section aria-description="English instruction">
      {show && "English condition"}<p>{descriptor ?? "English fallback"}</p>{status.state}
      {locale === "zh-CN" ? "保存" : "Save"}
      <p>{labels.error}</p><span>{now.toLocaleString()}</span>
      <a href="/example">Learning Guide</a><input placeholder="name@example.com" />
    </section>;
    const request = () => setError(response.error.message);
  `;
  const results = inspectSource(file,input).findings;
  assert.deepEqual(results.filter(issue => issue.kind === 'direct UI literal').map(issue => issue.text), [
    'English instruction', 'English condition', 'English fallback',
  ]);
  assert.ok(results.some(issue => issue.kind === 'ambient locale formatter'));
  assert.ok(results.some(issue => issue.kind === 'possible raw error' && issue.text.startsWith('setError')));
  assert.ok(results.some(issue => issue.kind === 'possible raw code label'));
  assert.ok(results.some(issue => issue.kind === 'paired UI copy'));
});

test('the regression gate compares instances without binding them to line numbers', () => {
  const file = 'app/Panel.tsx';
  const previous = inspectSource(file, 'const a = <p>Legacy text</p>;').findings;
  const current = inspectSource(file, '\n\nconst a = <><p>Legacy text</p><p>Legacy text</p><p>New text</p></>;').findings;
  assert.deepEqual(newFindings(current, previous).map(issue => issue.text), ['Legacy text','New text']);
});


test('new concatenated prose, template prose and direct raw error paths are blocked', () => {
  const expressions = [
    '<button>{"Delete " + name}</button>',
    '<button>{`Delete ${name}`}</button>',
    '<p>{error.message}</p>',
    '<p>{body.error?.message}</p>',
  ];
  const findings = expressions.flatMap(input => inspectSource('app/Panel.tsx', input).findings);
  assert.equal(newFindings(findings, []).length, 4);
  const localized = inspectSource('app/Panel.tsx', '<p>{t(locale, "delete", {name})}</p>').findings;
  assert.deepEqual(newFindings(localized, []), []);
});
