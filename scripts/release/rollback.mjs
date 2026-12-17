import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { AWS_ACCOUNT, AWS_REGION, releaseEnvironments } from "./environments.mjs";
import { assertManagedDevSource, attestDevRollback, checkDevHead, devVersionUpdate, readDevIdentity } from "./dev-identity.mjs";
import { managedSourceDigest } from "../write-build-identity.mjs";

const SHA = /^[0-9a-f]{40}$/i;

function aws(service, operation, input = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "lg-rollback-"));
  try {
    const file = path.join(dir, "input.json");
    writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
    return JSON.parse(execFileSync("aws", [service, operation, "--region", AWS_REGION, "--output", "json", "--cli-input-json", `file://${file}`], { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }) || "{}");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function isRollbackSha(value) {
  return SHA.test(String(value || ""));
}

function gitPushForce(sha, branch) {
  execFileSync("git", ["push", "--force", "origin", `${sha}:${branch}`], { stdio: "inherit" });
}

function gitRevert(sha, branch, verifiedDev, previousSha) {
  const message = execFileSync("git", ["log", "-1", "--format=%s", sha], { encoding: "utf8" }).trim();
  if (/^release-rollback:|^Revert "/.test(message)) throw new Error("Refusing to roll back a rollback commit");
  execFileSync("git", ["fetch", "origin", branch], { stdio: "inherit" });
  if (verifiedDev && execFileSync("git", ["rev-parse", "FETCH_HEAD"], { encoding: "utf8" }).trim() !== sha)
    throw new Error("DEV advanced after the failed deployment; refusing to revert a newer release");
  if (verifiedDev && execFileSync("git", ["show", "-s", "--format=%P", sha], { encoding: "utf8" }).trim() !== previousSha)
    throw new Error("DEV revert would not restore the verified previous release; manual recovery required");
  execFileSync("git", ["checkout", "-B", branch, `origin/${branch}`], { stdio: "inherit" });
  execFileSync("git", ["-c", "user.email=github-actions[bot]@users.noreply.github.com", "-c", "user.name=github-actions[bot]", "revert", "--no-edit", sha], { stdio: "inherit" });
  execFileSync("git", ["push", "origin", branch], { stdio: "inherit" });
}

async function waitForService(serviceArn, operationId) {
  for (let i = 0; i < 120; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20000));
    if (operationId) {
      const operation = aws("apprunner", "list-operations", { ServiceArn: serviceArn }).OperationSummaryList.find((item) => item.Id === operationId);
      if (operation?.Status === "SUCCEEDED") return;
      if (operation && /FAILED|ROLLBACK/.test(operation.Status)) throw new Error(`Rollback deployment ${operation.Status}`);
    } else {
      const status = aws("apprunner", "describe-service", { ServiceArn: serviceArn }).Service.Status;
      if (status === "RUNNING") return;
    }
  }
  throw new Error("Timed out waiting for rollback deployment");
}

export async function rollbackRelease({ serviceArn, branch, sha, failedSha, rollbackMode }) {
  if (!isRollbackSha(sha)) throw new Error("No previous git SHA available for rollback");
  if (aws("sts", "get-caller-identity").Account !== AWS_ACCOUNT) throw new Error("Wrong AWS account");
  const verifiedDev = serviceArn === releaseEnvironments.DEV.serviceArn;
  if (verifiedDev && (branch !== "dev" || rollbackMode !== "revert-commit"))
    throw new Error("DEV rollback requires a revert commit on dev");
  const readDevSource = () => {
    const service = aws("apprunner", "describe-service", { ServiceArn: serviceArn }).Service;
    if (service.Status !== "RUNNING" || service.ServiceArn !== serviceArn)
      throw new Error("Unexpected DEV service or status");
    assertManagedDevSource(service.SourceConfiguration);
    return service.SourceConfiguration;
  };
  let previousBuildId;
  let restored = sha;
  if (rollbackMode === "force-branch") gitPushForce(sha, branch);
  else if (rollbackMode === "revert-commit") {
    if (!isRollbackSha(failedSha)) throw new Error("No failed git SHA available to revert");
    if (verifiedDev) {
      const failed = await readDevIdentity({ sha: failedSha, digest: managedSourceDigest() });
      previousBuildId = failed.buildId;
      readDevSource(); // Validate before gitRevert can push to dev.
    }
    gitRevert(failedSha, branch, verifiedDev, sha);
    restored = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } else throw new Error(`Unsupported rollback mode: ${rollbackMode}`);

  if (verifiedDev) {
    const target = { sha: restored, digest: managedSourceDigest(), previousBuildId };
    const checkHead = () => checkDevHead(restored);
    const config = () => devVersionUpdate(readDevSource(), target);
    const operationId = await attestDevRollback({
      target, previousBuildId, checkHead, readHealth: readDevIdentity,
      deploy: async () => {
        config(); // Reject unexpected source configuration before starting a build.
        const started = aws("apprunner", "start-deployment", { ServiceArn: serviceArn });
        if (!started.OperationId) throw new Error("Missing DEV rollback deployment operation");
        await waitForService(serviceArn, started.OperationId);
        return started.OperationId;
      },
      stamp: async () => {
        const update = config();
        if (!update.changed) return;
        checkHead();
        const result = aws("apprunner", "update-service", {
          ServiceArn: serviceArn, SourceConfiguration: update.sourceConfiguration,
        });
        if (!result.OperationId) throw new Error("Missing DEV rollback version operation");
        await waitForService(serviceArn, result.OperationId);
      },
    });
    return { operationId, sha: restored, branch };
  }
  const current = aws("apprunner", "describe-service", { ServiceArn: serviceArn }).Service;
  const source = current.SourceConfiguration;
  if (source.CodeRepository) {
    source.CodeRepository.SourceCodeVersion = { Type: "BRANCH", Value: branch };
    source.CodeRepository.CodeConfiguration.CodeConfigurationValues.RuntimeEnvironmentVariables.APP_VERSION = restored;
  } else if (source.ImageRepository) {
    source.ImageRepository.ImageConfiguration.RuntimeEnvironmentVariables.APP_VERSION = restored;
  }
  const update = aws("apprunner", "update-service", { ServiceArn: serviceArn, SourceConfiguration: source });
  await waitForService(serviceArn, update.OperationId);
  const started = aws("apprunner", "start-deployment", { ServiceArn: serviceArn });
  if (!started.OperationId) throw new Error("start-deployment returned no OperationId");
  await waitForService(serviceArn, started.OperationId);
  return { operationId: started.OperationId, sha: restored, branch };
}
