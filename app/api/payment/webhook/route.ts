import { NextResponse } from "next/server";
import { processStripeWebhook } from "@/services/stripeWebhookService";
import type { WebhookTrace } from "@/services/stripeWebhookEnvironment";
import { optionalStripeSandboxEnvironment } from "@/services/stripeSandboxEnvironment";
export const runtime = "nodejs";

function decision(result: Record<string, unknown>) {
  if (result.reason === "different_environment") return "different_environment";
  if (result.manualRefundConfirmation) return "manual_refund_confirmation";
  if (result.reset) return "reset_ignored";
  if (result.duplicate) return "duplicate";
  if (result.pending) return "pending";
  return result.ignored ? "ignored" : "processed";
}

export async function POST(request: Request) {
  const started = performance.now();
  const trace: WebhookTrace = {};
  function reply(body: Record<string, unknown>, status: number, outcome: string) {
    const response = NextResponse.json(body, { status });
    try {
      console.info(JSON.stringify({
        type: "payment.webhook", eventId: trace.eventId ?? null, eventType: trace.eventType ?? null,
        sourceEnvironment: trace.sourceEnvironment ?? null, receiverEnvironment: optionalStripeSandboxEnvironment() ?? null,
        environmentSource: trace.environmentSource ?? "unknown_environment", decision: outcome,
        httpStatus: response.status, durationMs: Math.round(performance.now() - started), errorCode: body.ok ? null : body.code,
      }));
    } catch { /* Logging must not affect Stripe acknowledgement or retries. */ }
    return response;
  }
  if (!process.env.STRIPE_WEBHOOK_SECRET?.trim()) return reply({ ok: false, code: "webhook_unavailable" }, 503, "webhook_unavailable");
  const signature = request.headers.get("stripe-signature");
  if (!signature) return reply({ ok: false, code: "invalid_signature" }, 400, "invalid_signature");
  try {
    const result = { ok: true, ...await processStripeWebhook(await request.text(), signature, trace) };
    return reply(result, 200, decision(result));
  } catch (error) {
    const invalid = error instanceof Error && "type" in error && error.type === "StripeSignatureVerificationError";
    const message = error instanceof Error ? error.message : "";
    const rejected = /Live events are not allowed|order or plan not found|mismatch|Checkout amount|Checkout currency|Checkout does not match|Order is not available/i.test(message);
    const mismatch = /^(Stripe (environment|local binding|order environment)|Checkout return identity) mismatch\.$/.test(message);
    const code = invalid ? "invalid_signature" : rejected ? "invalid_request" : "payment_sync_failed";
    return reply({ ok: false, code }, invalid || rejected ? 400 : 500, mismatch ? "environment_mismatch" : rejected || invalid ? code : "processing_failed");
  }
}
