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

const children = new Set();
let stopping;
let forced = false;
function forward(signal) {
  if (stopping) return;
  stopping = signal;

  // One monotonic deadline across the launcher, HTTP and jobs. Even a blocked
  // child event loop or a migration ignoring SIGTERM cannot extend it.
  const deadline = Number(process.hrtime.bigint() / 1000000n) + 10000;
  const watchdog = setTimeout(() => {
    if (!children.size) return;
    forced = true;
    console.error("Portal shutdown deadline exceeded");
    for (const target of children) target.kill("SIGKILL");
  }, 10000);
  watchdog.unref();
  for (const target of children) {
    if (target.connected) {
      target.send({ type: DRAIN_ASSESSMENT, deadline }, error => {
        if (error && children.has(target) && !target.killed) target.kill(signal);
      });
    } else target.kill(signal);
  }
}

function run(args, drainAssessment = false) {
  return new Promise((resolve, reject) => {
    const target = spawn(process.execPath, args, {
      cwd: root,
      stdio: drainAssessment ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
    });
    children.add(target);
    if (drainAssessment) {
      const forwardStop = () => {
        if (stopping && children.has(target) && !target.killed) target.kill(stopping);
      };
      target.on("message", message => {
        if (message === ASSESSMENT_DRAINED) forwardStop();
      });
      target.once("disconnect", forwardStop);
    }
    target.once("error", reject);
    target.once("exit", (code, signal) => {
      children.delete(target);
      resolve({ code, signal });
    });
  });
}

function runPair(preload) {
  const cluster = require("node:cluster");
  cluster.schedulingPolicy = cluster.SCHED_RR;
  cluster.setupPrimary({
    exec: path.join(dist, "portal-server.cjs"),
    execArgv: preload,
    args: process.argv.slice(2)
  });
  return new Promise(resolve => {
    const prepared = new Set();
    let owner;
    let failed = false;
    function launch(slot) {
      // A slot is reassigned only after its previous process actually exited.
      // Slot zero alone owns background jobs. No replacement during drain.
      const worker = cluster.fork({ PORTAL_HTTP_SLOT: String(slot) });
      const target = worker.process;
      if (slot === 0) owner = worker;
      children.add(target);
      let listening = false;
      worker.on("listening", () => { listening = true; });
      worker.on("message", message => {
        if (stopping) return;
        // The durable queue is authoritative. Forward only wake-up hints,
        // never identities, requests, credentials or business payloads.
        if (slot === 1 && (message === "lg:moves" || message === "lg:mail")) {
          if (owner?.isConnected()) owner.send(message, () => {});
          return;
        }
        if (message !== "lg:prepared") return;
        prepared.add(worker);
        if (prepared.size !== 2) return;
        for (const peer of prepared) {
          if (!peer.isConnected()) continue;
          peer.send("lg:listen", error => {
            if (error && !stopping) peer.process.kill("SIGTERM");
          });
        }
      });
      worker.once("exit", code => {
        prepared.delete(worker);
        children.delete(target);
        if (!stopping && listening) {
          console.error("Portal HTTP process exited, restarting slot", slot);
          return launch(slot);
        }
        // A failed bootstrap cannot be treated as a healthy pair or retried
        // in a tight loop. Drain the other child and fail the launcher.
        if (!stopping) {
          failed = true;
          forward("SIGTERM");
        } else if (code !== 0) failed = true;
        if (!children.size) resolve(failed || forced ? 1 : 0);
      });
    }
    launch(0);
    launch(1);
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
  const http = process.env.PORTAL_HTTP_PROCESSES ?? "1";
  if (http !== "1" && http !== "2") throw new Error("Invalid PORTAL_HTTP_PROCESSES");
  if (http === "2" && (process.env.PORTAL_API_WORKERS ||
    !process.env.PG_APP_CONNECTION_BUDGET || !process.env.PORTAL_DB_MAX_PROCESSES)) {
    throw new Error("Two HTTP processes require explicit connection budgets and no API workers");
  }
  await runMigrate();
  if (stopping) {
    if (forced) process.exitCode = 1;
    return;
  }
  const preload = [
    "--dns-result-order=ipv4first", "--require", path.join(__dirname, "install-access-log.cjs"),
    "--require", __filename
  ];
  if (http === "2") {
    process.exitCode = await runPair(preload);
    return;
  }
  const server = process.env.PORTAL_API_WORKERS
    ? [path.join(dist, "portal-server.cjs")]
    : [path.join(root, "node_modules/next/dist/bin/next"), "start"];
  const { code, signal } = await run([...preload, ...server, ...process.argv.slice(2)], true);
  process.off("SIGTERM", forward);
  process.off("SIGINT", forward);
  if (forced) {
    process.exitCode = 1;
    return;
  }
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
  const shutdown = globalThis.__lgAssessmentShutdown = { draining: false, ready: false };
  process.on("message", async message => {
    if (shutdown.draining) return;
    if (process.env.PORTAL_HTTP_SLOT === "0" && (message === "lg:moves" || message === "lg:mail")) {
      return shutdown.wakeGroup?.(message === "lg:moves" ? "moves" : "mail");
    }
    if (message?.type !== DRAIN_ASSESSMENT) return;
    shutdown.draining = true;
    if (shutdown.stop) return shutdown.stop(message.deadline);
    try {
      await Promise.all([
        shutdown.closeHTTP?.(),
        shutdown.drain?.(message.deadline),
        ...Array.from(shutdown.stops ?? [], stop => stop())
      ]);
      await Promise.all(Array.from(shutdown.closePools ?? [], close => close()));
    } catch (error) {
      console.error("Assessment worker drain failed:", error);
    }
    process.send?.(ASSESSMENT_DRAINED, error => {
      if (error && process.connected) console.error("Assessment drain notification failed:", error);
    });
  });
  process.channel?.unref();
}
