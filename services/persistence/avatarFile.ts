import { rm } from "node:fs/promises";
import { systemRoot } from "../fileStore";
import { persistenceEnabled } from "./config";
import { query } from "./db";
import { s3DeleteMany, toS3Key } from "./s3";
import { toRelativeDataPath } from "./vfs";

export function avatarUploadKey(file: string) {
  return persistenceEnabled() ? toS3Key(toRelativeDataPath(systemRoot(), file)) : undefined;
}

// A single, never-reused image, not a directory or a LIKE pattern. The
// caller has already checked ownership of both legacy and versioned names.
export async function retireAvatarFile(file: string, unindexedPut?: string) {
  if (!persistenceEnabled()) {
    await rm(file, { force: true });
    return;
  }
  const relative = toRelativeDataPath(systemRoot(), file);
  const key = toS3Key(relative);
  const { rows } = await query<{ storage: string; s3_key: string | null }>(
    "SELECT storage, s3_key FROM app_files WHERE path=$1", [relative]);
  if (!rows.length && !unindexedPut) return;
  if (unindexedPut && (key !== unindexedPut || !relative.startsWith("learning_guide/avatars/v2/"))) {
    throw new Error("Unindexed avatar upload does not match.");
  }
  if (rows.length && (rows[0].storage !== "s3" || rows[0].s3_key !== key)) {
    throw new Error("Avatar storage mapping does not match.");
  }
  // PUT may have succeeded even when indexing it failed. The immutable
  // key can be deleted again after a lost response or a failed index write.
  await s3DeleteMany([key]);
  await query("DELETE FROM app_files WHERE path=$1 AND storage='s3' AND s3_key=$2", [relative, key]);
}
