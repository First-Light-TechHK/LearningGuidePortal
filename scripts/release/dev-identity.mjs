import { execFileSync } from 'node:child_process';
import { changedInputs } from '../write-build-identity.mjs';
import { releaseEnvironments } from './environments.mjs';
import { mergeRuntimeConfiguration } from '../apprunner-env.mjs';

function validateTarget({ sha, digest }) {
  if (!/^[0-9a-f]{40}$/.test(sha) || !/^[0-9a-f]{64}$/.test(digest)) throw new Error('Invalid DEV release identity');
}

export function verifyDevBuild(health, target, { beforeStamp = false, identityOnly = false } = {}) {
  validateTarget(target);
  if (health?.service !== 'learning-guide' || health.environment !== 'DEV' || (health.ready !== true && !(identityOnly && health.ready === false)))
    throw new Error('Unexpected Learning Guide DEV service or readiness');
  if (typeof health.buildId !== 'string' || !/^[\w-]{1,128}$/.test(health.buildId) ||
      (target.buildId !== undefined && target.buildId !== health.buildId) ||
      (target.previousBuildId && target.previousBuildId === health.buildId))
    throw new Error('Missing, stale or unexpected DEV build id');
  if (health.sourceDigest !== target.digest && target.sourceParts) {
    const changed = changedInputs(target.sourceParts, health.sourceParts).filter(name => name !== 'Dockerfile');
    throw new Error('DEV source digest mismatch. Check build inputs: ' + (changed.join(', ') || 'unknown'));
  }
  if (health.sourceDigest !== target.digest || (health.buildCommit != null && health.buildCommit !== target.sha))
    throw new Error('DEV build does not match the checked-out source');
  if (!beforeStamp && health.version !== target.sha) throw new Error('DEV version does not match the release');
}

// The live smoke job owns readiness and rollback. A 503 can still identify
// the deployed revision, but cannot by itself pass acceptance.
async function readSnapshot(validate, { requireReady = false, request = fetch,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), attempts = 6 } = {}) {
  for (let i = 1; i <= attempts; i++) {
    try {
      const response = await request(releaseEnvironments.DEV.origin + "/api/health", {
        cache: "no-store", signal: AbortSignal.timeout(10000)
      });
      const health = await response.json();
      if (!(response.status === 200 && health.ready === true || !requireReady && response.status === 503 && health.ready === false))
        throw new Error("Unexpected DEV health response");
      validate(health);
      return health;
    } catch (err) {
      if (i === attempts) throw err;
      await wait(5000);
    }
  }
}

export function readDevBaseline(options) {
  return readSnapshot(health => {
    if (health.service !== 'learning-guide' || health.environment !== 'DEV')
      throw new Error('Unexpected service while reading DEV baseline');
    // The pre-migration API omitted both fields. Never treat failed requests
    // or malformed identities as a legacy deployment.
    if (!('sourceDigest' in health) && !('buildId' in health) && health.buildCommit === null &&
        /^[a-f0-9]{40}$/.test(health.version)) return;
    if (typeof health.buildId !== 'string' || !/^[\w-]{1,128}$/.test(health.buildId) ||
        !/^[a-f0-9]{64}$/.test(health.sourceDigest)) throw new Error('Invalid DEV baseline');
  }, options);
}

export function readDevIdentity(target, { beforeStamp = false, ...options } = {}) {
  validateTarget(target);
  return readSnapshot(health => verifyDevBuild(health, target, { beforeStamp, identityOnly: true }), options);
}

export function assertManagedDevSource(source) {
  const repo = source?.CodeRepository;
  if (repo?.SourceCodeVersion?.Type !== 'BRANCH' || repo.SourceCodeVersion.Value !== 'dev' ||
      repo.CodeConfiguration?.ConfigurationSource !== 'API' || !repo.CodeConfiguration.CodeConfigurationValues)
    throw new Error('Expected the DEV source branch and API-managed configuration');
  if (!/^https:\/\/github\.com\/First-Light-TechHK\/LearningGuidePortal(?:\.git)?\/?$/i.test(repo.RepositoryUrl) ||
      !['', '.', '/', './'].includes(repo.SourceDirectory ?? ''))
    throw new Error('Expected Portal repository root on company DEV');
  const { Runtime, BuildCommand, StartCommand } = repo.CodeConfiguration.CodeConfigurationValues;
  const build = String(BuildCommand ?? '').trim().replace(/\s+/g, ' ');
  const start = String(StartCommand ?? '').trim().replace(/\s+/g, ' ');
  if (Runtime !== 'NODEJS_22' || !/^(?:npm (?:ci|install)(?: --(?:no-audit|no-fund|legacy-peer-deps|include=dev|omit=optional))* && )?npm run build$/.test(build) ||
      !/^npm (?:run )?start(?: --)?(?: (?:-p |--port[= ])?(?:8080|\$PORT))?$/.test(start))
    throw new Error('DEV requires the managed Node 22 npm build and start commands');
}

export function devVersionUpdate(source, target) {
  validateTarget(target);
  assertManagedDevSource(source);
  const variables = { APP_VERSION: target.sha, DEV_SOURCE_SHA256: target.digest };
  if (target.previousBuildId) variables.DEV_PREVIOUS_BUILD_ID = target.previousBuildId;
  return mergeRuntimeConfiguration(source, { variables });
}

export function previousDevVersion(health) {
  if (health?.environment !== 'DEV' || health.service !== 'learning-guide' || health.ready !== true) return '';
  if (!/^[a-f0-9]{40}$/.test(health.version) || !/^[a-f0-9]{64}$/.test(health.sourceDigest)) return '';
  if (health.buildCommit != null && health.buildCommit !== health.version) return '';
  return health.version;
}

export async function attestDevRelease({ target, readHealth, checkHead, stamp, previousBuildId }) {
  checkHead();
  const expected = { ...target, previousBuildId };
  const health = await readHealth(expected, { beforeStamp: true });
  verifyDevBuild(health, expected, { beforeStamp: true, identityOnly: true });
  // Two distinct commits can have identical runtime sources, e.g. a docs-only change.
  // Without Git, never move an existing binding on the very same Next build.
  if (health.buildCommit == null && /^[a-f0-9]{40}$/.test(health.version) && health.version !== target.sha &&
      !previousBuildId)
    throw new Error('Cannot distinguish the new DEV build from the previous release');
  checkHead();
  await stamp(expected);
  checkHead();
  const result = await readHealth(expected);
  verifyDevBuild(result, expected, { identityOnly: true });
  checkHead();
  return result;
}

export function checkDevHead(sha) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", timeout: 30000 }).trim();
  if (git("rev-parse", "HEAD") !== sha || git("ls-remote", "origin", "refs/heads/dev").split(/\s/)[0] !== sha)
    throw new Error("DEV has moved; refuse to publish an obsolete revision");
}

export async function attestDevRollback({ deploy, readHealth, ...options }) {
  options.checkHead();
  const operation = await deploy();
  const result = await attestDevRelease({
    ...options,
    readHealth: (target, opts) => readHealth(target, { ...opts, requireReady: true }),
  });
  verifyDevBuild(result, options.target);
  return operation;
}
