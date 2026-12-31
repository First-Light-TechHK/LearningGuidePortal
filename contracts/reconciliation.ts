export type PaymentSync = {
  state: "synced" | "retry" | "review" | "syncing";
  paymentConfirmed?: boolean;
  actualAmountMinor?: number;
  actualCurrency?: string;
  actualPaidAt?: string;
  actualInvoiceId?: string;
  actualSubscriptionId?: string;
  actualPaymentIntentId?: string;
  actualCustomerId?: string;
  relatedOrderIds?: string[];
  renewalRisk?: boolean;
  renewalAt?: string;
  renewalCurrency?: string;
  renewalAmountMinor?: number;
  checkoutStatus?: string;
  paymentStatus?: string;
  invoiceStatus?: string;
  checkedAt: string;
  lastSuccessfulSyncAt?: string;
  retryCount: number;
  nextRetryAt?: string;
  errorCode?: string;
};

export type PaymentIssue = {
  id: string;
  orderId?: string;
  reference: string;
  amountMinor?: number;
  currency?: string;
  createdAt: string;
  reason: string;
  state: "retry" | "review" | "syncing";
  nextRetryAt?: string;
};

export type PaymentTask = {
  key: string;
  kind: "order" | "invoice" | "event" | "scan" | "history";
  reference: string;
  orderId?: string;
  operatorId?: string;
  previousStatus?: import("./product").ProductOrder["status"];
  priority: number;
  created: number;
  due: number;
  attempts: number;
  started?: number;
  lease?: { token: string; until: number };
  error?: string;
  review?: boolean;
  facts?: Partial<PaymentSync>;
  checkoutScan?: { start: number; end: number; after?: string; match?: string };
};

export type PaymentQueue = {
  jobs: Record<string, PaymentTask>;
  checkpoint?: number;
  scan?: { from: number; to: number; after?: string };
  history?: { subscription: string; after?: string };
  historyGap?: string;
  pausedUntil?: number;
  lastRun?: { at: number; result: string; key: string };
};
