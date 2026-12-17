// Run the production bundle with a fresh local store. Reuse CI's build and
// fall back to the normal product build when the output is missing or stale.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { matchesSource } from "./matches-source.mjs";

const root = process.cwd();
if (!matchesSource(root)) {
  const result = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const directory = mkdtempSync(join(tmpdir(), "lg-study-group-create-"));
try {
  for (const entry of [".next", "node_modules", "public", "next.config.ts"]) {
    symlinkSync(join(root, entry), join(directory, entry));
  }
  const server = spawn(
    process.execPath,
    [join(root, "node_modules", "next", "dist", "bin", "next"), "start", "--hostname", "127.0.0.1", "-p", process.argv[2]],
    { cwd: directory, stdio: "inherit" },
  );
  process.once("SIGTERM", () => server.kill("SIGTERM"));
  process.once("SIGINT", () => server.kill("SIGINT"));
  process.exitCode = await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("exit", code => resolve(code ?? 1));
  });
} finally {
  rmSync(directory, { recursive: true, force: true });
}
