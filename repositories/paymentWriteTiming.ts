import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";

export type PaymentStep = "quote" | "reserve" | "prepare" | "create" | "attach" | "review" |
  "checkoutCheck" | "checkoutEvent" | "invoice" | "otherEvent";

// Only the isolated diagnostic consumer subscribes. No customer or provider data.
const writes = channel("learningguide.payment.write");
const queue = channel("learningguide.payment.queue");
// Mirrors one local editQueue, including unlabelled product edits. No ordering or locking decisions.
const pending = new Map<number, string>();
let sequence = 0;
let quoteSequence = 0;

type QuotePhase = "identityDocumentMs" | "verificationCheckMs" | "authCheckpointMs" |
  "ormDeleteMs" | "ormEncodeMs" | "ormUpsertMs" | "documentWriteMs" | "migrationWriteMs" | "baseWriteMs";

// Only instantiated when the write channel is observed. Never retain SQL or parameters.
function quoteTrace() {
  const metrics = {
    ordinal: ++quoteSequence, sqlCount: 0, identityDocumentMs: 0, verificationCheckMs: 0,
    authCheckpointMs: 0, ormDeleteMs: 0, ormEncodeMs: 0, ormUpsertMs: 0,
    documentWriteMs: 0, migrationWriteMs: 0, baseWriteMs: 0,
  };
  return {
    metrics,
    elapsed(key: QuotePhase, start: number) { metrics[key] += performance.now() - start; },
  };
}
export type QuoteTrace = ReturnType<typeof quoteTrace>;

function purchaseTrace(step: PaymentStep | undefined, result: unknown) {
  if (step !== "quote" && step !== "reserve" && step !== "attach" && step !== "review") return;
  const row = result as { quote?: { id?: string }; order?: { quoteId?: string }; quoteId?: string } | undefined;
  const id = step === "quote" ? row?.quote?.id : step === "reserve" ? row?.order?.quoteId : row?.quoteId;
  if (typeof id === "string" && id) return createHash("sha256").update("lgqa.purchase:" + id).digest("hex");
}

export function startPaymentWrite(step?: PaymentStep) {
  if (!queue.hasSubscribers && (!step || !writes.hasSubscribers)) return;
  const start = performance.now();
  const event = queue.hasSubscribers ? {
    operationId: ++sequence, queueDepth: pending.size, queuedAtMs: start,
    blockingStep: pending.values().next().value ?? null,
  } : undefined;
  if (event) pending.set(event.operationId, step ?? "other");
  const values: Record<string, number> = {};
  const quote = step === "quote" && writes.hasSubscribers ? quoteTrace() : undefined;
  let delta: CheckoutDelta | undefined;
  let last = start;
  return {
    quote,
    mark(name: string) {
      const end = performance.now();
      values[name] = end - last;
      last = end;
    },
    keys(count: number) { values.paymentKeyCount = count; },
    snapshot(stats: CheckoutDelta) { delta = stats; },
    serialized(start: number, bytes: number) {
      values.serializeMs = performance.now() - start;
      values.snapshotBytes = bytes;
    },
    end(ok: boolean, result?: unknown) {
      const end = performance.now();
      if (event) pending.delete(event.operationId);
      try {
        if (event) {
          const enteredAtMs = start + values.queueWaitMs;
          queue.publish({ ...event, step: step ?? "other", ok, enteredAtMs, releasedAtMs: end,
            queueHoldMs: end - enteredAtMs, purchaseTraceId: purchaseTrace(step, result) });
        }
        if (step) writes.publish({ step, ok, ...values, ...(delta && { delta }), ...(quote && { quote: quote.metrics }), totalMs: end - start,
          ...(event && { operationId: event.operationId }) });
      } catch {
        // Diagnostic output must not change the outcome of a payment.
      }
    },
  };
}
export type PaymentWriteTiming = ReturnType<typeof startPaymentWrite>;

export type CheckoutDelta = {
  attachment?: {
    mode: "local" | "full";
    reason: "matched" | "scope" | "coverage" | "orders";
    eligibilityMs: number;
    orderCheckMs: number;
    orderWriteMs: number;
    otherOrderTouchMs: number;
    payloadBytes: number;
    touched: number;
  };
  reason: "eligible" | "scope" | "migration" | "templates" | "legacy" | "coverage" | "different" | "matched";
  checkMs: number;
  deltaSqlMs?: number;
  deltaCompareMs?: number;
  deltaCoverageMs?: number;
  skippedRows: number;
  skippedBytes: number;
  scannedRows?: number;
  modifiedRows?: number;
  submittedRows: number;
  submittedBytes: number;
  batches: number;
};

export type PaymentRead = "eligibility" | "billing" | "billingRecovered" | "conflicts" |
  "submission" | "verify" | "quote" | "reserve" | "attach";
const reads = channel("learningguide.payment.read");

export function startPaymentRead(step?: PaymentRead, mode: "aggregate" | "rows" = "aggregate") {
  if (!step || !reads.hasSubscribers) return;
  const start = performance.now();
  let last = start;
  const values: Record<string, number> = {};
  return {
    mark(name: "baseMs" | "parseMs" | "prepareMs" | "hydrateMs" | "accessMs" | "migrationMs" | "templatesMs" | "bindingMs") {
      const end = performance.now();
      values[name] = end - last;
      last = end;
    },
    bytes(raw: string) { values.baseBytes = Buffer.byteLength(raw); },
    hydration(name: "ormLedgerMs" | "ormSchemaMs" | "ormRowsMs" | "ormMergeMs" | "ormOrderMs", start: number) {
      values[name] = performance.now() - start;
    },
    rows(count: number) { values.rows = count; },
    end(ok: boolean) {
      try {
        reads.publish({ step, mode, ok, ...values, totalMs: performance.now() - start });
      } catch {
        // Observability must never affect payment processing.
      }
    },
  };
}
export type PaymentReadTiming = ReturnType<typeof startPaymentRead>;
