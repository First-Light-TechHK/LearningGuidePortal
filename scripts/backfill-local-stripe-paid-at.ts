import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { applyVerifiedStripeEvent, readProductData } from "../services/productStore";
import { getStripe } from "../services/stripeClient";
import { invoiceOrderSettlement } from "../services/stripeOrderSettlement";

async function main() {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--apply")) throw new Error("Expected no arguments or --apply.");
  if (process.env.APP_ENV !== "DEV" || process.env.STORAGE_BACKEND !== "local"
    || process.env.STRIPE_SANDBOX !== "1" || !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")) {
    throw new Error("Backfill requires the local Portal DEV Sandbox with a Stripe test key.");
  }

  const data = await readProductData();
  const candidates = data.orders.filter(order => order.paymentMode === "stripe" && !order.paidAt
    && order.amountMinor > 0 && (order.status === "paid" || order.status === "refunded"));
  const stripe = getStripe();
  const repairs = [];
  const skipped: Array<{ orderId: string; reason: string }> = [];
  for (const order of candidates) {
    const invoiceId = order.stripeInvoiceId, subscriptionId = order.stripeSubscriptionId;
    const subscription = data.subscriptions.find(item => item.stripeSubscriptionId === subscriptionId && item.userId === order.userId);
    if (!invoiceId || !subscriptionId || !subscription?.stripeCustomerId) {
      skipped.push({ orderId: order.id, reason: "missing_provider_identity" });
      continue;
    }
    try {
      const invoice = await stripe.invoices.retrieve(invoiceId);
      const settlement = await invoiceOrderSettlement(invoice, { invoiceId, subscriptionId,
        customerId: subscription.stripeCustomerId, amountMinor: order.amountMinor, currency: order.currency, livemode: false });
      repairs.push({ order, settlement, invoiceId, subscriptionId });
    } catch {
      skipped.push({ orderId: order.id, reason: "unverified_settlement" });
    }
  }

  const apply = args[0] === "--apply";
  const preview = { mode: apply ? "apply" : "preview", candidates: candidates.length, verified: repairs.length, skipped };
  if (!apply || !repairs.length) {
    console.log(JSON.stringify({ ...preview, applied: 0 }));
    return;
  }
  const backupDir = await mkdtemp(path.join(tmpdir(), "lg-stripe-paid-at-backup-"));
  const backup = path.join(backupDir, "orders.json");
  await writeFile(backup, JSON.stringify(repairs.map(item => item.order), null, 2) + "\n", { flag: "wx" });
  let applied = 0;
  for (const { order, settlement, invoiceId, subscriptionId } of repairs) {
    try {
      await applyVerifiedStripeEvent({ id: "order-settlement-review:" + order.id, type: "order.invoice.retrieved",
        action: "invoice", status: "paid", orderId: order.id, invoiceId, subscriptionId,
        amountMinor: order.amountMinor, currency: order.currency, settlement });
      applied++;
    } catch {
      skipped.push({ orderId: order.id, reason: "order_changed_or_conflicting_settlement" });
    }
  }
  console.log(JSON.stringify({ ...preview, applied, backup }));
}

void main().catch((error: unknown) => {
  console.error("Stripe payment date backfill failed:", error instanceof Error ? error.message : "unknown error");
  process.exitCode = 1;
});
