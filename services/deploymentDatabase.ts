import { readDatabaseReadiness } from "@/repositories/deploymentReadinessRepository";
import { persistenceEnabled } from "./persistence/config";
import { ensureSchema } from "./persistence/db";
import { appEnvironment, isManagedEnvironment, paymentMode } from "./runtimeConfig";

export function usesDeploymentDatabase() {
  return persistenceEnabled() && (isManagedEnvironment() ||
    (appEnvironment() === "DEV" && paymentMode() === "stripe"));
}

export async function databaseReadiness() {
  if (persistenceEnabled()) {
    try { return await readDatabaseReadiness(); }
    catch { /* Connection and role details must never reach a public endpoint. */ }
  }
  return { database: false, paymentMigration: false };
}

// Prepare the runtime schema independently of HTTP traffic. The same bounded,
// memoised bootstrap is retried by normal workers/requests after a failure.
// Migration 009 remains an explicit release prerequisite.
export async function prepareDeploymentDatabase() {
  if (process.env.NEXT_PHASE === "phase-production-build" || process.env.NODE_ENV !== "production" ||
      !usesDeploymentDatabase()) return;
  try { await ensureSchema(); }
  catch { console.warn(JSON.stringify({ type: "deployment", event: "schema_bootstrap_failed" })); }
}
