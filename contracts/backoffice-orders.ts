export const backofficeOrderStatuses = ["paid", "processing", "failed", "refunded"] as const;
export type BackofficeOrderStatus = typeof backofficeOrderStatuses[number];

export type RefundImpact = "cancel" | "revoke" | "historical" | "repair" | "record";
export type RefundPreview = {
  amountMinor: number;
  refundedMinor: number;
  result: "none" | "pending" | "partial" | "failed" | "full";
  impact?: RefundImpact;
  revision?: string;
};

export type BackofficeOrder = {
  id: string;
  studentEmail: string | null;
  product: string;
  productScope: string | null;
  purchaseScope?: { kind: "category"; name: string } | { kind: "everything" } | null;
  paymentDate: string | null;
  paymentAttemptAt?: string | null;
  amountMinor: number;
  currency: string;
  status: BackofficeOrderStatus;
  validFrom: string | null;
  validTo: string | null;
};

export type BackofficeOrderDetail = BackofficeOrder & {
  refundFollowUp?: "retry" | "check";
  stripeInvoiceId: string | null;
  stripePaymentIntentId: string | null;
  receiptAvailable: boolean;
  paymentAttempt?: {
    reason: "insufficient_funds" | "card_declined" | "payment_failed" | null;
    canRetry: boolean | null;
    processingStage: "provider" | "synchronising" | null;
  };
};

export type BackofficeOrderQuery = {
  search: string;
  status?: BackofficeOrderStatus;
  product?: string;
  from?: string;
  to?: string;
  dateBasis?: "paid" | "attempt";
  page: number;
  pageSize: number;
};

export type BackofficeOrdersPage = {
  items: BackofficeOrder[];
  products: { id: string; name: string; category?: true }[];
  total: number;
  page: number;
  pageSize: number;
};

const problemStatuses = {
  invalid_input: 400,
  invalid_token: 401,
  order_not_found: 404,
  order_not_paid: 409,
  access_unresolved: 409,
  refund_changed: 409,
  refund_unverified: 409,
  refund_review: 409,
  refund_in_progress: 409,
  refund_incomplete: 503,
  refund_unavailable: 503,
  receipt_unavailable: 404,
  integration_disabled: 503,
  orders_unavailable: 503,
} as const;

export class BackofficeOrderProblem extends Error {
  readonly status: number;

  constructor(readonly code: keyof typeof problemStatuses) {
    super(code);
    this.status = problemStatuses[code];
  }
}

function readDay(value: string | null) {
  if (!value) return undefined;
  const date = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
    throw new BackofficeOrderProblem("invalid_input");
  }
  return value;
}

function readPage(value: string | null, fallback: number, max: number) {
  if (value === null) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max) {
    throw new BackofficeOrderProblem("invalid_input");
  }
  return number;
}

export function parseBackofficeOrderQuery(params: URLSearchParams): BackofficeOrderQuery {
  const status = params.get("status") || undefined;
  const search = (params.get("search") || "").trim();
  const product = params.get("product") || undefined;
  const from = readDay(params.get("from"));
  const to = readDay(params.get("to"));
  const dateBasis = params.get("dateBasis") || "paid";
  if (search.length > 254 || (product && product.length > 160) ||
    (status && !backofficeOrderStatuses.some(value => value === status)) || (from && to && from > to) ||
    (dateBasis !== "paid" && dateBasis !== "attempt")) {
    throw new BackofficeOrderProblem("invalid_input");
  }
  return {
    search: search.toLowerCase(), status: status as BackofficeOrderStatus | undefined, product, from, to, dateBasis,
    page: readPage(params.get("page"), 1, 1_000_000), pageSize: readPage(params.get("pageSize"), 20, 100),
  };
}

export function backofficeOrderId(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(value)) {
    throw new BackofficeOrderProblem("invalid_input");
  }
  return value;
}
