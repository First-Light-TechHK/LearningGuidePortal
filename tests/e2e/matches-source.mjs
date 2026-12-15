import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { sourceDigest } from "../../scripts/write-build-identity.mjs";

// A BUILD_ID alone can belong to a previous checkout. Compare the same inputs
// as the production build, including when a suite runs in a disposable copy.
export function matchesSource(root, sources = root) {
  const dist = join(root, ".next");
  try {
    const id = readFileSync(join(dist, "BUILD_ID"), "utf8").trim();
    const identity = JSON.parse(readFileSync(join(dist, "build-identity.json"), "utf8"));
    return Boolean(id) && identity?.buildId === id && identity.sourceDigest === sourceDigest(sources);
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return false;
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = matchesSource(process.cwd(), process.argv[2]) ? 0 : 1;
}
