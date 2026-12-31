import type Stripe from "stripe";
import { REPORTING_DAY_MS } from "./window";

export type Interval = { start: number; end: number };
export type Receipt = { id: string; amount: number; charge: string };
export type Refund = Receipt & { intent: string; at?: number };
type Page<T> = { data: T[]; has_more: boolean };

export function requireFact(condition: unknown): asserts condition {
  if (!condition) throw new Error("Incomplete Stripe reporting evidence");
}
const id = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;

async function pages<T extends { id: string }>(read: (after?: string) => Promise<Page<T>>) {
  const rows: T[] = [];
  const cursors = new Set<string>();
  for (;;) {
    const page = await read(rows.at(-1)?.id);
    rows.push(...page.data);
    if (page.has_more === false) return rows;
    const cursor = page.data.at(-1)?.id;
    requireFact(page.has_more === true && cursor && !cursors.has(cursor));
    cursors.add(cursor);
  }
}

function refundFact(refund: Stripe.Refund): Refund {
  const charge = id(refund.charge), intent = id(refund.payment_intent);
  requireFact(refund.id && charge && intent && refund.currency === "usd" &&
    Number.isSafeInteger(refund.amount) && refund.amount > 0);
  return { id: refund.id, charge, intent, amount: refund.amount };
}

function intentFact(intent: Stripe.PaymentIntent): Receipt {
  const charge = id(intent.latest_charge);
  requireFact(intent.id && intent.livemode === false && intent.status === "succeeded" &&
    charge && intent.currency === "usd" && Number.isSafeInteger(intent.amount_received) && intent.amount_received > 0);
  return { id: intent.id, charge, amount: intent.amount_received };
}

// The caller has selected a test environment and a test key. Keep only
// reconciliation fields, never Stripe payloads, in the reporting projection.
export function stripeReceipts(stripe: Stripe, signal: AbortSignal, now: number) {
  let remaining = 64;
  const options = () => {
    signal.throwIfAborted();
    requireFact(remaining-- > 0);
    return { timeout: 1800, maxNetworkRetries: 0 };
  };
  const intents = new Map<string, Receipt>();
  const success = new Map<string, Refund>();
  const totals = new Map<string, number>();
  const retention = now - 30 * REPORTING_DAY_MS;
  return {
    async read({ start, end }: Interval) {
      // Look through the present for a later reversal of a refund. Only
      // creation in succeeded state or a real status transition dates it.
      const events = await pages(after => stripe.events.list({
        types: ["refund.created", "refund.updated", "refund.failed", "payment_intent.succeeded"],
        created: { gte: Math.floor(Math.max(start, retention) / 1000), lte: Math.floor(now / 1000) },
        limit: 100, starting_after: after,
      }, options()));
      const failed = new Set<string>();
      for (const event of events) {
        requireFact(event.livemode === false && Number.isSafeInteger(event.created));
        if (event.type === "payment_intent.succeeded") {
          const payment = event.data.object;
          if (payment.currency !== "usd" || payment.amount_received === 0) continue;
          const receipt = intentFact(payment);
          const prior = intents.get(receipt.id);
          requireFact(!prior || (prior.charge === receipt.charge && prior.amount === receipt.amount));
          intents.set(receipt.id, receipt);
          continue;
        }
        if (event.type !== "refund.created" && event.type !== "refund.updated" && event.type !== "refund.failed") continue;
        const item = event.data.object;
        if (item.currency !== "usd") continue;
        if (item.status === "failed" || item.status === "canceled" || event.type === "refund.failed") {
          failed.add(item.id);
          continue;
        }
        if (item.status !== "succeeded") continue;
        if (event.type === "refund.updated") {
          const previous = event.data.previous_attributes?.status;
          if (!previous || previous === "succeeded") continue;
        }
        const row = refundFact(item);
        const prior = success.get(row.id);
        const at = event.created * 1000;
        requireFact(Number.isSafeInteger(at) && (!prior || (prior.at === at && prior.intent === row.intent &&
          prior.charge === row.charge && prior.amount === row.amount)));
        success.set(row.id, { ...row, at });
      }
      // A completed 30-day HK window may extend beyond Events retention.
      // Check refunds independently. An undated success is never assigned
      // the refund creation date, even if its current status is succeeded.
      if (start < retention) {
        const history = await pages(after => stripe.refunds.list({
          limit: 100, starting_after: after, created: { lt: Math.ceil(end / 1000) },
        }, options()));
        for (const item of history) {
          if (item.currency !== "usd" || item.status !== "succeeded") continue;
          const row = refundFact(item);
          const known = success.get(row.id);
          requireFact(!known || (known.intent === row.intent && known.charge === row.charge && known.amount === row.amount));
          if (!known) success.set(row.id, row);
        }
      }
      const verified = [...success.values()].filter(r => !failed.has(r.id));
      for (const row of verified) {
        if (row.at === undefined) continue;
        const total = (totals.get(row.intent) ?? 0) + row.amount;
        requireFact(Number.isSafeInteger(total));
        totals.set(row.intent, total);
      }
      return verified.filter(r => r.at === undefined || (r.at >= start && r.at < end));
    },
    verifiedRefunds(intent: string) {
      return totals.get(intent) ?? 0;
    },
    async payment(intent: string) {
      const cached = intents.get(intent);
      if (cached) return cached;
      const payment = await stripe.paymentIntents.retrieve(intent, {}, options());
      requireFact(payment.id === intent);
      const result = intentFact(payment);
      intents.set(intent, result);
      return result;
    },
    async checkout(key: string, amount: number) {
      const session = await stripe.checkout.sessions.retrieve(key, {}, options());
      requireFact(session.id === key && session.livemode === false && session.payment_status === "paid" &&
        session.currency === "usd" && session.amount_total === amount);
      return { invoice: id(session.invoice), intent: id(session.payment_intent) };
    },
    async invoice(key: string, amount: number) {
      const { data, has_more } = await stripe.invoicePayments.list({ invoice: key, status: "paid", limit: 2 }, options());
      const row = data[0];
      requireFact(!has_more && data.length === 1 && id(row.invoice) === key && row.livemode === false &&
        row.status === "paid" && row.currency === "usd" && row.amount_paid === amount);
      return id(row.payment.payment_intent);
    },
    async references(intent: string) {
      // Subscription purchases may retain only their original invoice or
      // Checkout ID. Never use the subscription's latest invoice.
      const invoices = await stripe.invoicePayments.list({
        payment: { type: "payment_intent", payment_intent: intent }, status: "paid", limit: 2,
      }, options());
      requireFact(!invoices.has_more && invoices.data.length <= 1);
      const invoice = invoices.data[0];
      if (invoice) {
        requireFact(invoice.livemode === false && id(invoice.payment.payment_intent) === intent);
        const key = id(invoice.invoice);
        requireFact(key);
        const original = await stripe.invoices.retrieve(key, {}, options());
        requireFact(original.id === key && original.livemode === false);
        if (original.billing_reason !== "subscription_create") return { invoice: key };
        const sub = id(original.parent?.subscription_details?.subscription);
        requireFact(sub);
        const matches = await stripe.checkout.sessions.list({ subscription: sub, limit: 2 }, options());
        requireFact(matches.has_more === false && matches.data.length <= 1);
        const first = matches.data[0];
        if (first) requireFact(first.livemode === false && id(first.subscription) === sub && id(first.invoice) === key);
        return { invoice: key, checkout: first?.id };
      }
      const sessions = await stripe.checkout.sessions.list({ payment_intent: intent, limit: 2 }, options());
      requireFact(!sessions.has_more && sessions.data.length <= 1);
      const session = sessions.data[0];
      if (session) requireFact(session.livemode === false && id(session.payment_intent) === intent);
      return { checkout: session?.id };
    },
  };
}
