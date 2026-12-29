import test from "node:test";
import { strict as assert } from "node:assert";
import { createHash, randomUUID } from "node:crypto";
import { headsAgree } from "@/repositories/courseDeliveryBoot";

test("only matching course histories, durably restricted transitions and lost replies permit startup", () => {
  const source = "fixture";
  const head = { courseId: "A", revision: 2, operationId: randomUUID(), digest: "f".repeat(64), pending: null };
  const previous = { ...head, valid: true };
  const op = { operationId: randomUUID(), state: "apply", digest: "b".repeat(64) };
  const bootstrap = randomUUID();
  const body = JSON.stringify({source,operationId: bootstrap,phase: "ready",changes: []});
  const proof = { operationId: bootstrap, digest: createHash("sha256").update(body).digest("hex") };
  const actual = { source, bootstrap, readyPending: false, ready: true, heads: [head] };
  const changing = { ...actual, heads: [{...head,pending:op}] };
  assert.equal(headsAgree(source, [previous], actual, proof), true);
  for (const change of [{ revision: 1 }, { operationId: randomUUID() }, { digest: op.digest }, { valid: false }]) {
    assert.equal(headsAgree(source, [{ ...previous, ...change }], actual, proof), false);
  }
  assert.equal(headsAgree(source, [previous], changing, proof), false);
  assert.equal(headsAgree(source, [{ ...previous, pending: op.operationId }], changing, proof), true);
  assert.equal(headsAgree(source, [{ ...previous, pending: randomUUID() }], changing, proof), false);
  const applied = { ...previous, revision: 3, digest: op.digest, operationId: op.operationId };
  assert.equal(headsAgree(source, [applied], changing, proof), true);
  assert.equal(headsAgree(source, [applied], actual, proof), false);
  assert.equal(headsAgree(source, [previous], { ...actual, heads: [head,head] }, proof), false);
  assert.equal(headsAgree(source, [], actual, proof), false);
  assert.equal(headsAgree(source, [previous], { ...actual, heads: [] }, proof), false);
  assert.equal(headsAgree(source, [previous], { ...actual, ready: false }, proof), false);
  assert.equal(headsAgree("other", [previous], actual, proof), false);
  const retry = { ...actual, ready: false, readyPending: true };
  assert.equal(headsAgree(source, [previous], retry, proof), true);
  assert.equal(headsAgree(source, [previous], retry, { ...proof, digest: head.digest }), false);
  assert.equal(headsAgree(source, [previous], { ...retry, bootstrap: randomUUID() }, proof), false);
  assert.equal(headsAgree(source, [previous], { ...retry, heads: changing.heads }, proof), false);
  assert.equal(headsAgree(source, [previous], { ...actual, readyPending: true }, proof), false);
});
