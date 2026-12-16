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

test("only typed adapters may import or re-export the raw course URL signer", () => {
  for (const edge of ['import {signCourseMediaUrl as sign} from "@/services/persistence/s3"',
    'export * from "./persistence/s3"', 'export {signCourseMediaUrl as raw} from "./persistence/s3"',
    'const { signCourseMediaUrl: sign } = await import("./persistence/s3")',
    'import * as storage from "./persistence/s3"']) {
    const files = new Map([[sdk,""], [a,edge]]);
    assert.match(inspect(files).join(), /typed media signer/);
    assert.deepEqual(inspect(new Map([[sdk,""], ["services/courseMediaSigning.ts", edge]])), []);
  }
  assert.deepEqual(inspect(new Map([[sdk,""], [a,'import {s3Get} from "./persistence/s3"; // signCourseMediaUrl']])), []);
  assert.match(inspect(new Map([[a,'import "@/components/Button"'], ["components/Button.tsx",""]])).join(), /server depends on UI/);
});
