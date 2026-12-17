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
