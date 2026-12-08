import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const fullSha = /^[a-f0-9]{40}$/;
export function resolveBuildCommit({ requested, gitHead, dirty }) {
  if (!requested) return !dirty && fullSha.test(gitHead) ? gitHead : null;
  if (!fullSha.test(requested)) throw new Error('BUILD_COMMIT must be a lowercase full SHA');
  if (gitHead && (gitHead !== requested || dirty)) throw new Error('BUILD_COMMIT must match a clean checkout');
  return requested;
}

// App Runner can build a source archive without .git. Hash the same inputs on
// the clean Actions checkout and during the build, never on a health request.
const directories = [
  'app', 'basic-components', 'components', 'config', 'content', 'contracts', 'db', 'deploy',
  'knowledge', 'lib', 'messages', 'modules', 'prompts', 'public', 'repositories', 'science-diagrams', 'scripts', 'services', 'sql'
];
const files = ['package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json', 'middleware.ts', 'instrumentation.ts', 'apprunner.yaml', 'Dockerfile', '.dockerignore', 'eslint.config.mjs'];

export function sourceDigest(root = process.cwd()) {
  const hash = createHash('sha256').update('portal-source-v1\0');
  function add(name) {
    const content = readFileSync(join(root, name));
    hash.update(name).update('\0').update(String(content.length)).update('\0').update(content);
  }
  function walk(dir) {
    const entries = readdirSync(join(root, dir), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const name = dir + '/' + entry.name;
      if (entry.isDirectory()) walk(name);
      else if (entry.isFile()) add(name);
      else throw new Error('Unsupported source entry: ' + name);
    }
  }
  for (const file of files) if (existsSync(join(root, file))) add(file);
  for (const dir of directories) if (existsSync(join(root, dir))) walk(dir);
  return hash.digest('hex');
}

function main() {
  let gitHead = null, dirty = false;
  if (existsSync('.git')) {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    try {
      const head = git('rev-parse', 'HEAD');
      dirty = Boolean(git('status', '--porcelain', '--untracked-files=normal'));
      gitHead = head;
    } catch { /* Source builds may not have a Git binary. */ }
  }
  const buildCommit = resolveBuildCommit({ requested: process.env.BUILD_COMMIT, gitHead, dirty });
  const dist = resolve(process.env.NEXT_DIST_DIR || '.next');
  mkdirSync(dist, { recursive: true });
  const idFile = join(dist, 'BUILD_ID');
  const buildId = existsSync(idFile) ? readFileSync(idFile, 'utf8').trim() : null;
  writeFileSync(join(dist, 'build-identity.json'), JSON.stringify({ buildCommit, buildId, sourceDigest: sourceDigest() }) + '\n');
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
