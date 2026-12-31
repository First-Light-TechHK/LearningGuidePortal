import { createRequire } from 'node:module';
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

const groups = [...files, ...directories];
export function changedInputs(expected, actual) {
  if (!Array.isArray(actual) || actual.length !== groups.length) return ['unknown'];
  return groups.filter((_, i) => expected[i] !== actual[i]);
}

export function sourceDigest(root) {
  return sourceSnapshot(root).sourceDigest;
}

export function managedSourceDigest(root) {
  return sourceSnapshot(root).managedSourceDigest;
}

export function sourceSnapshot(root = process.cwd()) {
  const sourceParts = [];
  let part;
  const hash = createHash('sha256').update('portal-source-v1\0');
  // Managed Node builds use the service build command. App Runner supplies its
  // own root Dockerfile. Preserve the full archive hash for Docker builds.
  const managed = createHash('sha256').update('portal-managed-node-v1\0');
  function add(name) {
    const content = readFileSync(join(root, name));
    const hashes = name === 'Dockerfile' ? [hash, part] : [hash, part, managed];
    for (const digest of hashes) digest.update(name).update('\0').update(String(content.length)).update('\0').update(content);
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
  for (const name of groups) {
    part = createHash('sha256');
    if (existsSync(join(root, name))) {
      if (files.includes(name)) add(name);
      else walk(name);
    }
    // For mismatch diagnostics only. The complete SHA-256 above is authoritative.
    sourceParts.push(part.digest('hex').slice(0, 16));
  }
  return { sourceDigest: hash.digest('hex'), managedSourceDigest: managed.digest('hex'), sourceParts };
}

export function buildWithIdentity(root, env, compile) {
  let gitHead = null, dirty = false;
  if (existsSync(join(root, '.git'))) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    try {
      const head = git('rev-parse', 'HEAD');
      dirty = Boolean(git('status', '--porcelain', '--untracked-files=normal'));
      gitHead = head;
    } catch (error) {
      if (env.BUILD_COMMIT) {
        throw new Error('BUILD_COMMIT requires a verifiable Git checkout', { cause: error });
      }
    }
  }
  const buildCommit = resolveBuildCommit({ requested: env.BUILD_COMMIT, gitHead, dirty });
  // The checkout in Actions is pristine. Measure that same stage in App Runner,
  // before Next can rewrite tsconfig or install optional compiler dependencies.
  const snapshot = sourceSnapshot(root);
  if (compile) {
    compile();
    const after = sourceSnapshot(root);
    const changed = changedInputs(snapshot.sourceParts, after.sourceParts);
    if (changed.length) console.warn('Inputs changed during Next build:', changed.join(', '));
  }
  const dist = resolve(root, env.NEXT_DIST_DIR || '.next');
  mkdirSync(dist, { recursive: true });
  const idFile = join(dist, 'BUILD_ID');
  const buildId = existsSync(idFile) ? readFileSync(idFile, 'utf8').trim() : null;
  writeFileSync(join(dist, 'build-identity.json'), JSON.stringify({ buildCommit, buildId, ...snapshot }) + '\n');
}
async function main() {
  const compile = process.argv[2] === '--build' ? () => {
    const next = createRequire(import.meta.url).resolve('next/dist/bin/next');
    execFileSync(process.execPath, [next, 'build', ...process.argv.slice(3)], { stdio: 'inherit' });
  } : undefined;
  buildWithIdentity(process.cwd(), process.env, compile);
  if (compile) await (await import("./build-portal-server.mjs")).buildPortalServer();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
