import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { productDir } from "@/repositories/productRepository";
import { getSettingsAccountBySessionToken } from "@/services/loginSessions";
import { test } from "node:test";
import { isolate } from "../io/harness";
import { editProductData, readProductData } from "@/services/productStore";

test("a business EEXIST never replays a product write or commits its partial changes", async t => {
  const { restore } = await isolate("lg-write-once-");
  t.after(restore);
  await readProductData();
  let executions = 0;
  const collision = Object.assign(new Error("Business object already exists"), { code: "EEXIST" });
  const operation = editProductData(data => {
    executions++;
    data.catalogueMigrations!.push("partial-write");
    if (executions === 1) throw collision;
    throw new Error("mutator was retried");
  });
  const next = editProductData(data => data.catalogueMigrations!.includes("partial-write"));
  await assert.rejects(operation, err => err === collision);
  assert.equal(executions, 1);
  assert.equal(await next, false);
});

test("concurrent writers see all prior successful commits", async t => {
  const { restore } = await isolate("lg-write-order-");
  t.after(restore);
  const ids = ["one", "two", "three"];
  await Promise.all(ids.map(marker => editProductData(data => {
    data.catalogueMigrations!.push(marker);
  })));
  assert.deepEqual((await readProductData()).catalogueMigrations!.slice(-3), ids);
});

test("cold queries and a rejected first command never persist a default snapshot", async t => {
  const { restore } = await isolate("lg-read-without-seed-");
  t.after(restore);
  const snapshot = join(productDir(), "product.json");
  await Promise.all([readProductData(), getSettingsAccountBySessionToken("no-session")]);
  await assert.rejects(readFile(snapshot), { code: "ENOENT" });
  await assert.rejects(editProductData(() => { throw new Error("rejected"); }), /rejected/);
  await assert.rejects(readFile(snapshot), { code: "ENOENT" });
  await editProductData(data => { data.catalogueMigrations!.push("first"); });
  assert.ok((await readProductData()).catalogueMigrations!.includes("first"));
});

test("a broken or unsupported saved snapshot is never replaced by seed data", async t => {
  const { restore } = await isolate("lg-bad-snapshot-");
  t.after(restore);
  const snapshot = join(productDir(), "product.json");
  await mkdir(productDir(), { recursive: true });
  for (const bad of ["{", "null", '{"version":2}', '{"version":1,"users":[]}']) {
    await writeFile(snapshot, bad);
    await assert.rejects(readProductData(), /Stored product snapshot/);
    let entered = false;
    await assert.rejects(editProductData(() => { entered = true; }), /Stored product snapshot/);
    assert.equal(entered, false);
    assert.equal(await readFile(snapshot, "utf8"), bad);
  }
});
