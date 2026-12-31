import { build } from "esbuild";
import { resolve } from "node:path";

export async function buildPortalServer() {
  await build({
    entryPoints: ["scripts/portal-server.ts", "scripts/portal-worker.ts", "scripts/migrate-data.ts"],
    bundle: true, platform: "node", target: "node22", packages: "external",
    outdir: resolve(process.env.NEXT_DIST_DIR || ".next", "portal"),
    outExtension: { ".js": ".cjs" }
  });
}
