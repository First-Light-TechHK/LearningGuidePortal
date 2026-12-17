/** Observed by the server from Stripe. Never deserialize this from a request. */
export type StripePaymentFact = {
  paymentIntentId: string;
  live: boolean;
  amountMinor: number;
  currency: string;
  paidAt: string;
};

/** Diagnostic on an order. A copy in JSON is never authority to count a sale. */
export type PaymentEvidence = Pick<StripePaymentFact, "paymentIntentId" | "live">;

/** Immutable identity of the original payment, independent of later refunds. */
export type PaymentReceipt = Readonly<StripePaymentFact & {
  environment: string;
  orderId: string;
  userId: string;
  kind: string;
}>;
