import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { exportProductSnapshot, ProductSnapshotScopeError, restoreProductSnapshot } from "@/repositories/productSnapshotBackup";
import { ProductSnapshotPrerequisite } from "@/repositories/productRepository";
import { getPool } from "@/services/persistence/db";

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

async function main() {
  const [action, path, expected, confirm, ...extra] = process.argv.slice(2);
  if (!path || !isAbsolute(path) || extra.length || !(
    action === "export" && expected === undefined ||
    action === "verify" && expected && confirm === undefined ||
    action === "restore" && expected && confirm === "--empty-only"
  )) throw new Error("Usage");
  let sha256 = expected;
  if (action === "export") {
    const payload = Buffer.from(JSON.stringify(await exportProductSnapshot()) + "\n");
    const file = await open(path, "wx+", 0o600);
    try {
      await file.writeFile(payload);
      await file.sync();
      sha256 = digest(payload);
    } finally {
      await file.close();
    }
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || (info.mode & 0o077)) throw new Error("Private file required");
    const bytes = await file.readFile();
    if (digest(bytes) !== sha256) throw new Error("Snapshot digest mismatch");
    if (action === "restore") await restoreProductSnapshot(JSON.parse(bytes.toString("utf8")));
    if (action === "verify" && !isDeepStrictEqual(JSON.parse(bytes.toString("utf8")), await exportProductSnapshot())) {
      throw new Error("Snapshot does not match database");
    }
    console.log(JSON.stringify({ action, sha256, bytes: bytes.length }));
  } finally {
    await file.close();
  }
}

// Never include database errors, paths, JSON fragments or credentials in logs.
main().finally(async () => {
  if (process.env.DATABASE_URL) await getPool().end();
}).catch((error: unknown) => {
  const known = error instanceof ProductSnapshotPrerequisite || error instanceof ProductSnapshotScopeError;
  console.error(known ? error.message : "Snapshot operation failed. Check arguments, private file permissions, digest, schema and destination.");
  process.exitCode = 1;
});
