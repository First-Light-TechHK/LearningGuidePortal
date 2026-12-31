import { subscriptionReturnPath } from "@/lib/subscriptionOrdersPath";
import type { Locale } from "@/lib/i18n/config";
import { getMessages } from "@/lib/i18n/messages";
import { paymentErrorMessage } from "@/lib/i18n/paymentError";

type QuoteInput = { kind: "purchase" | "trial"; planId: string } | { kind: "upgrade"; subscriptionId: string };
type Quote = { id: string; amountMinor: number; currency: string; expiresAt: string; resumePending?: boolean };
type Result = {
  quote?: Quote;
  resumePending?: boolean;
  checkoutUrl?: string | null;
  code?: string;
  checkSubscription?: boolean;
  blockingOrderId?: string;
  subscriptionId?: string;
  url?: string;
  settled?: boolean;
};

export class PaymentRequestError extends Error {
  constructor(readonly code?: string, readonly retryable = false, readonly blocker?: string, readonly subscriptionId?: string) {
    super(code);
  }
}

export function paymentErrorText(locale: Locale, error: unknown, fallback?: string) {
  const errors = getMessages(locale).paymentErrors;
  if (!(error instanceof PaymentRequestError) || error.retryable) return errors.payment_unavailable;
  return paymentErrorMessage(locale, error.code, fallback ?? errors.payment_unavailable);
}

export function paymentDeadline(signal: AbortSignal) {
  return AbortSignal.any([signal, AbortSignal.timeout(30000)]);
}

const delays = [1000, 2000, 4000];

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

// Only quote requests and verification may repeat. Never repeat a consent-bearing POST.
async function bounded<T>(signal: AbortSignal, run: (attempt: number) => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const result = await run(attempt);
      signal.throwIfAborted();
      return result;
    } catch (failure) {
      if (!(failure instanceof PaymentRequestError) || !failure.retryable || attempt >= delays.length) throw failure;
      await pause(delays[attempt], signal);
    }
  }
}

async function post(endpoint: string, body: object, locale: Locale, signal: AbortSignal) {
  let response: Response;
  let data: Result;
  try {
    response = await fetch(endpoint, { method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (response.status === 401) throw new PaymentRequestError("unauthenticated");
    data = await response.json();
    if (!data || typeof data !== "object") throw new Error("invalid response");
  } catch (error) {
    if (error instanceof PaymentRequestError) throw error;
    throw new PaymentRequestError("payment_unavailable", true);
  }
  const conflict = data.code === "payment_pending" || data.code === "upgrade_in_progress";
  if (response.status === 409 && data.code === "subscription_changed") {
    throw new PaymentRequestError(data.code, false, undefined, data.subscriptionId);
  }
  if (response.status === 409 && conflict && data.checkSubscription === true && data.blockingOrderId) {
    return { checkoutUrl: subscriptionReturnPath(locale, data.blockingOrderId) } as Result;
  }
  if (!response.ok || conflict) {
    const retry = conflict || (data.code === "quote_expired" && !!data.blockingOrderId && !("resumeOnly" in body)) ||
      response.status === 408 || response.status === 429 ||
      (response.status >= 500 && (!data.code || data.code === "payment_unavailable"));
    throw new PaymentRequestError(data.code, retry, data.blockingOrderId);
  }
  return data;
}

export async function requestQuote(locale: Locale, input: QuoteInput, signal: AbortSignal) {
  return bounded(signal, async () => {
    const result = await post("/api/subscription/quote", input, locale, signal);
    const quote = result.quote;
    if (!quote?.id || (input.kind === "upgrade" && (!Number.isSafeInteger(quote.amountMinor) || quote.amountMinor < 0 ||
      !Number.isFinite(Date.parse(quote.expiresAt)) || Date.parse(quote.expiresAt) <= Date.now()))) {
      throw new PaymentRequestError();
    }
    return { ...quote, resumePending: result.resumePending === true };
  });
}

const confirmation = (locale: Locale, id: string) =>
  `/${locale}/portal/subscription/confirmation?quoteId=${encodeURIComponent(id)}`;

export function renewalDestination(locale: Locale, subscriptionId: string, signal: AbortSignal) {
  return bounded(signal, async () => {
    // This action only looks up the existing invoice. It never initiates a charge.
    const result = await post("/api/subscription/portal", { action: "pay", subscriptionId, locale }, locale, signal);
    if (result.settled) return `/${locale}/account/my-learning/subscription`;
    if (!result.url?.startsWith("https://invoice.stripe.com/")) throw new PaymentRequestError();
    return result.url;
  });
}

export async function purchaseDestination(locale: Locale, input: QuoteInput, signal: AbortSignal,
  selected?: { id: string; resumePending?: boolean }, confirmed = false) {
  try {
    return await resolvePurchase(locale, input, signal, selected, confirmed);
  } catch (error) {
    if (!(error instanceof PaymentRequestError) || error.code !== "subscription_changed") throw error;
    // A different account, or a stale plan with no eligible upgrade, must start over.
    if (input.kind !== "purchase" || !error.subscriptionId) return `/${locale}/subscription`;
    const fresh = await requestQuote(locale, { kind: "upgrade", subscriptionId: error.subscriptionId }, signal);
    return confirmation(locale, fresh.id);
  }
}

async function resolvePurchase(locale: Locale, input: QuoteInput, signal: AbortSignal,
  selected: { id: string; resumePending?: boolean } | undefined, confirmed: boolean) {
  const quote = selected ?? await requestQuote(locale, input, signal);
  if (!confirmed && !quote.resumePending) return confirmation(locale, quote.id);
  let blockingOrderId: string | undefined;
  try {
    return await bounded(signal, async attempt => {
      const submit = confirmed && attempt === 0;
      const body = submit
        ? { quoteId: quote.id, locale, consents: { renewal: true, terms: true, refund: true } }
        : { quoteId: quote.id, locale, resumeOnly: true, ...(attempt && { recovery: true, blockingOrderId }) };
      try {
        const endpoint = submit && input.kind === "trial" ? "/api/trial" : "/api/purchase/checkout";
        const result = await post(endpoint, body, locale, signal);
        if (result.checkoutUrl) return result.checkoutUrl;
        // Null on the initial preflight means consent is needed. Following an
        // ambiguous write it cannot prove that the previous checkout is closed.
        if (!confirmed && !attempt && result.checkoutUrl === null) return confirmation(locale, quote.id);
        throw new PaymentRequestError("payment_unavailable", true);
      } catch (error) {
        if (error instanceof PaymentRequestError && error.blocker) blockingOrderId = error.blocker;
        throw error;
      }
    });
  } catch (error) {
    if (!(error instanceof PaymentRequestError) || error.code !== "quote_expired") throw error;
    // A new quote always gets a fresh consent screen, even if the amount looks unchanged.
    const fresh = await requestQuote(locale, input, signal);
    if (fresh.id === quote.id) throw error;
    return confirmation(locale, fresh.id);
  }
}
