import { readFile } from "node:fs/promises";
import path from "node:path";
import { runtimeConfiguration } from "@/services/runtimeConfig";
import { deploymentReadiness } from "@/services/deploymentReadiness";

export const dynamic = "force-dynamic";

export async function GET() {
  const configuration = runtimeConfiguration();
  const readiness = await deploymentReadiness();
  let buildCommit: string | null = null;
  let buildId: string | null = null;
  let sourceParts: string[] | undefined;
  let archiveDigest: string | null = null;
  let sourceDigest: string | null = null;
  try {
    const parsed = JSON.parse(await readFile(path.resolve(process.env.NEXT_DIST_DIR || '.next', 'build-identity.json'), 'utf8'));
    if (typeof parsed.buildCommit === 'string' && /^[a-f0-9]{40}$/.test(parsed.buildCommit)) buildCommit = parsed.buildCommit;
    if (typeof parsed.buildId === 'string' && /^[\w-]{1,128}$/.test(parsed.buildId)) buildId = parsed.buildId;
    if (Array.isArray(parsed.sourceParts) && parsed.sourceParts.length <= 64 &&
        parsed.sourceParts.every((item: unknown) => typeof item === 'string' && /^[a-f0-9]{16}$/.test(item)))
      sourceParts = parsed.sourceParts;
    if (typeof parsed.sourceDigest === 'string' && /^[a-f0-9]{64}$/.test(parsed.sourceDigest)) archiveDigest = parsed.sourceDigest;
    if (typeof parsed.managedSourceDigest === 'string' && /^[a-f0-9]{64}$/.test(parsed.managedSourceDigest))
      sourceDigest = parsed.managedSourceDigest;
  } catch { /* Missing or invalid build identity is never inferred from runtime env. */ }
  const configured = process.env.APP_VERSION || "local";
  const dev = configuration.environment === "DEV";
  // A mutable version label alone is not evidence of what the source builder shipped.
  const attested = buildId && buildId !== process.env.DEV_PREVIOUS_BUILD_ID && sourceDigest && sourceDigest === process.env.DEV_SOURCE_SHA256 && /^[a-f0-9]{40}$/.test(configured);
  const version = dev ? buildCommit ?? (attested ? configured : configured === "local" ? "local" : "unknown") : configured;
  return Response.json({
    ok: true,
    service: "learning-guide",
    environment: configuration.environment,
    version,
    ...(dev ? { sourceDigest, archiveDigest, buildId } : {}),
    ...(dev && version === "unknown" ? { sourceParts } : {}),
    buildCommit,
    ready: readiness.ready,
    checks: readiness.checks,
    missing: configuration.missing
  }, { status: !readiness.ready ? 503 : 200, headers: { "Cache-Control": "no-store" } });
}
