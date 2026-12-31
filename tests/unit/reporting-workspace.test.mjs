import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import runner from '../production-reporting/run.cjs';

test('reporting uses the canonical runner root before TMPDIR and refuses invalid overrides', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'reports temp ')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const alias = join(dir, 'alias');
  symlinkSync(dir, alias, 'dir');
  const first = runner.workspace({ RUNNER_TEMP: alias, TMPDIR: 'ignore' });
  const second = runner.workspace({ TMPDIR: dir });
  assert.notEqual(first, second);
  for (const root of [first, second]) {
    assert.equal(dirname(root), dir);
    assert.equal(statSync(root).mode & 0o077, 0);
  }
  for (const invalid of ['', 'relative', join(dir, 'missing')]) {
    assert.throws(() => runner.workspace({ RUNNER_TEMP: invalid, TMPDIR: dir }));
  }
  const unsafe = mkdtempSync(join(dir, "name'"));
  assert.throws(() => runner.workspace({ TMPDIR: unsafe }), /Unsupported/);
});
