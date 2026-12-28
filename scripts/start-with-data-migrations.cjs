"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const dist = path.resolve(root, process.env.NEXT_DIST_DIR || ".next", "portal");
const register = path.join(__dirname, "register-tsconfig-paths.cjs");
const migrate = path.join(__dirname, "migrate-data.ts");

const DRAIN_ASSESSMENT = "lg:assessment:drain";
const ASSESSMENT_DRAINED = "lg:assessment:drained";

let child;
let stopping;
function forward(signal) {
  if (stopping) return;
  stopping = signal;
  const target = child;
  if (target?.connected) {
    target.send(DRAIN_ASSESSMENT, error => {
      if (error && child === target && !target.killed) target.kill(signal);
    });
  } else {
    target?.kill(signal);
  }
}

function run(args, drainAssessment = false) {
  return new Promise((resolve, reject) => {
    const target = spawn(process.execPath, args, {
      cwd: root,
      stdio: drainAssessment ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
    });
    child = target;
    if (drainAssessment) {
      const forwardStop = () => {
        if (stopping && child === target && !target.killed) target.kill(stopping);
      };
      target.on("message", message => {
        if (message === ASSESSMENT_DRAINED) forwardStop();
      });
      target.once("disconnect", forwardStop);
    }
    target.once("error", reject);
    target.once("exit", (code, signal) => {
      child = undefined;
      resolve({ code, signal });
    });
  });
}

async function runMigrate() {
  // Select the loader before running a migration. Retrying with a different
  // loader after a business failure could replay a partially applied step.
  let args;
  if (existsSync(migrate)) {
    let loader;
    try {
      require.resolve("tsx");
      loader = ["--import", "tsx"];
    } catch {
      loader = ["--experimental-strip-types"];
    }
    args = [...loader, "--require", register, migrate];
  } else {
    const bundle = path.join(dist, "migrate-data.cjs");
    if (!existsSync(bundle)) throw new Error("Missing boot migration bundle");
    args = [bundle];
  }
  const { code, signal } = await run([...args, "--apply", "--boot"]);
  if (!stopping && code !== 0) throw new Error("Boot migration failed (" + (signal ?? code) + ")");
}

async function main() {
  process.on("SIGTERM", forward);
  process.on("SIGINT", forward);
  await runMigrate();
  if (stopping) return;
  const server = process.env.PORTAL_API_WORKERS
    ? [path.join(dist, "portal-server.cjs")]
    : [path.join(root, "node_modules/next/dist/bin/next"), "start"];
  const { code, signal } = await run([
    "--dns-result-order=ipv4first", "--require", path.join(__dirname, "install-access-log.cjs"),
    "--require", __filename,
    ...server, ...process.argv.slice(2)
  ], true);
  process.off("SIGTERM", forward);
  process.off("SIGINT", forward);
  if (signal) process.kill(process.pid, signal);
  process.exitCode = code ?? 1;
}

if (require.main === module) {
  main().catch(error => {
    console.error("Portal launcher failed:", error.message);
    process.exitCode = 1;
  });
} else if (process.send) {
  // Install before Next starts. A stop received during startup also prevents
  // instrumentation from scheduling the worker later in this process.
  const shutdown = globalThis.__lgAssessmentShutdown = { draining: false };
  process.on("message", async message => {
    if (message !== DRAIN_ASSESSMENT || shutdown.draining) return;
    shutdown.draining = true;
    try {
      await shutdown.drain?.();
    } catch (error) {
      console.error("Assessment worker drain failed:", error);
    }
    process.send?.(ASSESSMENT_DRAINED, error => {
      if (error && process.connected) console.error("Assessment drain notification failed:", error);
    });
  });
  process.channel?.unref();
}
