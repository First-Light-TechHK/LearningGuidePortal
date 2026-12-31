import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

// Exercise the production launcher with disposable executables, no network or database.
for (const mode of ["migration", "worker", "next"]) {
  test("launcher forwards SIGTERM and waits for " + mode + " to drain", { timeout: 10000 }, async t => {
    const dir = mkdtempSync(path.join(tmpdir(), "portal-start-"));
    const write = (name, code) => {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), code);
    };
    const wrapper = "scripts/start-with-data-migrations.cjs";
    write("scripts/install-access-log.cjs", "global.logInstalled=true;");
    copyFileSync(wrapper, path.join(dir, wrapper));
    const waitForSignal = `
      const timer = setTimeout(() => process.exit(10), 5000);
      process.once("SIGTERM", () => {
        clearTimeout(timer);
        setTimeout(() => console.log("drained"), 25);
      });
      console.log("ready");`;
    write(".next/portal/migrate-data.cjs", `
      require("node:assert/strict").deepEqual(process.argv.slice(2), ["--apply","--boot"]);
      console.log("migration");
      ${mode === "migration" ? waitForSignal : ""}`);
    const args = mode === "next" ? ["start", "-p", "8080"] : ["-p", "8080"];
    const target = mode === "next" ? "node_modules/next/dist/bin/next" : ".next/portal/portal-server.cjs";
    write(target, `
      require("node:assert/strict").deepEqual(process.argv.slice(2), ${JSON.stringify(args)});
      require("node:assert/strict").equal(global.logInstalled, true);
      console.log("server");
      ${waitForSignal}`);
    const child = spawn(process.execPath, [wrapper, "-p", "8080"], {
      cwd: dir, env: { PORTAL_API_WORKERS: mode === "next" ? "" : "2", TMPDIR: tmpdir(), HOME: dir },
      stdio: ["ignore", "pipe", "inherit"]
    });
    t.after(() => {
      if (child.exitCode === null && !child.signalCode) child.kill();
      rmSync(dir, { recursive: true, force: true });
    });
    const exit = once(child, "close");
    const lines = [];
    for await (const line of createInterface({ input: child.stdout })) {
      lines.push(line);
      if (line === "ready") child.kill("SIGTERM");
    }
    assert.deepEqual(await exit, [0, null]);
    assert.deepEqual(lines, mode === "migration" ? ["migration", "ready", "drained"] : ["migration", "server", "ready", "drained"]);
  });
}

for (const mode of ["next", "worker"]) {
  test("a failed boot migration keeps the " + mode + " listener closed", {timeout: 10000}, async t => {
    const root = mkdtempSync(path.join(tmpdir(), "boot-guard-"));
    t.after(() => rmSync(root, {recursive:true, force:true}));
    const script = "scripts/start-with-data-migrations.cjs";
    function put(file, content) {
      mkdirSync(path.dirname(path.join(root,file)), { recursive:true });
      writeFileSync(path.join(root,file), content);
    }
    put("scripts/install-access-log.cjs", "");
    copyFileSync(script, path.join(root,script));
    put(".next/portal/migrate-data.cjs", 'console.log("migration"); process.exitCode = 2;');
    put(mode === "worker" ? ".next/portal/portal-server.cjs" : "node_modules/next/dist/bin/next", 'console.log("listening");');
    const child = spawn(process.execPath, [script], {
      cwd:root, env:{ APP_ENV:"SIT", DATABASE_URL:"unused", DATA_S3_BUCKET:"unused",
        PORTAL_API_WORKERS: mode === "worker" ? "2" : "", TMPDIR:tmpdir(), HOME:root }
    });
    const exit = once(child,"close");
    const lines = [];
    for await (const line of createInterface({ input:child.stdout })) lines.push(line);
    assert.deepEqual(lines, ["migration"]);
    assert.deepEqual(await exit, [1,null]);
  });
}
