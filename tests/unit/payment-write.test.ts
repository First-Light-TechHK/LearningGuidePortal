import test from "node:test";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { startPaymentRead, startPaymentWrite } from "@/repositories/paymentWriteTiming";
import { isOnlyAttachment } from "@/repositories/checkoutOrders";
import type { ProductOrder } from "@/contracts/product";
import { persistProductSnapshot } from "@/services/ormRuntime";

test("Quote comparison checks exact JSON, duplicate rows and mutations after the original read", async () => {
  for (const change of ["unchanged", "edited", "duplicate", "precision", "order"]) {
    const course = { id: "c", title: '中文 📚 "引号" \\ : ,  空格', amount: 9007199254740992 };
    const row = { table_name: "courses", id: course.id, study_position: "1",
      original: JSON.stringify(course).replace(',"title"', ', "title"') };
    if (change === "precision") row.original = row.original.replace("9007199254740992", "9007199254740993");
    if (change === "order") row.original = JSON.stringify({ title: course.title, id: course.id, amount: course.amount });
    const delta = { reason: "eligible" as const, checkMs: 0, skippedRows: 0,
      skippedBytes: 0, submittedRows: 0, submittedBytes: 0, batches: 0 };
    let submitted: string | undefined;
    await persistProductSnapshot({ courses: [course] }, {
      async query(sql, args = []) {
        if (sql.includes("FOR UPDATE")) {
          if (change === "edited") course.title += "新";
          return { rows: change === "duplicate" ? [row, row] : [row] };
        }
        if (sql.includes("FROM unnest($1::text[],") && Array.isArray(args[0]) && args[0].includes("courses")) {
          submitted = (args[2] as string[])[args[0].indexOf("courses")];
        }
        return { rows: [] };
      },
    }, delta);
    assert.equal(delta.reason, change === "unchanged" ? "matched" : "different");
    assert.equal(submitted, change === "unchanged" ? undefined : JSON.stringify(course));
  }
});

test("Quote transaction detail is opt-in, monotone and limited to numeric counters", () => {
  const bus = channel("learningguide.payment.write");
  assert.equal(startPaymentWrite("quote"), undefined);
  const events: Record<string, unknown>[] = [];
  const record = (item: unknown) => { events.push(item as Record<string, unknown>); };
  bus.subscribe(record);
  try {
    for (const step of ["quote", "reserve", "quote"] as const) {
      const timer = startPaymentWrite(step)!;
      timer.quote?.elapsed("ormEncodeMs", performance.now());
      timer.end(true, { quote: { id: "private" } });
    }
    const first = events[0].quote as Record<string, number>;
    assert.equal((events[2].quote as Record<string, number>).ordinal, first.ordinal + 1);
    assert.ok(Object.values(first).every(value => Number.isFinite(value) && value >= 0));
    assert.equal(events[1].quote, undefined);
    assert.ok(!JSON.stringify(events).includes("private"));
  } finally { bus.unsubscribe(record); }
});

test("Attach whitelist excludes owner, amounts, quote and nested creation evidence changes", () => {
  const before = { kind: "purchase", paymentMode: "stripe", status: "pending", checkoutStage: "started",
    userId: "learner", quoteId: "quote", amountMinor: 1200,
    checkoutCreation: { state: "started", idempotencyKey: "original" } } as ProductOrder;
  const after: ProductOrder = { ...before, checkoutStage: "attached", stripeCheckoutSessionId: "cs_synthetic",
    checkoutCreation: { ...before.checkoutCreation!, state: "attached" },
    checkoutCreatedAt: "2025-01-01T00:00:00Z", checkoutExpiresAt: "2025-01-01T01:00:00Z" };
  assert.ok(isOnlyAttachment(before, after));
  assert.equal(isOnlyAttachment({ ...before, stripeCheckoutSessionId: "" }, after), false);
  for (const patch of [{ userId: "other" }, { quoteId: "other" }, { amountMinor: 1000 },
    { checkoutCreation: { ...after.checkoutCreation!, idempotencyKey: "changed" } }, { checkoutExpiresAt: after.checkoutCreatedAt }]) {
    assert.equal(isOnlyAttachment(before, { ...after, ...patch }), false);
  }
});

test("queue timing follows rejected and unlabelled predecessors without exposing purchase fields", () => {
  const queue = channel("learningguide.payment.queue");
  const log: Array<Record<string, unknown>> = [];
  const receive = (value: unknown) => { log.push(value as Record<string, unknown>); };
  queue.subscribe(receive);
  try {
    const quote = startPaymentWrite("quote")!;
    quote.mark("queueWaitMs");
    const other = startPaymentWrite()!;
    quote.end(true, { quote: { id: "private-id" } });
    other.mark("queueWaitMs");
    const attach = startPaymentWrite("attach")!;
    other.end(false);
    attach.mark("queueWaitMs");
    attach.end(true, { quoteId: "private-id" });
    assert.deepEqual(log.map(e => [e.blockingStep, e.queueDepth, e.ok]), [[null, 0, true], ["quote", 1, false], ["other", 1, true]]);
    assert.match(String(log[0].purchaseTraceId), /^[a-f0-9]{64}$/);
    assert.equal(log[2].purchaseTraceId, log[0].purchaseTraceId);
    assert.ok(!JSON.stringify(log).includes("private-id"));
  } finally {
    queue.unsubscribe(receive);
  }
});

test("Checkout reads report only stage costs and sizes when observed", () => {
  const bus = channel("learningguide.payment.read");
  assert.equal(startPaymentRead("quote"), undefined);
  const entries: unknown[] = [];
  const receive = (entry: unknown) => { entries.push(entry); };
  bus.subscribe(receive);
  try {
    const trace = startPaymentRead("quote");
    assert.ok(trace);
    trace.bytes("课");
    trace.mark("baseMs");
    trace.rows(3);
    trace.end(true);
    const row = entries[0] as Record<string, unknown>;
    assert.deepEqual(Object.keys(row).sort(), ["baseBytes", "baseMs", "mode", "ok", "rows", "step", "totalMs"]);
    assert.deepEqual([row.step, row.mode, row.ok, row.baseBytes, row.rows], ["quote", "aggregate", true, 3, 3]);
  } finally {
    bus.unsubscribe(receive);
  }
});

test("only a subscriber observes payment timings, without application payloads", () => {
  const bus = channel("learningguide.payment.write");
  assert.equal(startPaymentWrite("prepare"), undefined);
  const entries: unknown[] = [];
  const receive = (entry: unknown) => { entries.push(entry); };
  bus.subscribe(receive);
  try {
    assert.equal(startPaymentWrite(), undefined);
    const trace = startPaymentWrite("reserve");
    assert.ok(trace);
    trace.mark("queueWaitMs");
    trace.keys(3);
    trace.end(false);
    assert.equal(entries.length, 1);
    const row = entries[0] as Record<string, number | string | boolean>;
    assert.deepEqual(Object.keys(row).sort(), ["ok", "paymentKeyCount", "queueWaitMs", "step", "totalMs"]);
    assert.equal(row.ok, false);
    assert.equal(row.step, "reserve");
    assert.equal(row.paymentKeyCount, 3);
    assert.ok(Number(row.queueWaitMs) >= 0 && Number(row.totalMs) >= Number(row.queueWaitMs));
  } finally {
    bus.unsubscribe(receive);
  }
});
