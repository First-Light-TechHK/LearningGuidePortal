import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "../../scripts/lint-boundaries.mjs";

const a = "services/a.ts", b = "contracts/b.ts", sdk = "services/persistence/s3.ts";
test("barrels, aliases, dynamic imports and require participate in runtime cycles", () => {
  for (const edge of ['export * from "@/contracts/b"', 'export {B as C} from "../contracts/b.js"',
    'const b = import("@/contracts/b")', 'const b = require("@/contracts/b")']) {
    const errors = inspect(new Map([[a, edge], [b, 'import {a} from "@/services/a"']]));
    assert.ok(errors.some(x => x.startsWith("runtime cycle")), edge);
    assert.ok(errors.some(x => x.startsWith("contract depends")), edge);
  }
  for (const edge of ['export type { A } from "@/services/a"', 'import { type A } from "@/services/a"',
    'import type { A } from "@/services/a"', 'type A = import("@/services/a").A']) {
    assert.deepEqual(inspect(new Map([[a, 'import "@/contracts/b"'], [b, edge]])), []);
  }
});

test("only typed adapters may import the raw signer and none may re-export it", () => {
  for (const edge of ['import {signCourseMediaUrl as sign} from "@/services/persistence/s3"',
    'export * from "./persistence/s3"', 'export {signCourseMediaUrl as raw} from "./persistence/s3"',
    'const { signCourseMediaUrl: sign } = await import("./persistence/s3")',
    'import * as storage from "./persistence/s3"']) {
    const files = new Map([[sdk,""], [a,edge]]);
    assert.match(inspect(files).join(), /typed media signer/);
    const adapter = inspect(new Map([[sdk,""], ["services/courseMediaSigning.ts", edge]]));
    if (edge.startsWith("import {")) assert.deepEqual(adapter, []);
    else assert.match(adapter.join(), /typed media signer/);
  }
  assert.deepEqual(inspect(new Map([[sdk,""], [a,'import {s3Get} from "./persistence/s3"; // signCourseMediaUrl']])), []);
  assert.match(inspect(new Map([[a,'import "@/components/Button"'], ["components/Button.tsx",""]])).join(), /server depends on UI/);
});

test("TypeScript baseUrl and indirect imports observe the same layer and signer rules as aliases", () => {
  const bridge = "lib/bridge/index.ts";
  for (const prefix of ["", "@/"]) {
    for (const load of [
      'import { signCourseMediaUrl as raw } from "PATH"',
      'export * from "PATH"',
      'if (process.env.NEXT_PHASE) void import("PATH")',
      'const { signCourseMediaUrl: raw } = require("PATH")',
    ]) {
      const src = load.replace("PATH", prefix + "services/persistence/s3");
      assert.match(inspect(new Map([[sdk, ""], [bridge, src]])).join(), /typed media signer/);
    }
    const graph = new Map([
      [b, 'import "' + prefix + 'lib/bridge"'],
      [bridge, 'export * from "@/services/a.js"'],
      [a, 'if (process.env.APP_ENV) void import("contracts/b")'],
    ]);
    assert.match(inspect(graph).join(), /contract depends.*lib\/bridge.*services\/a/);
    assert.match(inspect(graph).join(), /runtime cycle/);
    graph.set(bridge, 'export type { A } from "services/a"');
    assert.deepEqual(inspect(graph), []);
    assert.match(inspect(new Map([[a, 'import "lib/bridge"'], [bridge, 'export * from "@/components/C"'],
      ["components/C.tsx", ""]])).join(), /server depends on UI/);
  }
});


test("approved adapters cannot become barrels and deferred edges cannot run on initialisation", () => {
  for (const suffix of ["export {raw as direct}", "export default raw"]) {
    const graph = new Map([[sdk, ""], ["services/courseCoverSigning.ts",
      'import {signCourseMediaUrl as raw} from "services/persistence/s3"; ' + suffix]]);
    assert.match(inspect(graph).join(), /typed media signer/);
  }
  const graph = new Map([["services/courseStore.ts", 'async function init() { await import("./scienceSeed") }'],
    ["services/scienceSeed.ts", 'import "./courseStore"']]);
  assert.deepEqual(inspect(graph), []);
  for (const source of ['import "./scienceSeed"', 'void import("./scienceSeed")']) {
    graph.set("services/courseStore.ts", source);
    assert.match(inspect(graph).join(), /runtime cycle/);
  }
  assert.match(inspect(new Map(), true).join(), /stale deferred exception/);
});

test("Windows paths preserve nested imports and deferred exceptions", () => {
  const files = new Map([
    ["services\\notifications\\email.ts", 'async function load() { await import("@/modules/group-study/runtime") }'],
    ["modules\\group-study\\runtime.ts", 'import "../../services/notifications/email"'],
  ]);
  assert.deepEqual(inspect(files), []);
  files.set("services\\notifications\\email.ts", 'import "@/modules/group-study/runtime"');
  assert.match(inspect(files).join(), /runtime cycle/);
});

test("production entries can use the API, but cannot reach UI even through helper scripts", () => {
  const server = "scripts/portal-server.ts", worker = "scripts/portal-worker.ts", log = "scripts/access-log.cjs";
  const files = new Map([
    [server, 'import { createRequire } from "node:module"; createRequire(__filename)("./portal-worker.cjs");' +
      'createRequire(__filename)(join(process.cwd(), "scripts/access-log.cjs"));'],
    [worker, 'import "@/app/api/auth/me/route"; import type { Job } from "./portal-server"'],
    ["app/api/auth/me/route.ts", 'import "@/services/a"'], [a, ""],
    [log, 'require("./helper.cjs")'], ["scripts/helper.cjs", ""], ["components/Panel.tsx", ""],
  ]);
  assert.deepEqual(inspect(files), []);
  files.set(worker, 'import "./portal-server"');
  assert.match(inspect(files).join(), /runtime cycle: .*portal-worker/);
  files.set(worker, "");
  files.set(server, 'import {createRequire as load} from "module"; const req = load(__filename); req("./access-log.cjs")');
  files.set("scripts/helper.cjs", 'require("./portal-server"); import("../components/Panel")');
  const errors = inspect(files).join();
  assert.match(errors, /runtime cycle: .*access-log/);
  assert.match(errors, /server depends on UI: .*helper.*Panel/);
});

test("database connections are created centrally, including renamed and forwarded constructors", () => {
  const db = "services/persistence/db.ts";
  const files = new Map([
    [db, 'import pg from "pg"; export const getPool = () => new pg.Pool()'],
    ["lib/bridge.ts", 'export { Pool as Database } from "pg"'],
    [a, 'import type { Pool } from "pg"; import { getPool } from "./persistence/db"; getPool().query("SELECT 1")'],
  ]);
  assert.deepEqual(inspect(files), []);
  for (const change of [
    'import { Database as Store } from "@/lib/bridge"; new Store()',
    'import * as p from "pg"; const DB = p.Pool; new DB()',
    'const { Client: Direct } = require("pg"); new Direct()',
    'const Constructor = require("pg-pool"); new Constructor()',
    'const {Pool} = await import("pg"); new Pool()',
    'import postgres from "pg"; new postgres.native.Pool()',
    'import {createRequire as load} from "node:module"; const get = load(__filename); new (get("pg").Client)()',
  ]) {
    files.set(a, change);
    assert.match(inspect(files).join(), /shared PostgreSQL pool: pg\.(Pool|Client) in services\/a\.ts/, change);
  }
  files.set(a, 'const local = require("custom"); new local.Pool(); local.readFileSync()');
  assert.deepEqual(inspect(files), []);
  files.set(db, files.get(db) + '; export function separate() { return new pg.Pool() }');
  assert.match(inspect(files).join(), /shared PostgreSQL pool/);
});

test("production calls reject blocking I/O and costly synchronous APIs, without matching unrelated local names", () => {
  for (const [file, source, api] of [
    ["scripts/access-log.cjs", 'const {appendFileSync: append} = require("fs"); append(file, line)', "fs.appendFileSync"],
    ["scripts/portal-server.ts", 'import sys from "node:child_process"; sys.execSync(command)', "child_process.execSync"],
    ["scripts/portal-worker.ts", 'import {scryptSync as hash} from "crypto"; hash(value)', "crypto.scryptSync"],
    ["scripts/portal-routes.ts", 'import * as zip from "node:zlib"; zip.gzipSync(body)', "zlib.gzipSync"],
    ["scripts/portal-dispatch.ts", 'import {createRequire} from "node:module"; createRequire(__filename)("fs").readFileSync(file)', "fs.readFileSync"],
    ["repositories/a.ts", 'const fs = await import("node:fs"); fs.writeFileSync(file, text)', "fs.writeFileSync"],
    ["modules/a.ts", 'import { load } from "@/lib/reader"; load(file)', "fs.readFileSync"],
  ]) {
    const errors = inspect(new Map([[file, source], ["lib/reader.ts", 'export {readFileSync as load} from "node:fs"']]));
    assert.ok(errors.some(error => error.startsWith("blocking runtime call: " + api + " in " + file + ":")), source);
  }
  const db = "services/persistence/db.ts";
  const files = new Map([
    [db, 'import { readFileSync as read } from "node:fs"; function postgresSsl() { return read(caFile) }'],
    ["scripts/standalone-migration.ts", 'require("fs").writeFileSync(file, text)'],
    [a, 'import {scrypt} from "node:crypto"; scrypt(value, cb); import { readFile } from "fs/promises"; await readFile(file);' +
      'class Pool {} new Pool(); function writeFileSync() {} writeFileSync(); // fs.readFileSync(file)'],
  ]);
  assert.deepEqual(inspect(files), []);
  files.set(db, files.get(db) + '; function onRequest() { return read(file) }');
  assert.match(inspect(files).join(), /blocking runtime call: fs\.readFileSync/);
  files.set(db, "");
  files.set("scripts/portal-routes.ts", 'import "./standalone-migration"');
  assert.match(inspect(files).join(), /blocking runtime call: fs\.writeFileSync/);
});
