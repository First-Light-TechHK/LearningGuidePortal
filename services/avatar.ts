import { backgroundInterval } from "./portalRuntime";
import { randomUUID } from "node:crypto";
import { avatarVersion } from "@/lib/avatarVersion.server";
import path from "node:path";
import type { ProductUser } from "@/contracts/product";
import { editAvatar, type AvatarRow } from "@/repositories/avatarRows";
import { abandonAvatarUpload, avatarUploadIsReferenced, claimAbandonedAvatarUploads,
  reserveAvatarUpload, settleAvatarUploadCleanup, type AvatarUploadIntent } from "@/repositories/avatarUploadRows";
import { persistenceEnabled } from "./persistence/config";
import { productDir } from "@/repositories/productRepository";
import { readBinary, writeBinary } from "./fileStore";
import { avatarUploadKey, retireAvatarFile } from "./persistence/avatarFile";
import { S3DeleteRejected } from "./persistence/s3";

type Upload = { bytes: Buffer; type: "image/jpeg" | "image/png" | "image/webp" };

export { avatarVersion };

export class AvatarChanged extends Error {}
export class AvatarCleanupPending extends Error {
  constructor(readonly version: string) { super("Avatar removed. File cleanup pending."); }
}

export function avatarFile(userId: string, key: string) {
  if (!userId || userId.includes("\0") || /[/\\]/.test(userId) || userId === "." || userId === "..") throw new Error("Invalid avatar owner.");
  const legacy = "avatars/" + userId + ".", prefix = "avatars/v2/" + userId + "/";
  if (!(key.startsWith(legacy) && /^(jpe?g|png|webp)$/.test(key.slice(legacy.length))) &&
      !(key.startsWith(prefix) && /^[a-f0-9-]{36}\.(jpg|png|webp)$/.test(key.slice(prefix.length)))) {
    throw new Error("Invalid avatar mapping.");
  }
  return path.join(productDir(), key);
}

function visible(row: AvatarRow): ProductUser {
  const copy = { ...row };
  delete copy.avatarRetired;
  delete copy.avatarUndo;
  return copy;
}

async function discardUpload(userId: string, key: string, commitPossible: boolean) {
  // A COMMIT response can be lost. Wait behind the same writer before
  // deciding. No read, no deletion. A subsequent owner handles retirement.
  if (commitPossible && await editAvatar(userId, row =>
    row.avatarPath === key || row.avatarRetired?.some(item => item.key === key))) return;
  const file = avatarFile(userId, key);
  const unindexedPut = avatarUploadKey(file);
  try { await retireAvatarFile(file, unindexedPut); }
  catch {
    await editAvatar(userId, row => {
      if (row.avatarPath !== key && !row.avatarRetired?.some(item => item.key === key)) {
        row.avatarRetired = [...row.avatarRetired ?? [], { key, unindexedPut }];
      }
    });
  }
}

async function recoverUpload(intent: AvatarUploadIntent, uploadFinished = false) {
  const file = avatarFile(intent.user_id, intent.key);
  if (avatarUploadKey(file) !== intent.object_key) throw new Error("Avatar reservation mapping does not match.");
  if (await avatarUploadIsReferenced(intent)) return;
  await retireAvatarFile(file, intent.object_key);
  await settleAvatarUploadCleanup(intent, uploadFinished);
}

export async function reconcileAvatarUploads(userId?: string) {
  if (!persistenceEnabled()) return true;
  let complete = true;
  for (const intent of await claimAbandonedAvatarUploads(userId)) {
    try { await recoverUpload(intent); }
    catch {
      complete = false;
      console.warn("Abandoned avatar cleanup remains pending.");
    }
  }
  return complete;
}

let recoveryStarted = false;
let recoveryRunning = false;

export function startAvatarUploadRecovery() {
  if (recoveryStarted || !persistenceEnabled()) return;
  recoveryStarted = true;
  backgroundInterval(() => {
    if (recoveryRunning) return;
    recoveryRunning = true;
    void reconcileAvatarUploads().catch(() => {
      console.warn("Avatar upload recovery could not read the pending queue.");
    }).finally(() => { recoveryRunning = false; });
  }, 60_000).unref();
}

export async function changeAvatar(userId: string, upload?: Upload, expectedVersion?: string) {
  const ext = upload?.type === "image/jpeg" ? "jpg" : upload?.type === "image/png" ? "png" : "webp";
  const key = upload ? "avatars/v2/" + userId + "/" + randomUUID() + "." + ext : null;
  let commitPossible = false;
  let reserved = false;
  let uploadFinished = false;
  let saved;
  try {
    if (upload && key) {
      const file = avatarFile(userId, key);
      reserved = await reserveAvatarUpload(userId, key, avatarUploadKey(file));
      await writeBinary(file, upload.bytes);
      uploadFinished = true;
    }
    saved = await editAvatar(userId, row => {
      if (expectedVersion !== undefined && avatarVersion(row) !== expectedVersion) throw new AvatarChanged();
      const old = row.avatarPath, type = row.avatarContentType;
      if (old) avatarFile(userId, old);
      // Every subsequent claimant cancels the first DELETE's right to
      // restore. A late failure can never restore a key someone else took.
      delete row.avatarUndo;
      if (old) {
        if (!key) row.avatarUndo = old;
        row.avatarRetired = [...row.avatarRetired ?? [], { key: old }];
      }
      if (key || old || type) {
        row.avatarPath = key;
        row.avatarContentType = upload?.type ?? null;
      }
      commitPossible = true;
      return { old, type, retired: row.avatarRetired ?? [], user: visible(row) };
    }, reserved && key ? key : undefined);
  } catch (error) {
    if (key) {
      try {
        if (reserved) {
          // A lost commit acknowledgement leaves no reservation when the
          // pointer went live, so a compensating request cannot delete it.
          const abandoned = await abandonAvatarUpload(userId, key);
          if (abandoned) await recoverUpload(abandoned, uploadFinished);
        } else if (!persistenceEnabled()) {
          await discardUpload(userId, key, commitPossible);
        }
      } catch { console.warn("Avatar upload cleanup needs reconciliation."); }
    }
    throw error;
  }

  // A subsequent change for this owner also retries a failed previous
  // upload cleanup. A committed replacement stays live on cleanup failure.
  const abandonedCleared = await reconcileAvatarUploads(userId).catch(() => false);
  if (!saved.retired.length) {
    if (!key && !abandonedCleared && !saved.user.avatarPath) {
      throw new AvatarCleanupPending(avatarVersion(saved.user));
    }
    return saved.user;
  }
  const done = new Set<string>();
  let restore = false;
  for (const { key: retired, unindexedPut } of saved.retired) {
    if (retired === key) continue;
    try {
      await retireAvatarFile(avatarFile(userId, retired), unindexedPut);
      done.add(retired);
    } catch (error) {
      // Explicit per-key rejection is unlike an unknown outcome. Confirm
      // that the bytes still exist, then check ownership at commit time.
      if (!key && retired === saved.old && error instanceof S3DeleteRejected) {
        restore = await readBinary(avatarFile(userId, retired)).then(() => true, () => false);
      }
    }
  }
  try {
    const removed = await editAvatar(userId, row => {
      if (restore && !row.avatarPath && row.avatarUndo && row.avatarUndo === saved.old) {
        row.avatarPath = saved.old;
        row.avatarContentType = saved.type;
        done.add(row.avatarUndo);
      }
      if (row.avatarUndo === saved.old) delete row.avatarUndo;
      const left = row.avatarRetired?.filter(item => !done.has(item.key));
      if (left?.length) row.avatarRetired = left;
      else delete row.avatarRetired;
      return !row.avatarPath;
    });
    if ((!abandonedCleared || done.size !== saved.retired.length) && !key && removed) {
      throw new AvatarCleanupPending(avatarVersion(saved.user));
    }
    if (restore || done.size !== saved.retired.length) throw new Error("Avatar cleanup incomplete.");
  } catch (error) {
    // A committed replacement is live. Outstanding keys remain recorded
    // for the next change. A DELETE must let its caller retry.
    if (!key) throw error;
    console.warn("Retired avatar cleanup pending.");
  }
  return saved.user;
}
