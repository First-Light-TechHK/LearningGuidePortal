import { isDeepStrictEqual } from "node:util";
import type { ProductUser } from "@/contracts/product";
import { readAccountById } from "./accountRows";
import { saveUserRow } from "./profileRows";
import { editProductData } from "./productRepository";
import { finishAvatarUpload } from "./avatarUploadRows";
import { productRowTransaction } from "./productRowTransaction";

// Private recovery state. Never use these keys as a URL or as a public profile.
export type AvatarRow = ProductUser & {
  avatarRetired?: { key: string; unindexedPut?: string }[];
  avatarUndo?: string;
};

export async function editAvatar<T>(userId: string, edit: (row: AvatarRow) => T, pendingUpload?: string): Promise<T> {
  function change(user: ProductUser | null) {
    if (!user || user.id !== userId || user.status !== "active" || user.deactivatedAt || user.mergedIntoUserId) {
      throw new Error("Avatar account unavailable.");
    }
    const next: AvatarRow = { ...user };
    const value = edit(next);
    if (pendingUpload && next.avatarPath !== pendingUpload) throw new Error("Avatar reservation does not match the new pointer.");
    return { previous: user, next, value };
  }
  const applied = await productRowTransaction("user", userId, async client => {
    const current = await readAccountById(userId, client);
    if (current === undefined) return undefined;
    const { previous, next, value } = change(current);
    if (pendingUpload) await finishAvatarUpload((sql, args) => client.query(sql, args), userId, pendingUpload);
    await saveUserRow(client, next, previous);
    return { value };
  });
  if (applied) return applied.value;

  return editProductData(async (data, read) => {
    const matches = data.users.filter(user => user.id === userId);
    if (matches.length !== 1) throw new Error("Avatar account unavailable.");
    const { next, value } = change(matches[0]);
    if (pendingUpload && read) await finishAvatarUpload(read, userId, pendingUpload);
    const index = data.users.indexOf(matches[0]);
    // The aggregate already holds the exclusive product barrier. A historical
    // document, when present, wins over rows and must change in this transaction.
    if (read) {
      const { rows } = await read<{ id: string }>("SELECT id FROM orm_rows WHERE table_name='doc:users' LIMIT 2 FOR UPDATE");
      if (rows.length > 1) throw new Error("Ambiguous avatar account source.");
      if (rows.length && !isDeepStrictEqual(matches[0], next)) {
        const saved = await read(
          "UPDATE orm_rows SET payload=jsonb_set(payload, ARRAY[$2::text], $3::jsonb, false), updated_at=NOW() " +
          "WHERE table_name='doc:users' AND id=$1 AND payload->($2::int)->>'id'=$4",
          [rows[0].id, index, next, userId]);
        if (saved.rowCount !== 1) throw new Error("Avatar account changed during update.");
      }
    }
    data.users[index] = next;
    return value;
  });
}
