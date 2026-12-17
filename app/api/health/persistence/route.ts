import { NextResponse } from "next/server";
import { persistenceEnabled } from "@/services/persistence/config";
import { databaseReadiness, usesDeploymentDatabase } from "@/services/deploymentDatabase";

export const runtime = "nodejs";

export async function GET() {
  const enabled = persistenceEnabled();
  const hasDatabaseUrl = Boolean(process.env.DATABASE_URL?.trim());
  const hasBucket = Boolean(process.env.DATA_S3_BUCKET?.trim());
  const checks = await databaseReadiness();
  const ready = !enabled || (checks.database && (!usesDeploymentDatabase() || checks.paymentMigration));

  return NextResponse.json({
    enabled,
    hasDatabaseUrl,
    hasBucket,
    table: checks.database ? "app_files" : null,
    dbError: ready ? null : "Database not ready"
  }, { status: ready ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
