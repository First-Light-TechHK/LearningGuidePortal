import type { StripeOrderSettlement } from "@/contracts/payment";

/** A fictitious test-sandbox invoice, never a provider response. */
export function testInvoiceSettlement(invoiceId: string, amountMinor: number, paidAt: string, paymentIntentId = "pi_" + invoiceId): StripeOrderSettlement {
  return { kind: "invoice_payment", mode: "test", chargeId: "ch_" + invoiceId, paymentIntentId, invoiceId, amountMinor, currency: "usd", paidAt, invoiceSettledAt: paidAt };
}

export function testCapturedPayment(intent: string, customer: string | undefined, amountMinor: number, capturedAt: number) {
  const chargeId = "ch_" + intent;
  return {
    id: intent, object: "payment_intent", status: "succeeded", livemode: false, currency: "usd", amount_received: amountMinor, customer,
    latest_charge: {
      id: chargeId, object: "charge", payment_intent: intent, customer, livemode: false, status: "succeeded", paid: true, captured: true, payment_method_details: { type: "card" },
      currency: "usd", amount_captured: amountMinor,
      balance_transaction: { id: "txn_" + intent, source: chargeId, currency: "usd", amount: amountMinor, type: "charge", created: capturedAt },
    },
  };
}
