import type { PoolClient } from "pg";
import type { ProductData } from "@/contracts/product";

type MailboxProofs = Pick<ProductData, "verificationTokens" | "passwordResetTokens">;

export function retireMailboxProofs(data: MailboxProofs, userId: string, usedAt: string) {
  const changed: (keyof MailboxProofs)[] = [];
  for (const collection of ["verificationTokens", "passwordResetTokens"] as const) {
    const live = data[collection].filter(proof => proof.userId === userId && !proof.usedAt);
    if (!live.length) continue;
    for (const proof of live) proof.usedAt = usedAt;
    changed.push(collection);
  }
  return changed;
}

/** Close previously issued proofs while holding the owner lock in the address-changing transaction. */
export async function retireMailboxProofRows(client: PoolClient, userId: string, usedAt: string) {
  await client.query("UPDATE auth_verification SET used_at=$2 WHERE user_id=$1 AND (used_at IS NULL OR used_at='')", [userId, usedAt]);
  await client.query("UPDATE auth_password_resets SET used_at=$2 WHERE user_id=$1 AND (used_at IS NULL OR used_at='')", [userId, usedAt]);
}
