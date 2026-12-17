import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type Stripe from "stripe";
import { editProductData, readProductData, type ProductOrder } from "../services/productStore";
import { getStripe } from "../services/stripeClient";

function invoiceSubscription(invoice: Stripe.Invoice) {
  const reference = invoice.parent?.subscription_details?.subscription
    || (invoice as Stripe.Invoice & { subscription?: string | Stripe.Subscription }).subscription;
  return typeof reference === "string" ? reference : reference?.id;
}

function matchesOrder(order: ProductOrder, invoice: Stripe.Invoice) {
  return !invoice.livemode && invoice.id === order.stripeInvoiceId && invoice.status === "paid"
    && Boolean(order.stripeSubscriptionId) && invoiceSubscription(invoice) === order.stripeSubscriptionId
    && invoice.currency === order.currency && invoice.amount_paid === order.amountMinor;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) throw new Error("Expected no arguments or --apply.");
  if (process.env.APP_ENV !== "DEV" || process.env.STORAGE_BACKEND !== "local"
    || process.env.STRIPE_SANDBOX !== "1" || !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    throw new Error("Backfill requires the local Portal DEV Sandbox with a Stripe test key.");
  }

  const candidates = (await readProductData()).orders.filter(order => order.paymentMode === "stripe" && !order.paidAt
    && order.amountMinor > 0 && (order.status === "paid" || order.status === "refunded"));
  const updates = new Map<string, { invoice: Stripe.Invoice; paidAt: string }>();
  const skipped: Array<{ orderId: string; reason: string }> = [];
  for (const order of candidates) {
    if (!order.stripeInvoiceId) {
      skipped.push({ orderId: order.id, reason: "missing_invoice" });
      continue;
    }
    const invoice = await getStripe().invoices.retrieve(order.stripeInvoiceId);
    const seconds = invoice.status_transitions?.paid_at;
    if (!matchesOrder(order, invoice) || typeof seconds !== "number" || !Number.isSafeInteger(seconds) || seconds <= 0) {
      skipped.push({ orderId: order.id, reason: "unverified_paid_date" });
      continue;
    }
    updates.set(order.id, { invoice, paidAt: new Date(seconds * 1000).toISOString() });
  }

  const apply = args[0] === "--apply";
  const preview = { mode: apply ? "apply" : "preview", candidates: candidates.length, verified: updates.size, skipped };
  if (!apply || updates.size === 0) {
    console.log(JSON.stringify({ ...preview, applied: 0 }));
    return;
  }

  const result = await editProductData(async data => {
    const rows = data.orders.filter(order => {
      const update = updates.get(order.id);
      return update && !order.paidAt && order.paymentMode === "stripe"
        && (order.status === "paid" || order.status === "refunded") && matchesOrder(order, update.invoice);
    });
    if (!rows.length) return { applied: 0 };
    const backupDir = await mkdtemp(path.join(tmpdir(), "lg-stripe-paid-at-backup-"));
    const backup = path.join(backupDir, "orders.json");
    await writeFile(backup, JSON.stringify(rows, null, 2) + "\n", { flag: "wx" });
    for (const order of rows) order.paidAt = updates.get(order.id)!.paidAt;
    return { applied: rows.length, backup };
  });
  console.log(JSON.stringify({ ...preview, ...result }));
}

void main().catch((error: unknown) => {
  console.error("Stripe payment date backfill failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
