import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";

test("reconciliation waits for readiness, starts only on the owner and stops with the other jobs", async () => {
  // Exercise the actual Next entry point without sockets, process signals, or provider calls.
  const compiled = buildSync({ entryPoints: ["instrumentation.ts"], write: false, platform: "node",
    bundle: true, format: "cjs", supported: { "dynamic-import": false },
    external: ["./services/*", "./modules/*"] });
  const runtime = { ready: false, draining: false };
  const stops = new Set();
  const events = [];
  const services = {
    portalRuntime: () => runtime, onPortalStop: stop => stops.add(stop),
    startPaymentReconciliation: () => {
      events.push("start");
      return () => events.push("stop");
    },
    startUpgradeCancellationJobs: () => events.push("upgrade"),
    startAvatarUploadRecovery() {}, startHelpdeskBackgroundJobs() {}, startAssessmentWorker() {},
    startNotificationScheduler() {}, stopNotificationScheduler() {}, startStudyGroupRescheduleWorker() {}, studyGroupService() {},
  };
  const env = { NEXT_RUNTIME: "nodejs", PORTAL_HTTP_PROCESSES: "2", PORTAL_HTTP_SLOT: "1" };
  const module = { exports: {} };
  runInNewContext(compiled.outputFiles[0].text, { module, process: { env }, clearInterval, require: () => services });
  await module.exports.register();
  assert.equal(runtime.startJobs, undefined);
  env.PORTAL_HTTP_SLOT = "0";
  await module.exports.register();
  assert.deepEqual(events, []);
  runtime.ready = true;
  runtime.startJobs();
  assert.deepEqual(events, ["upgrade", "start"]);
  runtime.draining = true;
  await Promise.all(Array.from(stops, stop => stop()));
  runtime.startJobs();
  assert.deepEqual(events, ["upgrade", "start", "stop"]);
});

// Real launcher, worker dispatcher, signal forwarding and HTTP sockets.
// Substitute only the boot migration, the worker payload and Next handlers.
function launch(t, stuck = false, pair = false) {
  const temp = realpathSync(process.env.TMPDIR || tmpdir());
  if (process.env.PORTAL_TEST_ROOT) assert.equal(temp, process.env.PORTAL_TEST_ROOT);
  const dir = mkdtempSync(join(temp, "portal-lifecycle-"));
  const put = (file, source) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), source);
  };
  const script = "scripts/start-with-data-migrations.cjs";
  mkdirSync(join(dir, "scripts"));
  for (const file of [script, "scripts/access-log.cjs", "scripts/install-access-log.cjs"]) {
    copyFileSync(file, join(dir, file));
  }
  put(".next/portal/migrate-data.cjs", 'console.log("migration")');
  put(".next/portal/portal-worker.cjs", `
    const { parentPort } = require("node:worker_threads");
    parentPort.on("message", job => parentPort.postMessage(job === "drain" ? "drained" : {id:job.id,status:200,body:"done"}));
    parentPort.postMessage("ready");
  `);
  if (pair) {
    // Real instrumentation with inert task implementations. In particular
    // there is no network access or payment provider in the fixture.
    buildSync({ entryPoints: ["instrumentation.ts"], outfile: join(dir, "instrumentation.cjs"),
      bundle: true, platform: "node", format: "cjs", supported: { "dynamic-import": false },
      external: ["./services/*", "./modules/*"] });
    buildSync({ entryPoints: ["services/portalRuntime.ts"], outfile: join(dir, "services/portalRuntime.js"),
      platform: "node", format: "cjs" });
    put("services/paymentReconciliation.js", `
      exports.startPaymentReconciliation = () => {
        console.log("job startPaymentReconciliation", process.env.PORTAL_HTTP_SLOT);
        return () => console.log("job stopPaymentReconciliation", process.env.PORTAL_HTTP_SLOT);
      };
    `);
    for (const [file, starts] of [
      ["services/avatar", ["startAvatarUploadRecovery"]],
      ["modules/helpdesk/runtime", ["startHelpdeskBackgroundJobs"]],
      ["services/stripeCreditUpgradePayment", ["startUpgradeCancellationJobs"]],
      ["services/applicationAssessmentWorker", ["startAssessmentWorker"]],
      ["services/notifications/scheduler", ["startNotificationScheduler", "stopNotificationScheduler"]],
      ["modules/group-study/runtime", ["startStudyGroupRescheduleWorker", "studyGroupService"]]
    ]) {
      put(file + ".js", starts.map(name =>
        "exports." + name + " = () => console.log('job " + name + "', process.env.PORTAL_HTTP_SLOT);"
      ).join("\n"));
    }
    put(".next/portal/portal-worker.cjs", `
      const {isMainThread} = require("node:worker_threads");
      exports.prepare = async () => {
        if (!isMainThread) throw Error("unexpected worker");
        console.log("prepared", process.env.PORTAL_HTTP_SLOT);
      };
      exports.execute = async job => ({
        id: job.id, status: 200, headers: {},
        body: new TextEncoder().encode(job.route + ":" + process.env.PORTAL_HTTP_SLOT + ":" + process.pid).buffer
      });
    `);
  }
  put("node_modules/next/dist/compiled/compression.js", "module.exports = () => (req, res, next) => next()");
  put("node_modules/next/index.js", `
    const http = require("node:http");
    const original = http.Server.prototype.listen;
    http.Server.prototype.listen = function(...args) {
      this.once("listening", () => console.info("listening", this.address().port));
      return original.apply(this, args);
    };
    module.exports = () => ({
      prepare: async () => {
        if (${pair}) {
          globalThis.__lgAssessmentShutdown.wakeGroup = kind => console.log("wake", kind, process.env.PORTAL_HTTP_SLOT);
          return require("../../instrumentation.cjs").register();
        }
        globalThis.__lgAssessmentShutdown.drain = () => new Promise(resolve => {
          console.log("draining");
          if (!${stuck}) process.stdin.once("data", resolve);
        });
      },
      getRequestHandler: () => async (req, res) => {
        if (req.url === "/exit-owner" && process.env.PORTAL_HTTP_SLOT === "0") process.exit(70);
        if (req.url === "/wake" && process.env.PORTAL_HTTP_SLOT === "1") {
          const { wakeGroupOwner } = require("../../services/portalRuntime.js");
          wakeGroupOwner("moves");
          wakeGroupOwner("mail");
          return res.end("notified");
        }
        if (req.url === "/active") {
          res.write("accepted");
          await new Promise(resolve => process.stdin.once("data", resolve));
        }
        res.end("done");
      },
      getUpgradeHandler: () => () => {},
      close: async () => {}
    });
  `);
  buildSync({ entryPoints: ["scripts/portal-server.ts"], outfile: join(dir, ".next/portal/portal-server.cjs"),
    bundle: true, platform: "node", format: "cjs", external: ["next"] });
  const child = spawn(process.execPath, [script, "-H", "127.0.0.1", "-p", "0"], {
    cwd: dir, env: {
      PORTAL_API_WORKERS: "1", STUDY_GROUP_STORE: "postgres", DATABASE_URL: "unused", DATA_S3_BUCKET: "unused",
      ...(pair ? { PORTAL_HTTP_PROCESSES: "2", PORTAL_API_WORKERS: "", NEXT_RUNTIME: "nodejs",
        PG_APP_CONNECTION_BUDGET: "30", ADMIN_DB_CONNECTION_BUDGET: "0", PORTAL_DB_CONNECTION_BUDGET: "30",
        PORTAL_DB_MAX_PROCESSES: "1" } : {}),
      HOME: dir, TMPDIR: dir
    }
  });
  const exit = once(child, "close");
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) {
      child.stdin.write("release");
      child.kill();
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const observed = [];
  async function until(prefix) {
    for (;;) {
      const line = await lines.next();
      assert.equal(line.done, false, errors);
      observed.push(line.value);
      if (line.value.startsWith(prefix)) return line.value.slice(prefix.length);
    }
  }
  return { child, exit, until, observed, errors: () => errors };
}

test("HTTP stops accepting during assessment drain and finishes the active stream", {timeout: 15000}, async t => {
  const { child, exit, until, errors } = launch(t);
  const port = Number(await until("listening "));
  const request = async path => (await once(get({ host: "127.0.0.1", port, path }), "response"))[0];
  const response = await request("/active");
  child.kill("SIGTERM");
  await until("draining");
  const next = await request("/new").then(res => { res.resume(); return res.statusCode; }, error => error.code);
  child.kill("SIGTERM");
  child.stdin.write("release");
  let body = "";
  for await (const chunk of response) body += chunk;
  assert.deepEqual(await exit, [0, null], errors());
  assert.equal(body, "accepteddone");
  assert.ok([503, "ECONNREFUSED", "ECONNRESET"].includes(next), "new request during drain: " + next);
});

test("a stuck assessment cannot restart the launcher's ten second deadline", {timeout: 18000}, async t => {
  const { child, exit, until, errors } = launch(t, true);
  await until("listening ");
  const started = performance.now();
  child.kill("SIGTERM");
  await until("draining");
  const [code] = await exit;
  assert.equal(code, 1, errors());
  const elapsed = performance.now() - started;
  assert.ok(elapsed >= 9000 && elapsed < 13000, "shutdown elapsed " + elapsed);
  assert.match(errors(), /deadline|did not drain/);
});

test("two equivalent HTTP processes share one boot, one task owner and a replacement barrier", { timeout: 15000 }, async t => {
  const { child, exit, until, errors, observed } = launch(t, false, true);
  const port = Number(await until("listening "));
  assert.equal(await until("listening "), String(port));
  async function request(path) {
    const [response] = await once(get({ host: "127.0.0.1", port, path, agent: false }), "response");
    let body = "";
    for await (const chunk of response) body += chunk;
    return body;
  }
  const served = new Map();
  for (let i = 0; i < 8 && served.size !== 2; ++i) {
    const [route, slot, pid] = (await request("/api/my-learning/overview?locale=en-GB")).split(":");
    assert.equal(route, "learning");
    served.set(slot, pid);
  }
  assert.deepEqual([...served.keys()].sort(), ["0", "1"]);
  assert.notEqual(served.get("0"), served.get("1"));
  assert.equal(await request("/api/study-groups?view=reminders"), "done");
  assert.equal(observed.filter(line => line === "migration").length, 1);
  const jobs = () => observed.filter(line => line.startsWith("job startUpgradeCancellationJobs"));
  if (!jobs().length) await until("job startUpgradeCancellationJobs ");
  assert.deepEqual(jobs(), ["job startUpgradeCancellationJobs 0"]);

  for (let i = 0; i < 8; ++i) {
    if (await request("/wake") === "notified") break;
  }
  assert.equal(await until("wake "), "moves 0");
  assert.equal(await until("wake "), "mail 0");

  // Crash only the expendable fixture's timer owner. Its successor must
  // open the same port and start precisely one new generation of timers.
  for (let i = 0; i < 8; ++i) {
    try { await request("/exit-owner"); }
    catch (error) {
      assert.equal(error.code, "ECONNRESET");
      break;
    }
  }
  assert.equal(await until("listening "), String(port));
  assert.equal(await request("/fallback"), "done");
  assert.equal(observed.filter(line => line === "migration").length, 1);
  if (jobs().length < 2) await until("job startUpgradeCancellationJobs ");
  assert.deepEqual(jobs(), ["job startUpgradeCancellationJobs 0", "job startUpgradeCancellationJobs 0"]);
  child.kill("SIGTERM");
  await until("job stopNotificationScheduler 0");
  assert.deepEqual(await exit, [0, null], errors());
  assert.equal(observed.filter(line => line.startsWith("prepared ")).length, 3);
  assert.equal(observed.filter(line => line === "job stopNotificationScheduler 0").length, 1);
  assert.equal(observed.filter(line => line === "job startPaymentReconciliation 0").length, 2);
  assert.equal(observed.filter(line => line === "job stopPaymentReconciliation 0").length, 1);
  assert.equal(observed.some(line => line.startsWith("job ") && line.endsWith(" 1")), false);
});
