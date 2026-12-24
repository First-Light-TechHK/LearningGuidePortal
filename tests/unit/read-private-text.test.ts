import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { inspect } from "node:util";
import { promiseHooks } from "node:v8";
import { readPrivateText } from "../../repositories/readPrivateText";
import { isolate } from "../io/harness";

test("A09 keeps private text out of intermediate and returned I/O promises", async t => {
  const { restore } = await isolate("lg-private-read-");
  t.after(restore);
  const marker = "A09-private-参考答案";
  const files = ["course.json", "assessment.json"];
  const expected = files.map(file => JSON.stringify({ file, referenceAnswer: marker }));
  await Promise.all(files.map((file, i) => writeFile(file, expected[i])));

  // A wrapper that awaits fs.promises.readFile before returning void would
  // still expose its inner promise to the development renderer.
  const promises: Promise<unknown>[] = [];
  const actual: string[] = [];
  const stop = promiseHooks.onInit(promise => { promises.push(promise); });
  try {
    const results = await Promise.all(files.map((file, i) =>
      readPrivateText(file, text => { actual[i] = text; })));
    assert.deepEqual(results, [undefined, undefined]);
  } finally {
    stop();
  }
  assert.deepEqual(actual, expected);
  assert.ok(promises.length > 0);
  assert.equal(promises.some(promise => inspect(promise, { depth: 1 }).includes(marker)), false);
});

test("A09 propagates missing files and consumer errors", async t => {
  const { restore } = await isolate("lg-private-read-errors-");
  t.after(restore);
  await assert.rejects(readPrivateText("missing.json", () => assert.fail()), { code: "ENOENT" });
  await writeFile("malformed.json", "{");
  await assert.rejects(readPrivateText("malformed.json", text => JSON.parse(text)), SyntaxError);
});
