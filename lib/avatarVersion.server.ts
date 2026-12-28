import { createHash } from "node:crypto";
import type { ProductUser } from "@/contracts/product";
import { pictureUrl } from "./avatarUrl";

export function avatarVersion(user: Pick<ProductUser, "id" | "avatarPath">): string {
  return createHash("sha256").update(JSON.stringify([user.id, user.avatarPath ?? null])).digest("hex");
}

export function headerAvatar(user?: Pick<ProductUser, "id" | "avatarPath"> | null) {
  return user?.avatarPath ? pictureUrl(avatarVersion(user)) : undefined;
}
