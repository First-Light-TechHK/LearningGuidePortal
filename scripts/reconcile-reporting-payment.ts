import { readPersistedProductSnapshot } from "../repositories/productRepository";
import { productTransaction } from "../repositories/productTransactionRepository";
import { matchesReceipt } from "../services/paymentEvidence";
import { MissingReceiptMigration, readReconciliationInput } from "../repositories/paymentReconciliationRepository";
import { getStripe } from "../services/stripeClient";
import { appEnvironment, stripeKeyMatchesMode, stripePaymentMode } from "../services/runtimeConfig";
import { getPool } from "../services/persistence/db";
import { applyHistoricalPayment, checkHistoricalPayment, needsPaymentCheck } from "../services/stripeReportingReconciliation";

async function main() {
  const [orderId, action, ...extra] = process.argv.slice(2);
  const env = appEnvironment();
  const live = stripePaymentMode() === "live";
  if (!orderId || orderId.startsWith("-") || extra.length || (action !== undefined && action !== "--apply"))
    throw Error("Expected one order ID and optional --apply");
  if (!process.env.APP_ENV?.trim() || !stripePaymentMode() || process.env.STORAGE_BACKEND !== "postgres" ||
      !stripeKeyMatchesMode(process.env.STRIPE_SECRET_KEY?.trim() ?? ""))
    throw Error("Invalid reconciliation environment");
  const { data, stored } = await readReconciliationInput(orderId);
  const matches = data.orders.filter(row => row.id === orderId);
  if (stored && (stored.live !== live || matches.length !== 1 || !matchesReceipt(matches[0], stored))) {
    throw Error("Conflicting local payment");
  }
  if (stored || matches.length !== 1 || !needsPaymentCheck(matches[0])) {
    console.log(JSON.stringify({ env, result: "not_eligible", applied: false }));
    return;
  }
  const candidate = await checkHistoricalPayment(getStripe(), data, matches[0], live);
  if (typeof candidate === "string") {
    console.log(JSON.stringify({ env, result: candidate, applied: false }));
    process.exitCode = 2;
    return;
  }
  const preview = structuredClone(data);
  if (!applyHistoricalPayment(preview, candidate)) throw Error("Conflicting order");
  if (!action) {
    console.log(JSON.stringify({ env, result: "verified", applied: false }));
    return;
  }
  await productTransaction(async () => {
    const current = await readPersistedProductSnapshot();
    if (!applyHistoricalPayment(current, candidate)) throw Error("Order changed");
    return { data: current, result: true };
  }, async () => { throw Error("PostgreSQL required"); });
  console.log(JSON.stringify({ env, result: "verified", applied: true }));
}
void main().catch(error => {
  console.error(error instanceof MissingReceiptMigration
    ? "Reconciliation unavailable. Check PostgreSQL migration 034 before retrying."
    : "Reconciliation failed. Check environment, order identity and source availability.");
  process.exitCode = 1;
}).finally(async () => { if (process.env.DATABASE_URL) await getPool().end(); });
