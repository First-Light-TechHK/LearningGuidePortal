import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertManagedDevSource, checkDevHead, attestDevRelease, devVersionUpdate, previousDevVersion, readDevBaseline, readDevIdentity } from "./release/dev-identity.mjs";
import { releaseEnvironments } from "./release/environments.mjs";
import { sourceSnapshot } from "./write-build-identity.mjs";

const arn = process.env.APP_RUNNER_SERVICE_ARN;
const sha = process.env.APP_VERSION;
const dev = releaseEnvironments.DEV;
const devMode = ["--verify-dev", "--previous-dev", "--check-dev"].includes(process.argv[2]);
if (!arn || !sha) throw new Error("APP_RUNNER_SERVICE_ARN and APP_VERSION are required");
if (arn === dev.serviceArn && !devMode) throw new Error("DEV requires a verified source deployment");
if (devMode && (arn !== dev.serviceArn || process.env.GITHUB_REF !== "refs/heads/dev"))
  throw new Error("Expected the company DEV branch and service");

const checkHead = () => checkDevHead(sha);

function aws(service, operation, input = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "lg-stamp-"));
  try {
    const file = path.join(dir, "input.json");
    writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
    return JSON.parse(execFileSync("aws", [service, operation, "--region", "ap-southeast-1", "--output", "json", "--cli-input-json", `file://${file}`], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) || "{}");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function stamp(target) {
  const current = aws("apprunner", "describe-service", { ServiceArn: arn }).Service;
  const source = current.SourceConfiguration;
  let config = source;
  if (devMode) {
    if (current.Status !== "RUNNING" || current.ServiceArn !== dev.serviceArn)
      throw new Error("DEV service is not ready for a version update");
    const update = devVersionUpdate(source, target);
    if (!update.changed) return;
    config = update.sourceConfiguration;
    checkHead();
  } else {
    const values = source.CodeRepository?.CodeConfiguration.CodeConfigurationValues ?? source.ImageRepository.ImageConfiguration;
    if (values.RuntimeEnvironmentVariables.APP_VERSION === sha) return;
    values.RuntimeEnvironmentVariables.APP_VERSION = sha;
  }
  const update = aws("apprunner", "update-service", { ServiceArn: arn, SourceConfiguration: config });
  if (!update.OperationId) throw new Error("No App Runner operation returned for the version update");
  console.log(JSON.stringify({ sha, operation: update.OperationId }));
  for (let i = 0; i < 120; i++) {
    await new Promise(resolve => setTimeout(resolve, 20000));
    const operation = aws("apprunner", "list-operations", { ServiceArn: arn }).OperationSummaryList.find(item => item.Id === update.OperationId);
    if (operation?.Status === "SUCCEEDED") return;
    if (operation && /FAILED|ROLLBACK/.test(operation.Status)) throw new Error(`Stamp deploy ${operation.Status}`);
  }
  throw new Error("Timed out waiting to stamp APP_VERSION");
}

if (devMode) {
  checkHead();
  const service = aws("apprunner", "describe-service", { ServiceArn: arn }).Service;
  if (service.ServiceArn !== dev.serviceArn) throw new Error("Unexpected DEV service");
  assertManagedDevSource(service.SourceConfiguration);
}
if (process.argv[2] === "--check-dev") {
  console.log("Verified company Portal dev root, API-managed Node 22, npm build and start");
} else if (process.argv[2] === "--previous-dev") {
  checkHead();
  // Legacy APP_VERSION may be weeks old. An unknown previous release must
  // not become an automatic rollback target or block recovery of a sick service.
  const previous = await readDevBaseline();
  const id = previous.buildId;
  if (id)
    appendFileSync(process.env.GITHUB_OUTPUT, "build_id=" + id + "\n");
  console.log(previousDevVersion(previous));
} else if (devMode) {
  const { managedSourceDigest: sourceDigest, sourceParts } = sourceSnapshot();
  const target = { sha, digest: sourceDigest, sourceParts };
  const result = await attestDevRelease({ target, previousBuildId: process.env.PREVIOUS_BUILD_ID, readHealth: readDevIdentity, checkHead, stamp });
  appendFileSync(process.env.GITHUB_OUTPUT, "accepted_build_id=" + result.buildId + "\n");
  console.log(JSON.stringify({ identityVerified: true, ready: result.ready, sha, digest: sourceDigest, buildId: result.buildId }));
} else {
  await stamp();
}
